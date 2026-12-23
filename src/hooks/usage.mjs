// ⑥ auth.usage / auth.checkin —— 积分钱包与每日签到（复用自官方插件，MIT）

import { PROVIDER_NAME, OK, AUTH_CODES } from "../context.mjs"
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

const POINTS_PATH = "/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat"

export function usageHook() {
  return async function usage(getAuth) {
    let a
    try {
      a = await getAuth()
      if (a?.type !== "oauth") return { error: "not signed in", signIn: "kept" }
      const payload = await tokenRequest("GET", POINTS_PATH, a.access)
      const code = codeOf(payload)
      if (AUTH_CODES.has(code)) return { error: lapsedText(a, messageOf(payload) || `code=${code}`), signIn: "expired" }
      if (code !== OK) return { error: `积分查询失败：${messageOf(payload) || `code=${code}`}`, signIn: "kept" }
      const data = payload?.data?.data ?? payload?.data ?? {}
      const daily = toNum(data.dailyBalance)
      const permanent = toNum(data.balance)
      const pairPresent = toNum(data.dailyLimitPoints) != null && toNum(data.dailyRemainingPoints) != null
      if (daily == null && permanent == null && !pairPresent)
        return { error: `积分响应没有返回余额字段（${JSON.stringify(data).slice(0, 120)}）`, signIn: "kept" }
      const dailyLimit = toNum(data.dailyLimitPoints)
      const dailyRemaining = toNum(data.dailyRemainingPoints)
      const dailySpent = dailyLimit != null && dailyRemaining != null ? Math.min(dailyLimit, Math.max(0, dailyLimit - dailyRemaining)) : null
      const dailyWallet =
        dailyLimit != null && dailyRemaining != null
          ? { name: "每日赠送积分", used: dailyLimit > 0 ? (100 * dailySpent) / dailyLimit : 0, amount: dailySpent, limit: dailyLimit, unit: "credits", resetsAt: beijingMidnight(), span: 86400 }
          : daily != null
            ? { name: "每日赠送积分", used: 0, display: `${daily} credits` }
            : null
      const permanentWallet = permanent != null ? { name: "永久积分", used: 0, display: `${permanent} credits` } : null
      const windows = [...(dailyWallet ? [dailyWallet] : []), ...(permanentWallet ? [permanentWallet] : [])]
      const total = totalOf(dailyWallet, dailyLimit != null && dailyRemaining != null ? dailyRemaining : daily, permanent)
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

export function checkinHook() {
  return async function checkin(getAuth) {
    const a = await getAuth()
    if (a?.type !== "oauth" || !a.access) throw new SignedOut("Loomy：未登录")
    const readDaily = async () => {
      const rec = await tokenRequest("GET", POINTS_PATH, a.access)
      return toNum(rec?.data?.data?.dailyBalance ?? rec?.data?.dailyBalance)
    }
    let before
    try {
      before = await readDaily()
    } catch (e) {
      if (e?.signIn === "expired" || e instanceof SignedOut) throw expired("Loomy 登录态已失效，无法刷新每日积分（请重新登录）")
      return { outcome: "failed", message: `无法读取签到前余额，未执行每日刷新：${e?.message ?? e}` }
    }
    let payload
    try {
      payload = await tokenRequest("POST", "/api/v1/points/first-login", a.access, {})
    } catch (e) {
      if (e?.signIn === "expired" || e instanceof SignedOut) throw expired("Loomy 登录态已失效，无法刷新每日积分（请重新登录）")
      return { outcome: "failed", message: `每日积分刷新失败：${e?.message ?? e}` }
    }
    const code = codeOf(payload)
    if (AUTH_CODES.has(code)) throw expired("Loomy 登录态已失效，无法刷新每日积分（请重新登录）")
    if (code !== OK) return { outcome: "failed", message: `每日积分刷新失败：${messageOf(payload) || `code=${code}`}` }
    const after = toNum(payload?.data?.dailyBalance ?? payload?.data?.data?.dailyBalance) ?? (await readDaily().catch(() => null))
    const dailyMsg = after != null ? `每日赠送积分已刷新（当前 ${after}）` : "每日赠送积分已刷新"
    if (before != null && after != null && after > before)
      return { outcome: "claimed", credit: after - before, message: `${dailyMsg}；今日首登奖励 +${after - before}` }
    return { outcome: "done", message: dailyMsg }
  }
}
