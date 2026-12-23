// 账号域/积分域/网关通用逻辑（复用自 @magpie-community/opencode-loomy-auth，MIT）
//
// 包含：
//   - 业务码错误映射（businessRefusal / deniedStatus / retryableRefusal）
//   - 账号域 HMAC-SHA1 签名（短信登录两步 signedPost）
//   - tokenRequest：积分/签到/模型目录等 /api/v1 /api/v2 请求（token + Bearer 双头）
//   - 小工具（手机号归一、账号名、登录日期文案、base 信封）

import { createHash, createHmac, randomUUID } from "node:crypto"
import {
  OK,
  AUTH_CODES,
  REQUEST_TIMEOUT,
  SESSION_TTL,
  xfyunBase,
  integrationBase,
  appId,
  accessKeyId,
  accessKeySecret,
} from "../context.mjs"

export const toNum = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}
export const codeOf = (payload) => String(payload?.code ?? "").trim()
export const messageOf = (payload) => String(payload?.desc ?? payload?.message ?? "").trim()

// 账号登录时间 / 失效文案（官方插件同款）
export function signedInAt(a) {
  const at = Number(a?.signedInAt)
  if (Number.isFinite(at) && at > 0) return at
  const exp = Number(a?.expires)
  return Number.isFinite(exp) && exp > SESSION_TTL ? exp - SESSION_TTL : 0
}
export function lapsedText(a, said) {
  const at = signedInAt(a)
  let when = ""
  if (at) {
    const d = new Date(at + 8 * 3600e3) // Beijing
    when = `；这次登录在 ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`
  }
  return `Loomy 登录态已失效（${said || "code=100002"}${when}），请重新登录`
}

export class SignedOut extends Error {}
export const expired = (message) => Object.assign(new Error(message), { signIn: "expired" })

export const errorResponse = (status, message) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } })

// 「内容太长了…」改写成 magpie tooLongRe 认识的「上下文超出长度限制」（官方插件同款）
const TOO_LONG_SAID = /内容太长(了)?|内容过长/
const TOO_LONG_REWORDED = "上下文超出长度限制"

export function retryableRefusal(status, body) {
  if (status !== 400 && status !== 413 && status !== 422) return null
  if (!TOO_LONG_SAID.test(body)) return null
  return new Response(body.replace(TOO_LONG_SAID, TOO_LONG_REWORDED), {
    status,
    headers: { "content-type": "application/json", "x-loomy-vendor-status": String(status) },
  })
}

const REFUSAL_MAX = 64 << 10
export async function businessRefusal(res, a) {
  const ct = res.headers.get("content-type") ?? ""
  if (!/json/i.test(ct) || /event-stream/i.test(ct)) return res
  const text = await res.text()
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const same = () => new Response(text, { status: res.status, statusText: res.statusText, headers })
  if (text.length > REFUSAL_MAX) return same()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return same()
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return same()
  const code = codeOf(payload)
  if (!code || code === OK) return same()
  const said = messageOf(payload)
  if (AUTH_CODES.has(code)) {
    const r = errorResponse(401, lapsedText(a, said || `code=${code}`))
    r.headers.set("x-magpie-sign-in", "expired")
    return r
  }
  return errorResponse(502, `Loomy 拒绝了请求：${said || "无错误说明"}（code=${code}）`)
}

function deniedText(status, said) {
  const words = String(said ?? "").replace(/\s+/g, " ").trim().slice(0, 300)
  return `Loomy 网关返回 HTTP ${status}，不是登录失效（Loomy 的登录失效是 HTTP 200 加业务码 100002），多半是代理或网络拦截了这次请求${words ? `：${words}` : ""}`
}

export async function deniedStatus(res, a) {
  const text = await res.text().catch(() => "")
  let code = ""
  let said = ""
  try {
    const payload = JSON.parse(text)
    code = codeOf(payload)
    said = messageOf(payload)
  } catch {}
  if (AUTH_CODES.has(code)) {
    const r = errorResponse(401, lapsedText(a, said || `code=${code}`))
    r.headers.set("x-magpie-sign-in", "expired")
    return r
  }
  const r = errorResponse(502, deniedText(res.status, said || text))
  r.headers.set("x-magpie-sign-in", "kept")
  return r
}

