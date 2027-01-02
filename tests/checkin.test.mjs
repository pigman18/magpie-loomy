import test from "node:test"
import assert from "node:assert/strict"
import { checkinHook } from "../src/hooks/usage.mjs"

const auth = { type: "oauth", access: "a".repeat(32) }

function mockFetch(handler) {
  const orig = globalThis.fetch
  globalThis.fetch = handler
  return () => { globalThis.fetch = orig }
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

test("checkin：available → 调用 daily-check-in 并返回 claimed", async () => {
  const calls = []
  const restore = mockFetch(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers })
    if (String(url).endsWith("/api/workspace/auth/points-summary")) {
      return json({ success: true, data: { permanent: 1000, daily: 0, dailyCheckIn: { status: "available", amount: 5000, businessDate: "2026-12-24", resetsAt: "2026-12-24T16:00:00.000Z" } } })
    }
    if (String(url).endsWith("/api/workspace/points/daily-check-in")) {
      assert.equal(init.method, "POST")
      assert.equal(init.headers.Authorization, `Bearer ${auth.access}`)
      assert.equal(init.headers.token, auth.access)
      return json({ success: true, data: { dailyCheckIn: { status: "claimed", amount: 5000, businessDate: "2026-12-24", resetsAt: "2026-12-24T16:00:00.000Z" } } })
    }
    throw new Error("unexpected " + url)
  })
  try {
    const out = await checkinHook()(async () => auth)
    assert.equal(out.outcome, "claimed")
    assert.equal(out.credit, 5000)
    assert.match(out.message, /每日签到成功 \+5000/)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].body, { businessDate: "2026-12-24" })
  } finally {
    restore()
  }
})

test("checkin：claimed → 返回 done 且不再 POST", async () => {
  const calls = []
  const restore = mockFetch(async (url) => {
    calls.push(String(url))
    return json({ success: true, data: { permanent: 1000, daily: 5000, dailyCheckIn: { status: "claimed", amount: 5000, businessDate: "2026-12-24", resetsAt: "2026-12-24T16:00:00.000Z" } } })
  })
  try {
    const out = await checkinHook()(async () => auth)
    assert.equal(out.outcome, "done")
    assert.match(out.message, /今日已签到/)
    assert.equal(calls.length, 1)
  } finally {
    restore()
  }
})

test("checkin：需要人机验证 → 官方 captcha 结果并指引「Loomy 签到」面板", async () => {
  const restore = mockFetch(async (url) => {
    if (String(url).endsWith("/api/workspace/auth/points-summary")) {
      return json({ success: true, data: { permanent: 0, daily: 0, dailyCheckIn: { status: "available", amount: 5000, businessDate: "2026-12-24" } } })
    }
    // 2027-01-02 实测响应：HTTP 409，顶层带 verificationId/captchaId/expiresAt
    return json({ success: false, code: "FREE_REWARD_VERIFICATION_REQUIRED", error: "请完成安全验证后领取奖励", verificationId: "v1", captchaId: "c1", expiresAt: 1798892503171 }, 409)
  })
  try {
    const out = await checkinHook()(async () => auth)
    assert.equal(out.outcome, "captcha")
    assert.match(out.message, /安全验证/)
    assert.match(out.message, /Loomy 签到/)
    assert.ok(out.message.length <= 300, "message 要满足 magpie 的 300 字上限")
  } finally {
    restore()
  }
})

test("checkin：登录失效业务码 → 抛 signIn expired", async () => {
  const restore = mockFetch(async () => json({ success: false, code: "100002", desc: "登录已失效" }))
  try {
    await assert.rejects(
      () => checkinHook()(async () => auth),
      (e) => e.signIn === "expired",
    )
  } finally {
    restore()
  }
})

import { usageHook } from "../src/hooks/usage.mjs"

test("usage：points-summary claimed 数据换算正确", async () => {
  const restore = mockFetch(async (url) => {
    assert.ok(String(url).endsWith("/api/workspace/auth/points-summary"))
    return json({ success: true, data: { permanent: 1000, daily: 4915, dailyCheckIn: { status: "claimed", amount: 5000, businessDate: "2026-12-24", resetsAt: "2026-12-24T16:00:00.000Z" } } })
  })
  try {
    const out = await usageHook()(async () => auth)
    assert.equal(out.error, undefined)
    assert.equal(out.windows.length, 3)
    const [total, dailyW, permW] = out.windows
    assert.equal(total.name, "积分合计")
    assert.equal(total.amount, 85)
    assert.equal(total.limit, 85 + 4915 + 1000)
    assert.equal(dailyW.aside, true)
    assert.equal(dailyW.amount, 85)
    assert.equal(dailyW.limit, 5000)
    assert.equal(permW.display, "1000 credits")
  } finally {
    restore()
  }
})

test("usage：未签到（available, daily 0）不虚报已用", async () => {
  const restore = mockFetch(async () => json({ success: true, data: { permanent: 1000, daily: 0, dailyCheckIn: { status: "available", amount: 5000, businessDate: "2026-12-24", resetsAt: "2026-12-24T16:00:00.000Z" } } }))
  try {
    const out = await usageHook()(async () => auth)
    const [total, dailyW] = out.windows
    assert.equal(total.amount, 0)
    assert.equal(total.limit, 1000)
    assert.equal(dailyW.amount, 0)
    assert.match(dailyW.display, /今日未签到/)
  } finally {
    restore()
  }
})
