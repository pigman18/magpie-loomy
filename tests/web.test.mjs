import test from "node:test"
import assert from "node:assert/strict"
import {
  parseCallbackUrl,
  findWebsiteCookie,
  startWebLogin,
  completeWebLogin,
  renewDeviceTokenViaWeb,
  pollEvidenceResult,
} from "../src/loomy/web.mjs"
import { resolveDeviceToken, clearDeviceTokenCache, warmDeviceToken } from "../src/loomy/device-token.mjs"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// 测试不碰真实缓存（~/.config/magpie/loomy-device-token.json）
process.env.LOOMY_DEVICE_TOKEN_FILE = join(mkdtempSync(join(tmpdir(), "loomy-token-test-")), "tokens.json")

const VERIFIER = "v".repeat(43)
const STATE = "s".repeat(43)

function jsonResponse(obj, { status = 200, setCookie } = {}) {
  const headers = { "content-type": "application/json" }
  if (setCookie) headers["set-cookie"] = setCookie
  return new Response(JSON.stringify(obj), { status, headers })
}

test("parseCallbackUrl：合法回调与各种错误输入", () => {
  const good = "loomy-desktop://auth/callback?code=abc_DEF-1&state=st_1&request_id=rq_1"
  assert.deepEqual(parseCallbackUrl(good), { code: "abc_DEF-1", state: "st_1", requestId: "rq_1" })
  assert.throws(() => parseCallbackUrl("https://loomy.xunfei.cn/auth/desktop/authorize?request_id=x"), /不是 Loomy 登录回调地址/)
  assert.throws(() => parseCallbackUrl("loomy-desktop://auth/callback?code=a&state=b"), /缺少参数/)
  assert.throws(() => parseCallbackUrl("loomy-desktop://auth/callback?code=a&state=b&request_id=c&x=1"), /缺少参数/)
  assert.throws(() => parseCallbackUrl("loomy-desktop://auth/callback?code=a&state=b&request_id=" + "x".repeat(300)), /缺少参数|无效/)
})

test("findWebsiteCookie：Set-Cookie 与响应体字段", () => {
  assert.equal(findWebsiteCookie(["theme=dark; Path=/", "loomy_web_session=ABC123; Path=/; HttpOnly; Secure"], {}), "ABC123")
  assert.equal(findWebsiteCookie([], { websiteCookie: "loomy_web_session=XYZ" }), "XYZ")
  assert.equal(findWebsiteCookie([], { cookie: "C" }), "C")
  assert.equal(findWebsiteCookie([], {}), null)
})

test("startWebLogin：生成 PKCE 并校验 authorizeUrl", async () => {
  let captured
  const fetchImpl = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) }
    return jsonResponse({
      success: true,
      data: {
        requestId: "RID123",
        authorizeUrl: "https://loomy.xunfei.cn/auth/desktop/authorize?request_id=RID123",
        expiresIn: 600,
        deviceEvidence: { requestId: "RID123", version: 1 },
      },
    })
  }
  const p = await startWebLogin({ fetchImpl })
  assert.equal(captured.url, "https://loomy.xunfei.cn/api/auth/desktop/requests")
  assert.equal(captured.body.clientId, "loomy-desktop")
  assert.equal(captured.body.redirectUri, "loomy-desktop://auth/callback")
  assert.equal(captured.body.codeChallengeMethod, "S256")
  assert.equal(captured.body.codeChallenge.length, 43)
  assert.deepEqual(captured.body.deviceEvidence, { version: 1 })
  assert.equal(p.requestId, "RID123")
  assert.equal(p.verifier.length, 43)
  assert.equal(p.state.length, 43)
  assert.match(p.authorizeUrl, /\/auth\/desktop\/authorize\?request_id=RID123$/)
})

test("startWebLogin：响应里的 authorizeUrl 不匹配时拒绝", async () => {
  const fetchImpl = async () => jsonResponse({ success: true, data: { requestId: "RID1", authorizeUrl: "https://evil.example/auth/desktop/authorize?request_id=RID1", expiresIn: 600 } })
  await assert.rejects(() => startWebLogin({ fetchImpl }), /authorizeUrl 不匹配/)
})

