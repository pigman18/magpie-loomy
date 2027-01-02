import test from "node:test"
import assert from "node:assert/strict"
import { request } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startService, KEY_HEADER, listLoomyAccounts } from "../src/page/server.mjs"

const ACCESS_A = "a".repeat(32)
const ACCESS_B = "b".repeat(32)
const authFixture = {
  loomy: { type: "oauth", access: ACCESS_A, name: "豪猪sunny", accountId: "豪猪sunny", expires: Date.now() + 86400e3, metadata: { websiteCookie: "secret-cookie", deviceToken: "secret-token" } },
  "loomy#ijfqo7": { type: "oauth", access: ACCESS_B, name: "豪猪不是猪", accountId: "豪猪不是猪", expires: Date.now() + 86400e3, metadata: { websiteCookie: "secret-cookie-2" } },
  other: { type: "oauth", access: "x", name: "not-loomy" },
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const summary = (status = "available", extra = {}) => ({
  success: true,
  data: { permanent: 14727, daily: 0, dailyCheckIn: { status, amount: 2000, businessDate: "2027-01-02", resetsAt: "2027-01-02T16:00:00.000Z", ...extra } },
})

function makeConfig(auth = authFixture, checkin = {}) {
  const dir = mkdtempSync(join(tmpdir(), "loomy-page-test-"))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(auth))
  writeFileSync(join(dir, "plugin-checkin.json"), JSON.stringify(checkin))
  return dir
}

// 直连本地服务的原始 HTTP 请求（可完全控制 Host / Origin 头）
function raw(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
    const req = request(
      { host: "127.0.0.1", port, method, path, headers: { ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}), ...headers } },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json = null
          try {
            json = JSON.parse(text)
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json })
        })
      },
    )
    req.on("error", reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function withService(handler, fn, { auth, checkin } = {}) {
  const configDir = makeConfig(auth, checkin)
  const windows = []
  const svc = await startService({
    port: 0,
    configDir,
    fetchImpl: handler,
    openWindow: (url) => {
      const w = { ok: true, url, closed: false, close() { w.closed = true } }
      windows.push(w)
      return w
    },
  })
  try {
    // 首页只为导航请求提供；从这里拿注入口令
    const home = await raw(svc.port, "GET", "/", { headers: { "sec-fetch-mode": "navigate" } })
    const key = /<meta name="loomy-checkin-key" content="([^"]+)"/.exec(home.text)?.[1] || ""
    return await fn({ svc, windows, key, home })
  } finally {
    await svc.close()
    rmSync(configDir, { recursive: true, force: true })
  }
}

test("listLoomyAccounts：只列 loomy 账号，不带凭据字段", () => {
  const list = listLoomyAccounts(authFixture)
  assert.deepEqual(list.map((a) => a.key), ["loomy", "loomy#ijfqo7"])
  assert.equal(list[0].name, "豪猪sunny")
  assert.ok(!JSON.stringify(list).includes("secret-"))
})

test("首页：导航请求拿到注入口令的 HTML（带 CSP）；非导航拿不到；跨源被拒；静态资源可读", async () => {
  await withService(
    async () => json({}),
    async ({ svc, home, key }) => {
      assert.equal(home.status, 200)
      assert.ok(key.length >= 16)
      assert.match(home.headers["content-security-policy"], /connect-src 'self' http:\/\/127\.0\.0\.1/)
      const noNav = await raw(svc.port, "GET", "/", { headers: { "sec-fetch-mode": "cors" } })
      assert.equal(noNav.status, 403)
      const cross = await raw(svc.port, "GET", "/api/ping", { headers: { origin: "https://evil.example" } })
      assert.equal(cross.status, 403)
      const badHost = await raw(svc.port, "GET", "/api/ping", { headers: { host: "evil.example" } })
      assert.equal(badHost.status, 403)
      const js = await raw(svc.port, "GET", "/app.js", { headers: { origin: "null" } })
      assert.equal(js.status, 200)
      assert.equal(js.headers["access-control-allow-origin"], "null")
      const css = await raw(svc.port, "GET", "/style.css")
      assert.equal(css.status, 200)
      const ping = await raw(svc.port, "GET", "/api/ping")
      assert.equal(ping.json.ok, true)
    },
  )
})

