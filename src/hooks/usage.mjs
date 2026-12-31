// ⑥ auth.usage / auth.checkin —— 积分钱包与每日签到（复用自官方插件，MIT）

import { PROVIDER_NAME, OK, AUTH_CODES, workspaceBase, CLIENT_FALLBACK_VERSION, REQUEST_TIMEOUT } from "../context.mjs"
import {
  toNum,
  codeOf,
  messageOf,
  lapsedText,
  SignedOut,
  expired,
  tokenRequest,
} from "../loomy/gateway.mjs"
import { beijingMidnight, totalOf } from "../loomy/quota.mjs"
import { warmDeviceToken } from "../loomy/device-token.mjs"

const POINTS_PATH = "/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat"

export function usageHook() {
  return async function usage(getAuth) {
    let a
    try {
      a = await getAuth()
      if (a?.type !== "oauth") return { error: "not signed in", signIn: "kept" }
      // 额度查询会被 magpie 周期性调用：顺带把设备令牌预热好（不阻塞本钩子）
      warmDeviceToken(a)
      // Loomy 2.0 客户端的积分摘要：GET /api/workspace/auth/points-summary（Bearer + token 头即可）
      // 返回 { permanent, daily, dailyCheckIn: { status, amount, businessDate, resetsAt } }
      const r = await workspaceCall("GET", "/api/workspace/auth/points-summary", a.access)
      const payload = r.json
      if (AUTH_CODES.has(codeOf(payload))) return { error: lapsedText(a, messageOf(payload) || `code=${codeOf(payload)}`), signIn: "expired" }
      if (!r.ok || payload?.success !== true) {
        const said = payload?.error || payload?.message || r.text.slice(0, 120) || `HTTP ${r.status}`
        return { error: `积分查询失败：${said}`, signIn: "kept" }
      }
      const data = payload.data || {}
      const permanent = toNum(data.permanent)
      const dailyRemaining = toNum(data.daily)
      if (permanent == null && dailyRemaining == null) {
        return { error: `积分响应没有返回余额字段（${JSON.stringify(data).slice(0, 120)}）`, signIn: "kept" }
      }
      const ci = data.dailyCheckIn || {}
      const dailyLimit = toNum(ci.amount)
      const claimed = ci.status === "claimed"
      const resetsAt = ci.resetsAt && Number.isFinite(Date.parse(ci.resetsAt)) ? Date.parse(ci.resetsAt) : beijingMidnight()
      // 每日钱包：已签到才把「上限 - 剩余」算已用；未签到（available）显示 0 / 上限，不虚报已用
      const dailySpent = dailyLimit != null && dailyRemaining != null ? (claimed ? Math.min(dailyLimit, Math.max(0, dailyLimit - dailyRemaining)) : 0) : null
      const dailyWallet =
        dailyLimit != null && dailyRemaining != null
          ? {
              name: "每日赠送积分",
              used: claimed && dailyLimit > 0 ? (100 * dailySpent) / dailyLimit : 0,
              amount: dailySpent,
              limit: dailyLimit,
              unit: "credits",
              resetsAt,
              span: 86400,
              ...(claimed ? {} : { display: `今日未签到（${dailyRemaining}/${dailyLimit}）` }),
            }
          : dailyRemaining != null
            ? { name: "每日赠送积分", used: 0, display: `${dailyRemaining} credits` }
            : null
      const permanentWallet = permanent != null ? { name: "永久积分", used: 0, display: `${permanent} credits` } : null
      const windows = [...(dailyWallet ? [dailyWallet] : []), ...(permanentWallet ? [permanentWallet] : [])]
      const total = totalOf(dailyWallet, dailyRemaining, permanent)
      if (total) {
        for (const w of windows) w.aside = true
        windows.unshift(total)
      }
      return { plan: PROVIDER_NAME, user: a.name || a.accountId, windows }
    } catch (e) {
      if (e?.signIn === "expired") return { error: lapsedText(a, e.message), signIn: "expired" }
      return { error: String(e?.message ?? e), signIn: "kept" }
    }
  }
}

function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 3600e3).toISOString().slice(0, 10)
}