test("completeWebLogin：换令牌 → 轮询设备令牌 → 换 model session", async () => {
  const pending = { requestId: "RID1", verifier: VERIFIER, state: STATE, authorizeUrl: "https://loomy.xunfei.cn/auth/desktop/authorize?request_id=RID1", expiresAt: Date.now() + 60_000 }
  const pasted = `loomy-desktop://auth/callback?code=CODE1&state=${STATE}&request_id=RID1`
  let resultCalls = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(url)
    if (url.endsWith("/api/auth/desktop/token")) {
      assert.deepEqual(JSON.parse(init.body), { requestId: "RID1", code: "CODE1", codeVerifier: VERIFIER, clientId: "loomy-desktop", redirectUri: "loomy-desktop://auth/callback" })
      return jsonResponse({ success: true, data: { credentialType: "website_cookie", userId: "u1", phone: "13800000000", completionToken: "CT1" } }, { setCookie: "loomy_web_session=COOKIE1; Path=/; HttpOnly" })
    }
    if (url.endsWith("/api/auth/desktop/complete")) return jsonResponse({ success: true, data: { state: "completed" } })
    if (url.endsWith("/api/workspace/device-evidence/result")) {
      resultCalls++
      if (resultCalls === 1) return jsonResponse({ success: true, data: { state: "waiting" } })
      return jsonResponse({ success: true, data: { state: "delivered", deviceToken: "v2:TOK", remainingMs: 1_000_000, completionToken: "EC1", consentVersion: "c", sdkVersion: "s" } })
    }
    if (url.endsWith("/api/workspace/device-evidence/complete")) return jsonResponse({ success: true, data: { state: "completed" } })
    if (url.endsWith("/api/workspace/auth/model-session")) return jsonResponse({ success: true, data: { userId: "u1", session: "a".repeat(32), expiresAt: 1234567890 } })
    if (url.endsWith("/api/workspace/auth/profile")) return jsonResponse({ success: true, data: { nickname: "测试昵称", headpic: "https://example/avatar.png", sign: null } })
    throw new Error("unexpected " + url)
  }
  const out = await completeWebLogin({ pending, pasted, fetchImpl, pollOptions: { intervalMs: 1, timeoutMs: 500 } })
  assert.equal(out.cookie, "COOKIE1")
  assert.equal(out.session, "a".repeat(32))
  assert.equal(out.deviceToken, "v2:TOK")
  assert.equal(out.userId, "u1")
  assert.equal(out.nickname, "测试昵称")
  assert.equal(out.headpic, "https://example/avatar.png")
  assert.ok(out.deviceTokenExpiresAt > Date.now())
  assert.equal(resultCalls, 2)
})

test("completeWebLogin：state 不匹配时报错且不调用网络", async () => {
  const pending = { requestId: "RID1", verifier: VERIFIER, state: STATE, authorizeUrl: "https://loomy.xunfei.cn/auth/desktop/authorize?request_id=RID1", expiresAt: Date.now() + 60_000 }
  const pasted = "loomy-desktop://auth/callback?code=C&state=OTHER&request_id=RID1"
  let called = false
  await assert.rejects(() => completeWebLogin({ pending, pasted, fetchImpl: async () => { called = true; return jsonResponse({}) } }), /不匹配/)
  assert.equal(called, false)
})

test("renewDeviceTokenViaWeb：requests → 浏览器打开 openUrl → 轮询 delivered → complete", async () => {
  const opened = []
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(url)
    const body = JSON.parse(init.body)
    if (url.endsWith("/api/workspace/device-evidence/requests")) {
      assert.equal(body.silent, true)
      assert.equal(body.clientId, "loomy-desktop")
      assert.match(init.headers.Cookie, /loomy_web_session=COOKIE1/)
      return jsonResponse({ success: true, data: { requestId: "RID9", openUrl: "https://loomy.xunfei.cn/auth/desktop/device-evidence?request_id=RID9#launch_ticket=TK" } })
    }
    if (url.endsWith("/api/workspace/device-evidence/result")) {
      return jsonResponse({ success: true, data: { state: "delivered", deviceToken: "v2:NEW", remainingMs: 1_500_000, completionToken: "CC" } })
    }
    if (url.endsWith("/api/workspace/device-evidence/complete")) return jsonResponse({ success: true, data: { state: "completed" } })
    throw new Error("unexpected " + url)
  }
  const out = await renewDeviceTokenViaWeb({ cookie: "COOKIE1", fetchImpl, openBrowser: async (u) => { opened.push(u); return { close: async () => {} } }, intervalMs: 1, timeoutMs: 500 })
  assert.equal(opened.length, 1)
  assert.match(opened[0], /device-evidence\?request_id=RID9#launch_ticket=TK$/)
  assert.equal(out.deviceToken, "v2:NEW")
  assert.ok(out.remainingMs > 0)
  assert.ok(calls.some((c) => c.endsWith("/api/workspace/device-evidence/complete")))
})

test("resolveDeviceToken：网页会话走 renewImpl 并缓存；失败回落 ClientUnavailableError", async () => {
  clearDeviceTokenCache()
  let n = 0
  const renewImpl = async () => {
    n++
    return { deviceToken: "v2:CACHED", expiresAt: Date.now() + 10 * 60_000 }
  }
  const auth = { metadata: { websiteCookie: "C1" } }
  const a = await resolveDeviceToken(auth, { renewImpl })
  const b = await resolveDeviceToken(auth, { renewImpl })
  assert.equal(a, "v2:CACHED")
  assert.equal(b, "v2:CACHED")
  assert.equal(n, 1)
  clearDeviceTokenCache()

  const prevExe = process.env.LOOMY_EXE
  process.env.LOOMY_EXE = "C:/definitely/not/loomy/Loomy.exe"
  try {
    await assert.rejects(
      () => resolveDeviceToken({ metadata: { websiteCookie: "C2" } }, { renewImpl: async () => { throw new Error("boom") } }),
      /更新 Loomy 设备令牌失败/,
    )
  } finally {
    if (prevExe === undefined) delete process.env.LOOMY_EXE
    else process.env.LOOMY_EXE = prevExe
    clearDeviceTokenCache()
  }
})