test("accounts：实时查 points-summary；响应里不带凭据；无口令 401", async () => {
  const seen = []
  await withService(
    async (url, init) => {
      seen.push({ url: String(url), auth: init.headers.Authorization })
      assert.ok(String(url).endsWith("/api/workspace/auth/points-summary"))
      if (init.headers.Authorization === `Bearer ${ACCESS_A}`) return json(summary("claimed", { daily: 0 }))
      return json(summary("available"))
    },
    async ({ svc, key }) => {
      const unauth = await raw(svc.port, "GET", "/api/accounts")
      assert.equal(unauth.status, 401)
      const r = await raw(svc.port, "GET", "/api/accounts", { headers: { [KEY_HEADER]: key, origin: "null" } })
      assert.equal(r.status, 200)
      assert.equal(r.json.accounts.length, 2)
      const [first, second] = r.json.accounts
      assert.equal(first.key, "loomy")
      assert.equal(first.points.dailyCheckIn.status, "claimed")
      assert.equal(first.points.permanent, 14727)
      assert.equal(second.key, "loomy#ijfqo7")
      assert.equal(second.points.dailyCheckIn.status, "available")
      assert.ok(!r.text.includes(ACCESS_A) && !r.text.includes(ACCESS_B) && !r.text.includes("secret-"))
      assert.equal(seen.length, 2)
    },
  )
})

test("checkin：available → POST daily-check-in 直接 claimed", async () => {
  const calls = []
  await withService(
    async (url, init) => {
      const u = String(url)
      calls.push({ u, method: init.method, headers: init.headers })
      if (u.endsWith("/api/workspace/auth/points-summary")) return json(summary("available"))
      if (u.endsWith("/api/workspace/points/daily-check-in")) {
        assert.equal(init.method, "POST")
        assert.equal(init.headers.Authorization, `Bearer ${ACCESS_B}`)
        assert.equal(init.headers.token, ACCESS_B)
        assert.equal(init.headers["X-Loomy-Reward-Verification"], undefined)
        assert.deepEqual(JSON.parse(init.body), { businessDate: "2027-01-02" })
        return json({ success: true, data: { dailyCheckIn: { status: "claimed", amount: 2000, businessDate: "2027-01-02" } } })
      }
      throw new Error("unexpected " + u)
    },
    async ({ svc, key, windows }) => {
      const r = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key, origin: "null" }, body: { key: "loomy#ijfqo7" } })
      assert.equal(r.json.status, "claimed")
      assert.equal(r.json.credit, 2000)
      assert.match(r.json.message, /每日签到成功 \+2000/)
      assert.equal(windows.length, 0)
    },
  )
})

test("checkin：summary claimed → done，不再 POST daily-check-in", async () => {
  const calls = []
  await withService(
    async (url) => {
      calls.push(String(url))
      return json(summary("claimed"))
    },
    async ({ svc, key }) => {
      const r = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
      assert.equal(r.json.status, "done")
      assert.match(r.json.message, /今日已签到/)
      assert.equal(calls.length, 1)
    },
  )
})

