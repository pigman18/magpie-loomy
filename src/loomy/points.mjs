// 积分 / 每日签到 / 奖励安全验证（Loomy 2.0 客户端接口）
//
//   GET  {workspace}/api/workspace/auth/points-summary
//        → data.dailyCheckIn {status:"available"|"claimed", amount, businessDate, resetsAt}
//   POST {workspace}/api/workspace/points/daily-check-in  {businessDate:"YYYY-MM-DD"}
//        → 200 data.dailyCheckIn {status:"claimed", ...}
//        → 409/403 code=FREE_REWARD_VERIFICATION_REQUIRED
//          {verificationId, captchaId, expiresAt}（顶层字段；2027-01-02 实测 409）
//   POST {workspace}/api/workspace/points/reward-verification/verify
//        {verificationId, lot_number, captcha_output, pass_token, gen_time}
//   POST {workspace}/api/workspace/points/daily-check-in  {businessDate}
//        + header X-Loomy-Reward-Verification: <verificationId>   ← 验证通过后的重试
//
// 人机验证是极验 GeeTest v4：客户端在隔离窗口里 initGeetest4({captchaId, product:"bind",
// language:"zho", https:true, apiServers:["gcaptcha4.geetest.com"]})，成功后 getValidate()
// 给出 lot_number / captcha_output / pass_token / gen_time 四个材料。
// 来源：Loomy 2.0.2 客户端 app.asar（electron/chunk-MYPSKMC3.js RewardVerification / PointsClient，
// electron/chunk-2ADW5JLJ.js createCaptchaWindow，electron/risk/isolated.html）。
//
// 只要 Bearer + token 头（model session），不要求网站会话 cookie。

import { workspaceBase, CLIENT_FALLBACK_VERSION, REQUEST_TIMEOUT } from "../context.mjs"
import { codeOf } from "./gateway.mjs"

export const REWARD_VERIFY_HEADER = "X-Loomy-Reward-Verification"

/** 北京日历日期 YYYY-MM-DD */
export function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 3600e3).toISOString().slice(0, 10)
}

export function workspaceHeaders(session, { body = false, verificationId } = {}) {
  const h = {
    Accept: "application/json",
    Authorization: `Bearer ${session}`,
    token: session,
    "x-loomy-client": `loomy-desktop/${CLIENT_FALLBACK_VERSION}`,
  }
  if (body) h["Content-Type"] = "application/json"
  if (verificationId) h[REWARD_VERIFY_HEADER] = String(verificationId)
  return h
}

/**
 * 工作区接口调用（Bearer + token 双头）。verificationId 用于验证通过后的奖励网关重试。
 * @returns {Promise<{ok:boolean,status:number,json:any,text:string}>}
 */
export async function workspaceCall(method, path, session, body, { verificationId, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT } = {}) {
  const res = await fetchImpl(workspaceBase() + path, {
    method,
    headers: workspaceHeaders(session, { body: body !== undefined, verificationId }),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { ok: res.ok, status: res.status, json, text }
}

const toEpochMs = (v) => {
  let n = NaN
  if (typeof v === "number" && Number.isFinite(v)) n = v
  else if (typeof v === "string" && v.trim()) {
    n = Number(v)
    if (!Number.isFinite(n)) {
      const t = Date.parse(v)
      return Number.isFinite(t) ? t : 0
    }
  }
  if (!Number.isFinite(n) || n <= 0) return 0
  // 上游实测是毫秒；小于 1e12 视为秒级时间戳
  return n < 1e12 ? Math.round(n * 1000) : n
}

const nonEmptyString = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")

/** 是否需要人机验证：业务码 FREE_REWARD_VERIFICATION_REQUIRED 或响应里带 verificationId/captchaId */
export function needsRewardVerification(payload) {
  return (
    codeOf(payload) === "FREE_REWARD_VERIFICATION_REQUIRED" ||
    Boolean(payload?.verificationId || payload?.captchaId || payload?.details?.verificationId || payload?.details?.captchaId)
  )
}

/**
 * 解析奖励验证挑战：{verificationId, captchaId, expiresAt(ms)}；字段不全返回 null。
 * 兼容字段在顶层（实测）或 details 里两种形态。
 */
export function parseRewardChallenge(payload) {
  const details = payload?.details && typeof payload.details === "object" ? payload.details : {}
  const verificationId = nonEmptyString(payload?.verificationId) || nonEmptyString(details.verificationId)
  const captchaId = nonEmptyString(payload?.captchaId) || nonEmptyString(details.captchaId)
  const expiresAt = toEpochMs(payload?.expiresAt) || toEpochMs(details.expiresAt)
  if (!verificationId || !captchaId) return null
  return { verificationId, captchaId, expiresAt }
}

/** 极验回传材料归一化：{verificationId, lot_number, captcha_output, pass_token, gen_time}；不完整返回 null */
export function materialsOf(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  const str = (v) => {
    if (typeof v === "number" && Number.isSafeInteger(v)) return String(v)
    return typeof v === "string" ? v : ""
  }
  const lot_number = str(input.lot_number)
  const captcha_output = str(input.captcha_output)
  const pass_token = str(input.pass_token)
  const gen_time = str(input.gen_time)
  const verificationId = str(input.verificationId)
  if (!lot_number || !captcha_output || !pass_token || !gen_time || !verificationId) return null
  return { verificationId, lot_number, captcha_output, pass_token, gen_time }
}

export const dailyCheckInCall = (session, businessDate, { verificationId, ...opts } = {}) =>
  workspaceCall("POST", "/api/workspace/points/daily-check-in", session, { businessDate }, { verificationId, ...opts })

export const verifyRewardCall = (session, materials, opts = {}) => {
  const m = materialsOf(materials)
  if (!m) throw new Error("安全验证材料不完整")
  return workspaceCall("POST", "/api/workspace/points/reward-verification/verify", session, m, opts)
}