test("resolveDeviceToken：令牌落盘，宿主重启（清内存）后不再续期", async () => {
  clearDeviceTokenCache()
  let n = 0
  const renewImpl = async () => {
    n++
    return { deviceToken: "v2:PERSISTED", expiresAt: Date.now() + 10 * 60_000 }
  }
  const auth = { metadata: { websiteCookie: "PERSIST-COOKIE" } }
  assert.equal(await resolveDeviceToken(auth, { renewImpl }), "v2:PERSISTED")
  assert.equal(n, 1)
  // 模拟插件宿主重启：内存清空、缓存文件保留
  clearDeviceTokenCache()
  assert.equal(await resolveDeviceToken(auth, { renewImpl }), "v2:PERSISTED")
  assert.equal(n, 1)
  clearDeviceTokenCache(auth.metadata.websiteCookie)
})

test("resolveDeviceToken：临近过期先返回旧令牌，后台续期", async () => {
  clearDeviceTokenCache()
  let n = 0
  const renewImpl = async () => {
    n++
    return { deviceToken: "v2:NEW", expiresAt: Date.now() + 25 * 60_000 }
  }
  const auth = { metadata: { websiteCookie: "NEAR-EXPIRY", deviceToken: "v2:OLD", deviceTokenExpiresAt: Date.now() + 2 * 60_000 } }
  const t0 = Date.now()
  assert.equal(await resolveDeviceToken(auth, { renewImpl }), "v2:OLD")
  assert.ok(Date.now() - t0 < 1000, "不应等待后台续期")
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(n, 1)
  // 后台续期完成后，下一次请求拿到新令牌
  assert.equal(await resolveDeviceToken(auth, { renewImpl }), "v2:NEW")
  clearDeviceTokenCache(auth.metadata.websiteCookie)
})

test("resolveDeviceToken：已过期时同步续期", async () => {
  clearDeviceTokenCache()
  let n = 0
  const renewImpl = async () => {
    n++
    return { deviceToken: "v2:FRESH", expiresAt: Date.now() + 25 * 60_000 }
  }
  const auth = { metadata: { websiteCookie: "EXPIRED", deviceToken: "v2:STALE", deviceTokenExpiresAt: Date.now() - 1000 } }
  assert.equal(await resolveDeviceToken(auth, { renewImpl }), "v2:FRESH")
  assert.equal(n, 1)
  clearDeviceTokenCache(auth.metadata.websiteCookie)
})

test("warmDeviceToken：续期失败后进入退避，不会每次调用都重开浏览器", async () => {
  clearDeviceTokenCache()
  let n = 0
  const renewImpl = async () => {
    n++
    throw new Error("evidence boom")
  }
  const auth = { metadata: { websiteCookie: "BACKOFF-COOKIE" } }
  assert.equal(await warmDeviceToken(auth, { renewImpl }), false)
  assert.equal(await warmDeviceToken(auth, { renewImpl }), false)
  assert.equal(n, 1)
  clearDeviceTokenCache(auth.metadata.websiteCookie)
})

test("pollEvidenceResult：终态立即返回", async () => {
  const fetchImpl = async () => jsonResponse({ success: true, data: { state: "failed" } })
  const r = await pollEvidenceResult({ requestId: "R", verifier: VERIFIER, cookie: "C", fetchImpl, intervalMs: 1, timeoutMs: 100 })
  assert.equal(r.state, "failed")
})


import { extractCallbackUrl, browserCandidates } from "../src/loomy/browser.mjs"

test("extractCallbackUrl：从 JSON/转义文本中抠出回调地址", () => {
  const raw = '{"status":"authenticated","callbackUrl":"loomy-desktop://auth/callback?code=ABC_1-x&state=ST&request_id=RQ","maskedPhone":"136****4458"}'
  assert.equal(extractCallbackUrl(raw), "loomy-desktop://auth/callback?code=ABC_1-x&state=ST&request_id=RQ")
  const escaped = '"loomy-desktop://auth/callback?code=C\\u0026state=S\\u0026request_id=R"'
  assert.equal(extractCallbackUrl(escaped), "loomy-desktop://auth/callback?code=C&state=S&request_id=R")
  assert.equal(extractCallbackUrl("nothing here"), null)
})

test("browserCandidates：Windows 返回非空候选并以 Edge 兜底", () => {
  const list = browserCandidates({ platform: "win32", env: { PROGRAMFILES: "C:\\PF", "PROGRAMFILES(X86)": "C:\\PF86" }, lookup: () => "" })
  assert.ok(list.length > 0)
  assert.ok(list.some((b) => b.name === "Edge"))
})