test("checkin：人机验证 → 打开隔离验证窗口 → 提交材料 → verifyReward → 带验证头重试签到成功", async () => {
  const VERIFICATION_ID = "v".repeat(64)
  const CAPTCHA_ID = "c".repeat(32)
  const calls = []
  const handler = async (url, init) => {
    const u = String(url)
    calls.push({ u, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined })
    if (u.endsWith("/api/workspace/auth/points-summary")) return json(summary("available"))
    if (u.endsWith("/api/workspace/points/daily-check-in")) {
      if (init.headers["X-Loomy-Reward-Verification"] === VERIFICATION_ID) {
        return json({ success: true, data: { dailyCheckIn: { status: "claimed", amount: 2000, businessDate: "2027-01-02" } } })
      }
      // 2027-01-02 实测：HTTP 409，顶层带挑战字段
      return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", error: "请完成安全验证后领取奖励", verificationId: VERIFICATION_ID, captchaId: CAPTCHA_ID, expiresAt: Date.now() + 300_000 }, 409)
    }
    if (u.endsWith("/api/workspace/points/reward-verification/verify")) {
      assert.equal(init.method, "POST")
      assert.equal(init.headers["X-Loomy-Reward-Verification"], undefined)
      return json({ success: true, data: {} })
    }
    throw new Error("unexpected " + u)
  }
  await withService(handler, async ({ svc, key, windows }) => {
    // 1) 发起签到 → 需要验证，自动打开隔离验证窗口
    const r1 = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key, origin: "null" }, body: { key: "loomy#ijfqo7" } })
    assert.equal(r1.json.status, "verification_required")
    assert.ok(r1.json.token)
    assert.equal(r1.json.verifyUrl, `http://127.0.0.1:${svc.port}/verify?t=${r1.json.token}`)
    assert.equal(r1.json.windowOpened, true)
    assert.equal(windows.length, 1)
    assert.equal(windows[0].url, r1.json.verifyUrl)

    // 2) 验证窗口加载验证页：注入 captchaId + 极验脚本
    const page = await raw(svc.port, "GET", `/verify?t=${r1.json.token}`)
    assert.equal(page.status, 200)
    assert.ok(page.text.includes("https://static.geetest.com/v4/gt4.js"))
    assert.ok(page.text.includes(CAPTCHA_ID))
    assert.ok(!page.text.includes(VERIFICATION_ID), "验证页不需要暴露 verificationId")
    assert.match(page.headers["content-security-policy"], /static\.geetest\.com/)
    const badPage = await raw(svc.port, "GET", "/verify?t=nope")
    assert.equal(badPage.status, 404)

    // 3) 会话还是 pending
    const sess = await raw(svc.port, "GET", `/api/session?token=${r1.json.token}`, { headers: { [KEY_HEADER]: key } })
    assert.equal(sess.json.state, "pending")

    // 4) 从别的来源提交验证 → 拒绝
    const crossVerify = await raw(svc.port, "POST", "/api/verify", { headers: { origin: "https://evil.example" }, body: { token: r1.json.token, materials: {} } })
    assert.equal(crossVerify.status, 403)

    // 5) 验证页（本服务来源）提交极验材料 → verifyReward → 带 X-Loomy-Reward-Verification 重试签到
    const materials = { lot_number: "lot-1", captcha_output: "out-1", pass_token: "pass-1", gen_time: "1798892503" }
    const done = await raw(svc.port, "POST", "/api/verify", {
      headers: { origin: `http://127.0.0.1:${svc.port}` },
      body: { token: r1.json.token, materials },
    })
    assert.equal(done.json.ok, true)
    assert.equal(done.json.state, "success")
    assert.equal(done.json.credit, 2000)
    assert.match(done.json.message, /签到成功 \+2000/)

    const verifyCall = calls.find((c) => c.u.endsWith("/api/workspace/points/reward-verification/verify"))
    assert.deepEqual(verifyCall.body, { verificationId: VERIFICATION_ID, ...materials })
    assert.equal(verifyCall.headers.Authorization, `Bearer ${ACCESS_B}`)
    const retry = calls.filter((c) => c.u.endsWith("/api/workspace/points/daily-check-in"))[1]
    assert.equal(retry.headers["X-Loomy-Reward-Verification"], VERIFICATION_ID)

    // 6) 会话已终态；重复提交幂等返回成功；再次打开验证页显示成功页
    const sess2 = await raw(svc.port, "GET", `/api/session?token=${r1.json.token}`, { headers: { [KEY_HEADER]: key } })
    assert.equal(sess2.json.state, "success")
    const again = await raw(svc.port, "POST", "/api/verify", { headers: { origin: `http://127.0.0.1:${svc.port}` }, body: { token: r1.json.token, materials } })
    assert.equal(again.json.ok, true)
    const page2 = await raw(svc.port, "GET", `/verify?t=${r1.json.token}`)
    assert.equal(page2.status, 200)
    assert.match(page2.text, /签到成功/)
  })
})

test("checkin：验证未通过 → 会话 failed 并给出原因", async () => {
  const VERIFICATION_ID = "w".repeat(64)
  await withService(
    async (url) => {
      const u = String(url)
      if (u.endsWith("/api/workspace/auth/points-summary")) return json(summary("available"))
      if (u.endsWith("/api/workspace/points/daily-check-in")) {
        return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: VERIFICATION_ID, captchaId: "c".repeat(32), expiresAt: Date.now() + 300_000 }, 409)
      }
      if (u.endsWith("/api/workspace/points/reward-verification/verify")) return json({ success: false, code: "FREE_REWARD_VERIFICATION_INVALID", error: "验证结果无效" }, 400)
      throw new Error("unexpected " + u)
    },
    async ({ svc, key }) => {
      const r1 = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
      const done = await raw(svc.port, "POST", "/api/verify", {
        headers: { origin: `http://127.0.0.1:${svc.port}` },
        body: { token: r1.json.token, materials: { lot_number: "a", captcha_output: "b", pass_token: "c", gen_time: "1" } },
      })
      assert.equal(done.json.ok, false)
      assert.match(done.json.error, /安全验证未通过/)
      const sess = await raw(svc.port, "GET", `/api/session?token=${r1.json.token}`, { headers: { [KEY_HEADER]: key } })
      assert.equal(sess.json.state, "failed")
    },
  )
})

