// 网页登录（默认浏览器）+ 浏览器设备证据（TDID）获取 X-Loomy-Device-Token
//
// 流程（2026-12-23 从 Loomy 2.0.2 客户端代码与官网页面脚本核对，并用无头 Edge 实测打通设备证据步骤）：
//
// A) 网页登录（拿网站会话 loomy_web_session + 设备令牌）
//   1. POST {workspace}/api/auth/desktop/requests
//      {clientId:"loomy-desktop", redirectUri:"loomy-desktop://auth/callback", state, codeChallenge(S256),
//       codeChallengeMethod:"S256", deviceEvidence:{version:1}}
//      → {requestId, authorizeUrl:"…/auth/desktop/authorize?request_id=…", expiresIn, deviceEvidence:{requestId}}
//   2. 默认浏览器打开 authorizeUrl；用户用微信扫码/手机验证码登录，并勾选协议（含设备风险识别授权）。
//      登录成功后官网页面自己会跑腾讯 TDID SDK（设备证据）并调用 device-evidence/open|finish；
//      页面显示「复制登录令牌」按钮，复制得到 `loomy-desktop://auth/callback?code=…&state=…&request_id=…`。
//   3. 插件把用户粘贴的回调地址 POST {workspace}/api/auth/desktop/token
//      {requestId, code, codeVerifier, clientId, redirectUri} → 响应 Set-Cookie: loomy_web_session=… 等。
//   4. POST {workspace}/api/workspace/device-evidence/result {requestId, codeVerifier}（带 Cookie）轮询，
//      state=delivered 时返回 {deviceToken, remainingMs, completionToken, consentVersion, sdkVersion}。
//   5. POST {workspace}/api/workspace/auth/model-session（带 Cookie）→ model session（作 Bearer）。
//
// B) 设备令牌续期（约 28 分钟有效，remainingMs ≈ 1.68e6）
//   1. POST {workspace}/api/workspace/device-evidence/requests
//      {clientId:"loomy-desktop", version:1, codeChallengeMethod:"S256", codeChallenge, silent:true}（带 Cookie）
//      → {requestId, openUrl:"…/auth/desktop/device-evidence?request_id=…#launch_ticket=…"}
//   2. 用无头 Edge/Chrome（没有则回落到默认浏览器）打开 openUrl，页面里的 TDID SDK 自动采集并 finish
//      （实测无头 Edge 约 4 秒完成；该页面不需要登录 Cookie，靠 launch_ticket 授权）。
//   3. 轮询 device-evidence/result（带 Cookie）直到 delivered → deviceToken → complete。
//
// 安全提示：loomy_web_session 等同于账号网站会话，只存本机 magpie 的 plugin-auth.json（metadata）。

import { createHash, randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workspaceBase, CLIENT_FALLBACK_VERSION } from "../context.mjs"
import { resolveLoomyInstall } from "./client.mjs"

export const CLIENT_ID = "loomy-desktop"
export const REDIRECT_URI = "loomy-desktop://auth/callback"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const b64url = (buf) => Buffer.from(buf).toString("base64url")
const clientVersion = () => resolveLoomyInstall()?.version || CLIENT_FALLBACK_VERSION

function baseHeaders(extra = {}) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "X-Loomy-Client": `loomy-desktop/${clientVersion()}`,
    ...extra,
  }
}

function cookieHeaders(cookie, extra = {}) {
  const h = baseHeaders({
    Origin: workspaceBase(),
    Referer: `${workspaceBase()}/`,
    ...extra,
  })
  if (cookie) h.Cookie = `loomy_web_session=${cookie}`
  return h
}

async function postJson(url, body, headers, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  let setCookies = []
  try {
    if (typeof res.headers.getSetCookie === "function") setCookies = res.headers.getSetCookie()
  } catch {}
  if (!setCookies.length) {
    const sc = res.headers.get("set-cookie")
    if (sc) setCookies = [sc]
  }
  return { ok: res.ok, status: res.status, json, text, setCookies }
}

function errText(r) {
  return r.json?.error || r.json?.desc || r.json?.code || `HTTP ${r.status}`
}

async function getJson(url, headers, fetchImpl = fetch) {
  const res = await fetchImpl(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(20_000) })
  const text = await res.text().catch(() => "")
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { ok: res.ok, status: res.status, json, text }
}