function workspaceHeaders(session, withBody) {
  const h = {
    Accept: "application/json",
    Authorization: `Bearer ${session}`,
    token: session,
    "x-loomy-client": `loomy-desktop/${CLIENT_FALLBACK_VERSION}`,
  }
  if (withBody) h["Content-Type"] = "application/json"
  return h
}

async function workspaceCall(method, path, session, body) {
  const res = await fetch(workspaceBase() + path, {
    method,
    headers: workspaceHeaders(session, body !== undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { ok: res.ok, status: res.status, json, text }
}

// 每日签到（Loomy 2.0 客户端的新接口，实测 2026-12-24）：
//   GET  {workspace}/api/workspace/auth/points-summary        → data.dailyCheckIn {status:"available"|"claimed", amount, businessDate, resetsAt}
//   POST {workspace}/api/workspace/points/daily-check-in {businessDate:"YYYY-MM-DD"} → data.dailyCheckIn {status:"claimed", amount, ...}
// 只要 Bearer + token 头（model session）即可，不要求网站会话 cookie；重复签到幂等返回 claimed。
// 旧接口 loomyad `/api/v1/points/first-login` 已不能刷新每日积分（返回成功但 dailyCheckIn 仍是 available）。
export function checkinHook() {
  return async function checkin(getAuth) {
    const a = await getAuth()
    if (a?.type !== "oauth" || !a.access) throw new SignedOut("Loomy：未登录")
    warmDeviceToken(a)
    let r
    try {
      r = await workspaceCall("GET", "/api/workspace/auth/points-summary", a.access)
    } catch (e) {
      return { outcome: "failed", message: `读取签到状态失败：${e?.message ?? e}` }
    }
    if (AUTH_CODES.has(codeOf(r.json))) throw expired("Loomy 登录态已失效，无法签到（请重新登录）")
    if (!r.ok || r.json?.success !== true) {
      const said = r.json?.error || r.json?.message || r.text.slice(0, 120) || `HTTP ${r.status}`
      return { outcome: "failed", message: `读取签到状态失败：${said}` }
    }
    const data = r.json.data || {}
    const ci = data.dailyCheckIn || {}
    const amount = toNum(ci.amount)
    if (ci.status === "claimed") {
      return {
        outcome: "done",
        message: `今日已签到（${ci.businessDate || "今日"}，每日赠送积分 ${amount ?? 5000} 已到账，当前剩余 ${data.daily ?? "?"}）`,
      }
    }
    if (ci.status !== "available") {
      return { outcome: "failed", message: `当前签到状态不可用（${ci.status ?? "未知"}）` }
    }
    const businessDate = /^\d{4}-\d{2}-\d{2}$/.test(ci.businessDate || "") ? ci.businessDate : beijingDate()
    let p
    try {
      p = await workspaceCall("POST", "/api/workspace/points/daily-check-in", a.access, { businessDate })
    } catch (e) {
      return { outcome: "failed", message: `每日签到失败：${e?.message ?? e}` }
    }
    if (AUTH_CODES.has(codeOf(p.json))) throw expired("Loomy 登录态已失效，无法签到（请重新登录）")
    if (!p.ok || p.json?.success !== true) {
      const code = String(p.json?.code || "")
      if (code === "FREE_REWARD_VERIFICATION_REQUIRED" || p.json?.verificationId || p.json?.captchaId) {
        return { outcome: "failed", message: "每日签到需要安全验证（人机验证），无法自动完成，请在 Loomy 客户端或官网签到" }
      }
      const said = p.json?.error || p.json?.message || p.text.slice(0, 160) || `HTTP ${p.status}`
      return { outcome: "failed", message: `每日签到失败：${said}` }
    }
    const after = p.json.data?.dailyCheckIn || {}
    if (after.status === "claimed") {
      const credit = toNum(after.amount) ?? amount ?? 0
      return { outcome: "claimed", credit, message: `每日签到成功 +${credit} 积分（${after.businessDate || businessDate}）` }
    }
    return { outcome: "done", message: `每日签到已处理（状态 ${after.status ?? "未知"}）` }
  }
}
