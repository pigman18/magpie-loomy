// ⑥ auth.usage / auth.checkin —— 积分钱包与每日签到（复用自官方插件，MIT）

import { PROVIDER_NAME, AUTH_CODES } from "../context.mjs"
import {
  toNum,
  codeOf,
  messageOf,
  lapsedText,
  SignedOut,
  expired,
} from "../loomy/gateway.mjs"
import { beijingMidnight, totalOf } from "../loomy/quota.mjs"
import { warmDeviceToken } from "../loomy/device-token.mjs"
import { beijingDate, workspaceCall, dailyCheckInCall, needsRewardVerification } from "../loomy/points.mjs"
import { getRunningPageService } from "../page/host-state.mjs"

// 用量卡上的按钮（auth.usage 顶层 actions + auth.action）：id 要符合 magpie 的 ^[a-z0-9_-]{1,40}$
export const CARD_ACTION_ID = "checkin-verify"
export const CARD_ACTION = {
  id: CARD_ACTION_ID,
  label: "Verify & check in",
  labels: { zh: "去验证签到", "zh-TW": "去驗證簽到" },
}

export function usageHook({ cardActions = false } = {}) {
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
      // 今日还没签到时，给用量卡挂一个「去验证签到」按钮（点了插件自己走签到 / 隔离验证窗口）
      const actions = cardActions && !claimed ? [CARD_ACTION] : null
      return { plan: PROVIDER_NAME, user: a.name || a.accountId, windows, ...(actions ? { actions } : {}) }
    } catch (e) {
      if (e?.signIn === "expired") return { error: lapsedText(a, e.message), signIn: "expired" }
      return { error: String(e?.message ?? e), signIn: "kept" }
    }
  }
}

// 每日签到（Loomy 2.0 客户端的新接口，实测 2026-12-24）：
//   GET  {workspace}/api/workspace/auth/points-summary        → data.dailyCheckIn {status:"available"|"claimed", amount, businessDate, resetsAt}
//   POST {workspace}/api/workspace/points/daily-check-in {businessDate:"YYYY-MM-DD"} → data.dailyCheckIn {status:"claimed", amount, ...}
// 只要 Bearer + token 头（model session）即可，不要求网站会话 cookie；重复签到幂等返回 claimed。
// 旧接口 loomyad `/api/v1/points/first-login` 已不能刷新每日积分（返回成功但 dailyCheckIn 仍是 available）。
// 遇到人机验证（FREE_REWARD_VERIFICATION_REQUIRED）按 magpie 官方 captcha 结果返回：不伪造成功，
// message 告诉用户去哪里完成（「供应商 → 讯飞 Loomy」里的「Loomy 签到」面板会用隔离验证窗口处理）。
export const CHECKIN_CAPTCHA_MESSAGE =
  "每日签到需要安全验证（人机验证）：请在 magpie 的「供应商 → 讯飞 Loomy」里打开「Loomy 签到」面板完成验证，或在 Loomy 客户端 / 官网手动签到"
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
      p = await dailyCheckInCall(a.access, businessDate)
    } catch (e) {
      return { outcome: "failed", message: `每日签到失败：${e?.message ?? e}` }
    }
    if (AUTH_CODES.has(codeOf(p.json))) throw expired("Loomy 登录态已失效，无法签到（请重新登录）")
    if (!p.ok || p.json?.success !== true) {
      if (needsRewardVerification(p.json)) {
        return { outcome: "captcha", message: CHECKIN_CAPTCHA_MESSAGE }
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

// ⑦ auth.action —— 用量卡「去验证签到」按钮被点击时调用（magpie 仅在用户点击时调用，
// 不会自行触发）。它在插件宿主进程里执行：直接用正在运行的签到页服务走同一套流程——
// 今日已签到时回报文案；未签到直接签；需要人机验证时起隔离 Chromium 验证窗口并立即返回，
// 用户在窗口里完成极验后由服务端自动续完签到。返回的 message 显示在卡片/状态栏（≤300 字）。
export function actionHook() {
  return async function action(getAuth, provider, { id } = {}) {
    if (id !== CARD_ACTION_ID) return { message: `未知的签到操作（${String(id ?? "")}）` }
    let a
    try {
      a = await getAuth()
    } catch (e) {
      return { message: `读取账号失败：${e?.message ?? e}` }
    }
    if (a?.type !== "oauth" || !a.access) return { message: "Loomy 未登录" }
    const svc = getRunningPageService()
    if (!svc || typeof svc.checkinByAuth !== "function") {
      return { message: "签到服务没有运行（服务端口可能被占用），请到 magpie「供应商 → 讯飞 Loomy」的「Loomy 签到」面板重试" }
    }
    let r
    try {
      r = await svc.checkinByAuth(a)
    } catch (e) {
      return { message: `签到失败：${e?.message ?? e}` }
    }
    if (r?.status === "claimed" || r?.status === "done") return { message: String(r.message || "签到完成") }
    if (r?.status === "verification_required") {
      if (r.windowOpened) return { message: "每日签到需要安全验证：已在独立窗口打开验证页，完成后会自动签到" }
      return {
        message: `每日签到需要安全验证，但验证窗口没能打开${r.windowError ? `（${r.windowError}）` : ""}：请到 magpie「供应商 → 讯飞 Loomy」的「Loomy 签到」面板完成验证`,
      }
    }
    if (r?.status === "expired") return { message: String(r.message || "Loomy 登录态已失效，请重新登录") }
    return { message: String(r?.message || "签到失败") }
  }
}