/** 用网站会话取账号资料（昵称/头像）；失败返回 null，不阻塞登录 */
export async function fetchWorkspaceProfile({ cookie, fetchImpl = fetch } = {}) {
  if (!cookie) return null
  try {
    const r = await getJson(`${workspaceBase()}/api/workspace/auth/profile`, cookieHeaders(cookie), fetchImpl)
    if (!r.ok || r.json?.success !== true) return null
    const d = r.json.data || {}
    return {
      nickname: typeof d.nickname === "string" ? d.nickname.trim() : "",
      headpic: typeof d.headpic === "string" && d.headpic ? d.headpic : "",
    }
  } catch {
    return null
  }
}

// ── 登录回调地址解析 ────────────────────────────────────────────────────────

/** 解析用户粘贴的 loomy-desktop://auth/callback?code=&state=&request_id= */
export function parseCallbackUrl(raw) {
  const s = String(raw ?? "").trim()
  if (!s.startsWith(`${REDIRECT_URI}?`)) {
    throw new Error("粘贴的内容不是 Loomy 登录回调地址（应以 loomy-desktop://auth/callback? 开头）。请点页面上的「复制登录令牌」后再粘贴。")
  }
  let u
  try {
    u = new URL(s)
  } catch {
    throw new Error("登录回调地址无法解析，请重新复制。")
  }
  if (u.protocol !== "loomy-desktop:" || u.hostname !== "auth" || u.pathname !== "/callback") {
    throw new Error("登录回调地址格式不正确，请重新复制。")
  }
  const keys = [...new Set(u.searchParams.keys())].sort().join(",")
  if (keys !== "code,request_id,state") {
    throw new Error("登录回调地址缺少参数（需要 code、state、request_id），请重新复制完整的登录令牌。")
  }
  const code = u.searchParams.get("code") || ""
  const state = u.searchParams.get("state") || ""
  const requestId = u.searchParams.get("request_id") || ""
  const okToken = (v) => /^[A-Za-z0-9_-]{1,256}$/.test(v)
  if (!okToken(code) || !okToken(state) || !okToken(requestId)) {
    throw new Error("登录回调参数无效，请重新复制。")
  }
  return { code, state, requestId }
}

/** 从 Set-Cookie / 响应数据里找 loomy_web_session 的值 */
export function findWebsiteCookie(setCookies, data) {
  for (const sc of setCookies || []) {
    const m = /(?:^|[,\s])loomy_web_session=([^;,\s]+)/.exec(String(sc))
    if (m) return m[1]
  }
  for (const key of ["websiteCookie", "cookie", "sessionCookie", "loomyWebSession", "websiteSession"]) {
    const v = data?.[key]
    if (typeof v === "string" && v.trim()) return v.trim().replace(/^loomy_web_session=/, "")
  }
  return null
}

// ── A) 网页登录 ─────────────────────────────────────────────────────────────

/** 发起网页登录：返回待用户完成的 pending（含 verifier/state/requestId/authorizeUrl） */
export async function startWebLogin({ fetchImpl = fetch } = {}) {
  const verifier = randomBytes(32).toString("base64url")
  const state = randomBytes(32).toString("base64url")
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url")
  const r = await postJson(
    `${workspaceBase()}/api/auth/desktop/requests`,
    { clientId: CLIENT_ID, redirectUri: REDIRECT_URI, state, codeChallenge, codeChallengeMethod: "S256", deviceEvidence: { version: 1 } },
    baseHeaders(),
    fetchImpl,
  )
  if (!r.ok || r.json?.success !== true) throw new Error(`发起网页登录失败：${errText(r)}`)
  const data = r.json.data || {}
  let u
  try {
    u = new URL(data.authorizeUrl)
  } catch {
    throw new Error("网页登录响应无效（authorizeUrl 缺失）")
  }
  const ws = new URL(workspaceBase())
  if (
    u.origin !== ws.origin ||
    u.pathname !== `${ws.pathname.replace(/\/$/, "")}/auth/desktop/authorize` ||
    u.searchParams.get("request_id") !== data.requestId
  ) {
    throw new Error("网页登录响应无效（authorizeUrl 不匹配）")
  }
  const expiresIn = Math.min(600, Math.max(30, Number(data.expiresIn) || 600))
  return {
    requestId: data.requestId,
    verifier,
    state,
    authorizeUrl: u.href,
    expiresAt: Date.now() + expiresIn * 1000,
  }
}