export async function bodyText(input, init) {
  const b = init.body ?? (input instanceof Request ? await input.clone().text() : undefined)
  return typeof b === "string" ? b : new TextDecoder().decode(b)
}

// ── 账号域 HMAC-SHA1 签名（与官方插件/客户端 sign.js 相同）─────────────────

export function escapeSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
}
export function escapedPath(path) {
  let clean = path.startsWith("/") ? path : `/${path}`
  if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1)
  return clean.split("/").map(escapeSegment).join("/")
}
export function contentMD5(bodyString) {
  if (!bodyString) return ""
  return createHash("md5").update(bodyString).digest("base64")
}
export function utcDateString() {
  return new Date().toUTCString()
}
export function signHeaders(method, path, bodyString) {
  const md5 = contentMD5(bodyString)
  const date = utcDateString()
  const nonce = randomUUID()
  const stringToSign = [method.toUpperCase(), escapedPath(path), "", md5, "application/json", date, nonce, "", ""].join("\n")
  const signature = createHmac("sha1", accessKeySecret()).update(stringToSign).digest("base64")
  const headers = {
    Authorization: `account ${accessKeyId()}:${signature}`,
    Date: date,
    Nonce: nonce,
    "Content-Type": "application/json",
  }
  if (md5) headers["Content-MD5"] = md5
  return headers
}

export function makeBase() {
  return {
    appid: appId(),
    modelid: "Web",
    version: "1.0.0",
    devid: "web",
    ua: "Loomy|Desktop|Electron|macOS",
    traceid: [...createHash("md5").update(randomUUID()).digest().slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join(""),
  }
}

export async function signedPost(pathname, body) {
  const bodyString = JSON.stringify(body)
  const res = await fetch(xfyunBase() + pathname, {
    method: "POST",
    headers: signHeaders("POST", pathname, bodyString),
    body: bodyString,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  })
  const payload = await res.json().catch(() => null)
  if (!payload) throw new Error(`Loomy 账号接口返回了无法解析的内容（HTTP ${res.status}）`)
  if (!res.ok) throw new Error(`Loomy 账号接口返回 HTTP ${res.status}: ${messageOf(payload)}`)
  return payload
}

// 积分/签到/模型目录等网关请求（token + Bearer 双头；官方插件同款）
export async function tokenRequest(method, path, session, body) {
  if (!session?.trim()) throw new SignedOut("Loomy 账号缺少 session")
  const init = {
    method,
    headers: { token: session, Authorization: `Bearer ${session}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  }
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json"
    init.body = JSON.stringify(body)
  }
  const res = await fetch(integrationBase() + path, init)
  if (res.status === 401 || res.status === 403) {
    const text = await res.text().catch(() => "")
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {}
    if (AUTH_CODES.has(codeOf(payload))) throw expired(messageOf(payload) || `code=${codeOf(payload)}`)
    throw new Error(deniedText(res.status, messageOf(payload) || text))
  }
  const payload = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`Loomy 接口返回 HTTP ${res.status}`)
  if (!payload) throw new Error("Loomy 接口返回了无法解析的内容")
  return payload
}

export function pastedName(session) {
  return `手动粘贴 ···${String(session).slice(-6)}`
}

export function normalizePhone(raw) {
  const trimmed = String(raw ?? "").replace(/[\s-]/g, "")
  let digits = trimmed.replace(/^\+86/, "")
  if (digits.length === 13 && digits.startsWith("86")) digits = digits.slice(2)
  if (/^1[3-9]\d{9}$/.test(digits)) return digits
  return null
}

export function fellBack(models) {
  return Object.defineProperty(models, Symbol.for("magpie.fellBack"), { value: true, configurable: true })
}
