import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { usageHook, actionHook, CARD_ACTION_ID, CARD_ACTION } from "../src/hooks/usage.mjs"
import { setRunningPageService } from "../src/page/host-state.mjs"
import { startService } from "../src/page/server.mjs"
import { LoomyAuthPlugin } from "../index.mjs"

const auth = { type: "oauth", access: "a".repeat(32), name: "豪猪不是猪" }
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })
const summary = (status = "available") => ({
  success: true,
  data: { permanent: 14727, daily: 0, dailyCheckIn: { status, amount: 2000, businessDate: "2027-01-02", resetsAt: "2027-01-02T16:00:00.000Z" } },
})

function mockFetch(handler) {
  const orig = globalThis.fetch
  globalThis.fetch = handler
  return () => {
    globalThis.fetch = orig
  }
}

test("usage：未声明 cardActions 时不带 actions 字段（老版本 magpie 兼容）", async () => {
  const restore = mockFetch(async () => json(summary("available")))
  try {
    const out = await usageHook()(async () => auth)
    assert.equal(out.error, undefined)
    assert.equal(out.actions, undefined)
    const p = await LoomyAuthPlugin({})
    assert.equal(typeof p.auth.action, "function")
    const out2 = await p.auth.usage(async () => auth)
    assert.equal(out2.actions, undefined)
  } finally {
    restore()
  }
})

test("usage：cardActions 且今日未签到 → 用量卡挂「去验证签到」按钮；已签到时不挂", async () => {
  assert.equal(CARD_ACTION_ID, "checkin-verify")
  assert.match(CARD_ACTION.id, /^[a-z0-9_-]{1,40}$/)
  assert.ok(CARD_ACTION.label.length <= 40)
  assert.equal(CARD_ACTION.labels.zh, "去验证签到")

  let restore = mockFetch(async () => json(summary("available")))
  try {
    const p = await LoomyAuthPlugin({ magpie: { cardActions: true } })
    const out = await p.auth.usage(async () => auth)
    assert.deepEqual(out.actions, [CARD_ACTION])
  } finally {
    restore()
  }
  restore = mockFetch(async () => json(summary("claimed")))
  try {
    const out = await usageHook({ cardActions: true })(async () => auth)
    assert.equal(out.actions, undefined)
  } finally {
    restore()
  }
})

test("action：未知 id / 未登录 / 服务未运行 → 给出可读 message，不抛错", async () => {
  setRunningPageService(null)
  const action = actionHook()
  assert.match((await action(async () => auth, "loomy", { id: "other" })).message, /未知/)
  assert.match((await action(async () => null, "loomy", { id: CARD_ACTION_ID })).message, /未登录/)
  assert.match((await action(async () => auth, "loomy", { id: CARD_ACTION_ID })).message, /签到服务没有运行/)
})

test("action：把 getAuth 的结果交给服务的 checkinByAuth，并按签到结果转成卡片文案", async () => {
  const calls = []
  let reply = { status: "claimed", credit: 2000, message: "每日签到成功 +2000 积分（2027-01-02）" }
  setRunningPageService({
    async checkinByAuth(a) {
      calls.push(a)
      return reply
    },
  })
  try {
    const action = actionHook()
    const r1 = await action(async () => auth, "loomy", { id: CARD_ACTION_ID })
    assert.equal(r1.message, "每日签到成功 +2000 积分（2027-01-02）")
    assert.equal(calls[0], auth)

    reply = { status: "verification_required", windowOpened: true }
    const r2 = await action(async () => auth, "loomy", { id: CARD_ACTION_ID })
    assert.match(r2.message, /独立窗口/)

    reply = { status: "verification_required", windowOpened: false, windowError: "没有浏览器" }
    const r3 = await action(async () => auth, "loomy", { id: CARD_ACTION_ID })
    assert.match(r3.message, /面板/)
    assert.match(r3.message, /没有浏览器/)

    reply = { status: "expired", message: "Loomy 登录态已失效，请重新登录" }
    assert.match((await action(async () => auth, "loomy", { id: CARD_ACTION_ID })).message, /登录态已失效/)

    reply = { status: "failed", message: "每日签到失败：boom" }
    assert.match((await action(async () => auth, "loomy", { id: CARD_ACTION_ID })).message, /boom/)

    setRunningPageService({
      async checkinByAuth() {
        throw new Error("磁盘满")
      },
    })
    assert.match((await action(async () => auth, "loomy", { id: CARD_ACTION_ID })).message, /签到失败：磁盘满/)
  } finally {
    setRunningPageService(null)
  }
})

test("action 集成：用量卡按钮触发真实签到流程（按 access 匹配账号 → 409 挑战 → 起隔离验证窗口）", async () => {
  const ACCESS_A = "a".repeat(32)
  const ACCESS_B = "b".repeat(32)
  const VERIFICATION_ID = "z".repeat(64)
  const dir = mkdtempSync(join(tmpdir(), "loomy-card-test-"))
  writeFileSync(
    join(dir, "plugin-auth.json"),
    JSON.stringify({
      loomy: { type: "oauth", access: ACCESS_A, name: "豪猪sunny", accountId: "豪猪sunny", expires: Date.now() + 86400e3 },
      "loomy#ijfqo7": { type: "oauth", access: ACCESS_B, name: "豪猪不是猪", accountId: "豪猪不是猪", expires: Date.now() + 86400e3, metadata: { userId: "u-2" } },
      other: { type: "oauth", access: "x", name: "not-loomy" },
    }),
  )
  const seen = []
  const windows = []
  const svc = await startService({
    port: 0,
    configDir: dir,
    fetchImpl: async (url, init) => {
      const u = String(url)
      seen.push({ u, auth: init.headers.Authorization })
      if (u.endsWith("/api/workspace/auth/points-summary")) return json(summary("available"))
      if (u.endsWith("/api/workspace/points/daily-check-in")) {
        return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: VERIFICATION_ID, captchaId: "c".repeat(32), expiresAt: Date.now() + 300_000 }, 409)
      }
      throw new Error("unexpected " + u)
    },
    openWindow: (url) => {
      const w = { ok: true, url, closed: false, close() { w.closed = true } }
      windows.push(w)
      return w
    },
  })
  setRunningPageService(svc)
  try {
    const r = await actionHook()(async () => ({ type: "oauth", access: ACCESS_B }), "loomy", { id: CARD_ACTION_ID })
    assert.match(r.message, /独立窗口/)
    assert.equal(windows.length, 1)
    assert.match(windows[0].url, /\/verify\?t=/)
    assert.ok(seen.every((c) => c.auth === `Bearer ${ACCESS_B}`), "应该用被点击账号（按 access 匹配）的凭据")
  } finally {
    setRunningPageService(null)
    await svc.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