/** 轮询 device-evidence/result（带 Cookie），直到 delivered 或终态/超时 */
export async function pollEvidenceResult({ requestId, verifier, cookie, fetchImpl = fetch, timeoutMs = 30_000, intervalMs = 1500 }) {
  const deadline = Date.now() + timeoutMs
  let last = { state: "unknown" }
  while (Date.now() < deadline) {
    let r
    try {
      r = await postJson(`${workspaceBase()}/api/workspace/device-evidence/result`, { requestId, codeVerifier: verifier }, cookieHeaders(cookie), fetchImpl)
    } catch (e) {
      last = { state: "error", error: String(e?.message ?? e) }
      await sleep(intervalMs)
      continue
    }
    const data = r.json?.data || {}
    last = { ...data, state: data.state || `http_${r.status}` }
    if (data.state === "delivered") return last
    if (["failed", "skipped", "cancelled", "expired", "completed"].includes(data.state)) return last
    await sleep(intervalMs)
  }
  return { ...last, state: "timeout" }
}

async function completeEvidence({ requestId, verifier, completionToken, cookie, fetchImpl = fetch }) {
  if (!completionToken) return
  return postJson(
    `${workspaceBase()}/api/workspace/device-evidence/complete`,
    { requestId, codeVerifier: verifier, completionToken },
    cookieHeaders(cookie),
    fetchImpl,
  )
}

/**
 * 完成网页登录：校验回调 → /api/auth/desktop/token 换网站会话 → 轮询设备令牌 → 换 model session
 */
export async function completeWebLogin({ pending, pasted, fetchImpl = fetch, pollOptions = {} }) {
  const cb = parseCallbackUrl(pasted)
  if (!pending?.requestId) throw new Error("登录流程已失效，请重新点一次登录。")
  if (Date.now() > pending.expiresAt) throw new Error("登录请求已过期（10 分钟内有效），请重新点一次登录。")
  if (cb.state !== pending.state) throw new Error("粘贴的登录令牌与当前登录请求不匹配，请从本次浏览器页面重新复制。")
  if (cb.requestId !== pending.requestId) throw new Error("粘贴的登录令牌与当前登录请求不匹配，请从本次浏览器页面重新复制。")

  const originHeaders = { Origin: workspaceBase(), Referer: pending.authorizeUrl }
  const tok = await postJson(
    `${workspaceBase()}/api/auth/desktop/token`,
    { requestId: pending.requestId, code: cb.code, codeVerifier: pending.verifier, clientId: CLIENT_ID, redirectUri: REDIRECT_URI },
    baseHeaders(originHeaders),
    fetchImpl,
  )
  if (!tok.ok || tok.json?.success !== true) throw new Error(`换取登录令牌失败：${errText(tok)}`)
  const data = tok.json.data || {}
  const cookie = findWebsiteCookie(tok.setCookies, data)
  if (!cookie) {
    throw new Error("登录令牌已换取，但响应里没有 loomy_web_session 网站会话（无法继续调用工作区接口）。")
  }

  // 通知服务端「桌面端已收到」——客户端会重试 3 次，失败不影响登录
  if (data.completionToken) {
    for (let i = 0; i < 3; i++) {
      try {
        const done = await postJson(
          `${workspaceBase()}/api/auth/desktop/complete`,
          { requestId: pending.requestId, codeVerifier: pending.verifier, completionToken: data.completionToken },
          baseHeaders(originHeaders),
          fetchImpl,
        )
        if (done.ok) break
      } catch {}
      await sleep(500)
    }
  }

  // 官网页面登录后会自动跑 TDID 设备证据；这里轮询结果拿 deviceToken（拿不到也允许登录，后续请求时再更新）
  let evidence = { state: "none" }
  try {
    evidence = await pollEvidenceResult({ requestId: pending.requestId, verifier: pending.verifier, cookie, fetchImpl, timeoutMs: 25_000, ...pollOptions })
  } catch {}
  let deviceToken = null
  let deviceTokenExpiresAt = 0
  if (evidence.state === "delivered" && typeof evidence.deviceToken === "string" && evidence.deviceToken) {
    deviceToken = evidence.deviceToken
    const remaining = Number(evidence.remainingMs) || 0
    deviceTokenExpiresAt = Date.now() + Math.max(0, remaining - 5000)
    await completeEvidence({ requestId: pending.requestId, verifier: pending.verifier, completionToken: evidence.completionToken, cookie, fetchImpl }).catch(() => {})
  }

  const ms = await postJson(`${workspaceBase()}/api/workspace/auth/model-session`, {}, cookieHeaders(cookie), fetchImpl)
  if (!ms.ok || ms.json?.success !== true) throw new Error(`换取模型会话失败：${errText(ms)}`)
  const session = ms.json.data || {}
  if (!session.session) throw new Error("模型会话响应里没有 session")

  const profile = await fetchWorkspaceProfile({ cookie, fetchImpl })

  return {
    cookie,
    session: session.session,
    userId: String(session.userId || data.userId || ""),
    expiresAt: Number(session.expiresAt) || 0,
    phone: data.phone || "",
    nickname: profile?.nickname || "",
    headpic: profile?.headpic || "",
    deviceToken,
    deviceTokenExpiresAt,
    evidenceState: evidence.state,
  }
}