test("checkin：登录失效业务码 → status expired", async () => {
  await withService(
    async () => json({ success: false, code: "100002", desc: "登录已失效" }),
    async ({ svc, key }) => {
      const r = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
      assert.equal(r.json.status, "expired")
    },
  )
})

test("reopen：会话仍 pending 时可重新打开验证窗口；未知 token 返回错误", async () => {
  const VERIFICATION_ID = "x".repeat(64)
  await withService(
    async (url) => {
      const u = String(url)
      if (u.endsWith("/points-summary")) return json(summary("available"))
      return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: VERIFICATION_ID, captchaId: "c".repeat(32), expiresAt: Date.now() + 300_000 }, 409)
    },
    async ({ svc, key, windows }) => {
      const r1 = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
      const r2 = await raw(svc.port, "POST", "/api/reopen", { headers: { [KEY_HEADER]: key }, body: { token: r1.json.token } })
      assert.equal(r2.json.ok, true)
      assert.equal(windows.length, 2)
      assert.equal(windows[0].closed, true, "重开前旧验证窗口应被关闭")
      const bad = await raw(svc.port, "POST", "/api/reopen", { headers: { [KEY_HEADER]: key }, body: { token: "nope" } })
      assert.equal(bad.json.ok, false)
    },
  )
})

test("并发重复 /api/verify：只提交一次 verify，另一路被挡为 verifying", async () => {
  const VERIFICATION_ID = "p".repeat(64)
  const calls = []
  const handler = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/points-summary")) return json(summary("available"))
    if (u.endsWith("/api/workspace/points/daily-check-in")) {
      calls.push({ u, headers: init.headers })
      if (init.headers["X-Loomy-Reward-Verification"] === VERIFICATION_ID) {
        return json({ success: true, data: { dailyCheckIn: { status: "claimed", amount: 2000, businessDate: "2027-01-02" } } })
      }
      return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: VERIFICATION_ID, captchaId: "c".repeat(32), expiresAt: Date.now() + 300_000 }, 409)
    }
    if (u.endsWith("/points/reward-verification/verify")) {
      calls.push({ u, headers: init.headers })
      await new Promise((r) => setTimeout(r, 80))
      return json({ success: true, data: {} })
    }
    throw new Error("unexpected " + u)
  }
  await withService(handler, async ({ svc, key }) => {
    const r1 = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
    const materials = { lot_number: "l", captcha_output: "o", pass_token: "p", gen_time: "1" }
    const post = () => raw(svc.port, "POST", "/api/verify", { headers: { origin: `http://127.0.0.1:${svc.port}` }, body: { token: r1.json.token, materials } })
    const [a, b] = await Promise.all([post(), post()])
    const results = [a.json, b.json]
    const okOnes = results.filter((x) => x.ok)
    const blocked = results.filter((x) => !x.ok)
    assert.equal(okOnes.length, 1, "只有一个提交能成功")
    assert.equal(okOnes[0].credit, 2000)
    assert.equal(blocked.length, 1)
    assert.equal(blocked[0].state, "verifying")
    assert.equal(calls.filter((c) => c.u.endsWith("/reward-verification/verify")).length, 1, "verify 只调一次")
    assert.equal(calls.filter((c) => c.u.endsWith("/daily-check-in")).length, 2, "签到只调 1 次（409）+ 重试 1 次")
    const sess = await raw(svc.port, "GET", `/api/session?token=${r1.json.token}`, { headers: { [KEY_HEADER]: key } })
    assert.equal(sess.json.state, "success")
  })
})