// ── B) 设备令牌续期（默认/无头浏览器跑设备证据页）────────────────────────────

function findHeadlessBrowser() {
  if (process.platform !== "win32") return null
  const env = process.env.LOOMY_EVIDENCE_BROWSER?.trim()
  const cands = [
    env,
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean)
  return cands.find((p) => existsSync(p)) || null
}

/**
 * 打开设备证据页面让 TDID SDK 自动采集：
 *   优先用本机 Edge/Chrome 无头模式（不弹窗、约 4 秒完成）；没有则回落到默认浏览器（会短暂弹出标签页）。
 * 返回 { close }。
 */
export async function openEvidencePage(url, { headless = true } = {}) {
  const browser = headless ? findHeadlessBrowser() : null
  if (browser) {
    const profile = mkdtempSync(join(tmpdir(), "loomy-evidence-"))
    let child
    try {
      child = spawn(
        browser,
        ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--no-proxy-server", `--user-data-dir=${profile}`, url],
        { stdio: "ignore", windowsHide: true },
      )
    } catch {
      try {
        rmSync(profile, { recursive: true, force: true })
      } catch {}
      throw new Error("启动浏览器打开设备资料页失败")
    }
    child.on("error", () => {})
    return {
      mode: "headless",
      close: async () => {
        try {
          child.kill()
        } catch {}
        await sleep(300)
        try {
          rmSync(profile, { recursive: true, force: true })
        } catch {}
      },
    }
  }
  // 回落：默认浏览器（Windows: cmd /c start "" <url>）
  if (process.platform === "win32") {
    const child = spawn("cmd", ["/c", "start", "", `"${url}"`], { stdio: "ignore", windowsHide: true, detached: true })
    child.unref()
    return { mode: "default", close: async () => {} }
  }
  throw new Error("没有找到可用的浏览器（需要 Edge / Chrome 或默认浏览器）")
}

/**
 * 用网站会话 cookie 走设备证据流程拿新的 X-Loomy-Device-Token。
 * 实测：无头 Edge 打开 openUrl 后约 4 秒 result 变 delivered。
 */
export async function renewDeviceTokenViaWeb({ cookie, fetchImpl = fetch, openBrowser = openEvidencePage, timeoutMs = 45_000, intervalMs = 1500 } = {}) {
  if (!cookie) throw new Error("缺少网站会话（loomy_web_session）")
  const verifier = randomBytes(32).toString("base64url")
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url")
  const r = await postJson(
    `${workspaceBase()}/api/workspace/device-evidence/requests`,
    { clientId: CLIENT_ID, version: 1, codeChallengeMethod: "S256", codeChallenge, silent: true },
    cookieHeaders(cookie),
    fetchImpl,
  )
  if (!r.ok || r.json?.success !== true) throw new Error(`发起设备资料更新失败：${errText(r)}`)
  const data = r.json.data || {}
  const requestId = data.requestId
  let openUrl
  try {
    openUrl = new URL(data.openUrl)
  } catch {
    throw new Error("设备资料响应无效（openUrl 缺失）")
  }
  const ws = new URL(workspaceBase())
  const hash = new URLSearchParams(openUrl.hash.slice(1))
  if (
    openUrl.origin !== ws.origin ||
    openUrl.pathname !== `${ws.pathname.replace(/\/$/, "")}/auth/desktop/device-evidence` ||
    openUrl.searchParams.get("request_id") !== requestId ||
    !hash.get("launch_ticket")
  ) {
    throw new Error("设备资料打开地址无效")
  }
  const handle = await openBrowser(openUrl.href)
  try {
    const ev = await pollEvidenceResult({ requestId, verifier, cookie, fetchImpl, timeoutMs, intervalMs })
    if (ev.state !== "delivered" || typeof ev.deviceToken !== "string" || !ev.deviceToken) {
      throw new Error(`设备资料采集未完成（state=${ev.state}）`)
    }
    await completeEvidence({ requestId, verifier, completionToken: ev.completionToken, cookie, fetchImpl }).catch(() => {})
    const remainingMs = Number(ev.remainingMs) || 0
    return { deviceToken: ev.deviceToken, remainingMs, expiresAt: Date.now() + Math.max(0, remainingMs - 5000) }
  } finally {
    try {
      await handle?.close?.()
    } catch {}
  }
}