test("/api/verify：缺 Origin 被拒；材料里伪造的 verificationId 被服务端值覆盖", async () => {
  const VERIFICATION_ID = "q".repeat(64)
  let verifyBody = null
  const handler = async (url, init) => {
    const u = String(url)
    if (u.endsWith("/points-summary")) return json(summary("available"))
    if (u.endsWith("/api/workspace/points/daily-check-in")) {
      if (init.headers["X-Loomy-Reward-Verification"] === VERIFICATION_ID) {
        return json({ success: true, data: { dailyCheckIn: { status: "claimed", amount: 2000, businessDate: "2027-01-02" } } })
      }
      return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: VERIFICATION_ID, captchaId: "c".repeat(32), expiresAt: Date.now() + 300_000 }, 409)
    }
    if (u.endsWith("/points/reward-verification/verify")) {
      verifyBody = JSON.parse(init.body)
      return json({ success: true, data: {} })
    }
    throw new Error("unexpected " + u)
  }
  await withService(handler, async ({ svc, key }) => {
    const r1 = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
    const body = { token: r1.json.token, materials: { verificationId: "evil", lot_number: "l", captcha_output: "o", pass_token: "p", gen_time: "1" } }
    const noOrigin = await raw(svc.port, "POST", "/api/verify", { body })
    assert.equal(noOrigin.status, 403)
    const nullOrigin = await raw(svc.port, "POST", "/api/verify", { headers: { origin: "null" }, body })
    assert.equal(nullOrigin.status, 403)
    const ok = await raw(svc.port, "POST", "/api/verify", { headers: { origin: `http://127.0.0.1:${svc.port}` }, body })
    assert.equal(ok.json.ok, true)
    assert.equal(verifyBody.verificationId, VERIFICATION_ID)
  })
})

test("验证失败时上游错误文本经 HTML 转义后才显示在状态页", async () => {
  const VERIFICATION_ID = "h".repeat(64)
  const EVIL = '<img src=x onerror=alert(1)>'
  await withService(
    async (url) => {
      const u = String(url)
      if (u.endsWith("/points-summary")) return json(summary("available"))
      if (u.endsWith("/api/workspace/points/daily-check-in")) {
        return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: VERIFICATION_ID, captchaId: "c".repeat(32), expiresAt: Date.now() + 300_000 }, 409)
      }
      if (u.endsWith("/points/reward-verification/verify")) {
        return json({ success: false, code: "FREE_REWARD_VERIFICATION_INVALID", error: EVIL }, 400)
      }
      throw new Error("unexpected " + u)
    },
    async ({ svc, key }) => {
      const r1 = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
      const done = await raw(svc.port, "POST", "/api/verify", {
        headers: { origin: `http://127.0.0.1:${svc.port}` },
        body: { token: r1.json.token, materials: { lot_number: "a", captcha_output: "b", pass_token: "c", gen_time: "1" } },
      })
      assert.equal(done.json.ok, false)
      const page = await raw(svc.port, "GET", `/verify?t=${r1.json.token}`)
      assert.equal(page.status, 410)
      assert.ok(!page.text.includes(EVIL), "原始 HTML 标签不得出现在状态页")
      assert.ok(page.text.includes("&lt;img src=x onerror=alert(1)&gt;"))
    },
  )
})

test("挑战已过期时不打开验证窗口，直接 failed", async () => {
  await withService(
    async (url) => {
      const u = String(url)
      if (u.endsWith("/points-summary")) return json(summary("available"))
      return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: "e".repeat(64), captchaId: "c".repeat(32), expiresAt: Date.now() - 1000 }, 409)
    },
    async ({ svc, key, windows }) => {
      const r = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
      assert.equal(r.json.status, "failed")
      assert.match(r.json.message, /过期/)
      assert.equal(windows.length, 0)
    },
  )
})

test("checkin：未知账号 key → failed；签到成功但状态非 claimed → failed", async () => {
  await withService(
    async (url) => {
      const u = String(url)
      if (u.endsWith("/points-summary")) return json(summary("available"))
      // 200 success 但状态不是 claimed：不能报成功
      return json({ success: true, data: { dailyCheckIn: { status: "pending", amount: 0, businessDate: "2027-01-02" } } })
    },
    async ({ svc, key }) => {
      const unknown = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy#nope" } })
      assert.equal(unknown.json.status, "failed")
      const odd = await raw(svc.port, "POST", "/api/checkin", { headers: { [KEY_HEADER]: key }, body: { key: "loomy" } })
      assert.equal(odd.json.status, "failed")
      assert.match(odd.json.message, /未预期/)
    },
  )
})
