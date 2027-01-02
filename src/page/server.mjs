// 「Loomy 签到」界面的本地服务（供应商编辑器 provider 面板 + 用量卡按钮共用）
//
// 页面链路（与 magpie-fingerprint-lab 相同的带路模式，本机 magpie 0.1.8253 实测可用）：
//   magpie 的沙盒 iframe 打开 page/panel.html（有 _magpie/bridge.js，但 CSP connect-src 'none' 不能联网）
//   → boot.js 从 magpie.options 读端口 → location.replace 到本服务 http://127.0.0.1:<port>/
//   → 本服务托管界面（ui/）并提供 /api/*。界面在沙盒里是 opaque origin，请求带 Origin: null。
//
// 签到人机验证（极验 GeeTest v4）：
//   daily-check-in 返回 FREE_REWARD_VERIFICATION_REQUIRED {verificationId, captchaId, expiresAt}
//   → 本服务用隔离浏览器窗口打开 /verify?t=<一次性 token>（同客户端独立验证窗口，不共享日常浏览器）
//   → 页面加载 https://static.geetest.com/v4/gt4.js，initGeetest4({captchaId, product:"bind", ...})
//   → 用户完成后页面把四个材料 POST 给 /api/verify → 本服务调 verifyReward + 带
//     X-Loomy-Reward-Verification 重试 daily-check-in → 成功后关窗。
//
// 安全边界：
//   · 只监听 127.0.0.1；Host 必须是实际绑定端口的 127.0.0.1 / localhost（挡 DNS 重新绑定）。
//   · /api/accounts /api/checkin /api/session /api/reopen 要带每次启动随机的 x-loomy-checkin-key；
//     口令只写进交给导航请求的首页 HTML。
//   · /api/verify 用一次性会话 token，且只接受本服务自身来源的请求。
//   · 账号凭据只从 ~/.config/magpie/plugin-auth.json 读，永不出现在响应或日志里。

import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"

import { AUTH_CODES, PROVIDER } from "../context.mjs"
import { toNum, codeOf } from "../loomy/gateway.mjs"
import {
  beijingDate,
  workspaceCall,
  dailyCheckInCall,
  verifyRewardCall,
  needsRewardVerification,
  parseRewardChallenge,
  materialsOf,
} from "../loomy/points.mjs"
import { findBrowser } from "../loomy/browser.mjs"

export const SERVICE = "magpie-loomy-checkin"
export const DEFAULT_PORT = 3488
export const KEY_HEADER = "x-loomy-checkin-key"

const here = fileURLToPath(new URL(".", import.meta.url))
const UI_ROOT = resolve(here, "ui")
const VERIFY_PAGE = resolve(here, "verify.html")
const MAX_BODY = 64 * 1024
const SESSION_KEEP_MS = 10 * 60_000

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
}

export function defaultConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg && /^[A-Za-z]:[\\/]|^\//.test(xdg)) return join(xdg, "magpie")
  return join(homedir(), ".config", "magpie")
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

const isLoomyKey = (key) => key === PROVIDER || String(key).startsWith(`${PROVIDER}#`)

/**
 * 从 plugin-auth.json 里列出 Loomy 账号（key 为 magpie 的账号键，如 `loomy`、`loomy#ijfqo7`）。
 * 不返回任何凭据字段（access / cookie / deviceToken）。
 */
export function listLoomyAccounts(authJson) {
  const out = []
  for (const [key, v] of Object.entries(authJson || {})) {
    if (!isLoomyKey(key) || v?.type !== "oauth") continue
    out.push({
      key,
      name: String(v.name || v.accountId || key),
      accountId: String(v.accountId || ""),
      expires: Number(v.expires) || 0,
      access: String(v.access || ""),
      uid: String(v.metadata?.userId || v.uid || ""),
    })
  }
  return out.sort((a, b) => (a.key === PROVIDER ? -1 : b.key === PROVIDER ? 1 : a.key.localeCompare(b.key)))
}

function lastCheckinRecord(checkinJson, accountKey) {
  const rec = checkinJson?.[`${PROVIDER}|${accountKey}`]
  if (!rec || typeof rec !== "object") return null
  return {
    day: rec.day || "",
    outcome: rec.outcome || "",
    msg: rec.msg || "",
    credit: toNum(rec.credit),
  }
}

// ── 验证窗口：隔离 Chromium（全新 temp profile，不碰日常浏览器）导航到本地验证页 ──

/**
 * 打开一个小窗口加载 url（--app 模式，无地址栏）。返回 {ok, browser, close, error?}。
 * 窗口退出（用户手动关闭 / 被关 / 启动失败）时会清理临时 profile 并回调 onExit(why)。
 * @param {string} url
 * @param {{ onExit?: (why: "exit" | "error") => void }} [o]
 */
export function openBrowserWindow(url, { onExit } = {}) {
  const browser = findBrowser()
  if (!browser) {
    return { ok: false, error: "没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）" }
  }
  const profile = mkdtempSync(join(tmpdir(), "loomy-verify-"))
  const cleanupProfile = () => {
    // Windows 上浏览器刚退出时文件可能仍被占用：隔一会儿重试几次
    let attempts = 0
    const tryRm = () => {
      try {
        rmSync(profile, { recursive: true, force: true })
        return
      } catch {}
      if (++attempts < 6) {
        const t = setTimeout(tryRm, 700)
        t.unref?.()
      }
    }
    const t = setTimeout(tryRm, 300)
    t.unref?.()
  }
  let child
  try {
    child = spawn(
      browser.path,
      [
        `--app=${url}`,
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--window-size=480,720",
        "--lang=zh-CN",
      ],
      { stdio: "ignore", windowsHide: false },
    )
  } catch (e) {
    cleanupProfile()
    return { ok: false, error: `启动验证窗口失败：${e?.message ?? e}` }
  }
  let closed = false
  let finished = false
  const finish = (why) => {
    if (finished) return
    finished = true
    cleanupProfile()
    if (typeof onExit === "function") {
      try {
        onExit(why)
      } catch {}
    }
  }
  // spawn 失败是通过异步 error 事件报的，不能只吞掉
  child.on("error", () => finish("error"))
  child.on("exit", () => finish("exit"))
  return {
    ok: true,
    browser: browser.name,
    close() {
      if (closed) return
      closed = true
      try {
        child.kill()
      } catch {}
    },
  }
}

// ── 服务本体 ───────────────────────────────────────────────────────────────

/**
 * 启动本地签到服务。
 * @param {object} o
 * @param {number} [o.port] 0 表示随机端口（测试用）
 * @param {string} [o.configDir]
 * @param {(level:string, message:string)=>void} [o.log]
 * @param {typeof fetch} [o.fetchImpl]
 * @param {(url:string)=>{ok:boolean,close?:Function,error?:string}} [o.openWindow]
 * @param {()=>number} [o.now]
 */
export function startService({ port = DEFAULT_PORT, configDir, log = () => {}, fetchImpl = (...a) => fetch(...a), openWindow = openBrowserWindow, now = Date.now } = {}) {
  const config = resolve(String(configDir || defaultConfigDir()))
  const authFile = join(config, "plugin-auth.json")
  const checkinFile = join(config, "plugin-checkin.json")
  const KEY = randomBytes(24).toString("base64url")
  const HOSTS = new Set()
  const ORIGINS = new Set()
  const sessions = new Map() // token -> 验证会话
  let actualPort = 0

  const own = (bound) => {
    actualPort = bound
    for (const host of [`127.0.0.1:${bound}`, `localhost:${bound}`]) {
      HOSTS.add(host)
      ORIGINS.add(`http://${host}`)
    }
  }

  const hostAllowed = (req) => HOSTS.has(String(req.headers.host || "").toLowerCase())
  const originAllowed = (req) => {
    const origin = req.headers.origin
    return origin === undefined || origin === "null" || ORIGINS.has(origin)
  }
  const corsHeaders = (req) => {
    const origin = req.headers.origin
    const headers = { vary: "Origin" }
    if (origin === "null") headers["access-control-allow-origin"] = "null"
    else if (origin && ORIGINS.has(origin)) headers["access-control-allow-origin"] = origin
    return headers
  }
  const keyOk = (req) => {
    const got = Buffer.from(String(req.headers[KEY_HEADER] || ""))
    const want = Buffer.from(KEY)
    return got.length === want.length && timingSafeEqual(got, want)
  }

  const send = (req, res, status, body, { type = "application/json; charset=utf-8", cors = true, headers = {} } = {}) => {
    if (res.headersSent || res.writableEnded) return
    const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(cors ? corsHeaders(req) : {}),
      ...headers,
    })
    res.end(req.method === "HEAD" ? undefined : data)
  }

  const readBody = (req) =>
    new Promise((resolveBody, reject) => {
      let size = 0
      let settled = false
      const chunks = []
      const ok = (v) => {
        if (settled) return
        settled = true
        resolveBody(v)
      }
      const bad = (e) => {
        if (settled) return
        settled = true
        reject(e)
      }
      req.on("data", (c) => {
        size += c.length
        if (size > MAX_BODY) {
          bad(Object.assign(new Error("请求体过大"), { status: 413 }))
          req.destroy()
        } else chunks.push(c)
      })
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8")
          ok(text ? JSON.parse(text) : {})
        } catch {
          bad(Object.assign(new Error("请求体不是合法 JSON"), { status: 400 }))
        }
      })
      req.on("error", bad)
      req.on("close", () => bad(Object.assign(new Error("请求中断"), { status: 400 })))
    })

  // ── 验证会话 ──

  const closeWindowLater = (s, delay) => {
    const w = s.window
    s.window = null
    if (!w?.close) return
    const t = setTimeout(() => {
      try {
        w.close()
      } catch {}
    }, delay)
    t.unref?.()
  }

  // 会话状态：pending（等待用户在验证窗口完成极验）→ verifying（正在提交材料/签到，防重入）
  //           → success / failed / cancelled（终态，保留 10 分钟供界面查询）
  const finishSession = (s, state, message, credit = null) => {
    // 只允许从活动态写入终态；已终态的会话不被覆盖
    if (s.state !== "pending" && s.state !== "verifying") return false
    s.state = state
    s.message = message
    s.credit = credit
    s.finishedAt = now()
    closeWindowLater(s, state === "success" ? 1500 : 600)
    return true
  }

  const cancelSession = (s, message = "已重新发起验证") => {
    if (s.state !== "pending") return
    finishSession(s, "cancelled", message)
  }

  const purgeSessions = () => {
    const t = now()
    for (const s of [...sessions.values()]) {
      if ((s.state === "pending" || s.state === "verifying") && t > s.expiresAt + 60_000) {
        finishSession(s, "failed", "安全验证已过期，请回到签到页重新点击签到")
      }
      if (s.state !== "pending" && s.state !== "verifying" && s.finishedAt && t - s.finishedAt > SESSION_KEEP_MS) sessions.delete(s.token)
    }
  }

  const spawnVerifyWindow = (s) => {
    const url = `http://127.0.0.1:${actualPort}/verify?t=${encodeURIComponent(s.token)}`
    s.verifyUrl = url
    let w
    const onExit = () => {
      // 用户手动关闭了验证窗口（或浏览器没起来）：告诉页面窗口已不在，可重新打开
      if (s.window !== w) return
      s.window = null
      s.windowOpened = false
    }
    try {
      w = openWindow(url, { onExit })
    } catch (e) {
      w = { ok: false, error: String(e?.message ?? e) }
    }
    if (w?.ok) {
      s.window = w
      s.windowOpened = true
      s.windowError = ""
    } else {
      s.windowOpened = false
      s.windowError = String(w?.error || "无法打开验证窗口")
    }
    return url
  }

  const startVerification = ({ account, access, businessDate, challenge }) => {
    purgeSessions()
    if (challenge.expiresAt && challenge.expiresAt <= now()) {
      return { status: "failed", message: "签到安全验证已过期，请稍后重新点击签到" }
    }
    for (const old of sessions.values()) if (old.key === account.key && old.state === "pending") cancelSession(old)
    const token = randomBytes(24).toString("base64url")
    const s = {
      token,
      key: account.key,
      access,
      businessDate,
      verificationId: challenge.verificationId,
      captchaId: challenge.captchaId,
      expiresAt: challenge.expiresAt || now() + 5 * 60_000,
      state: "pending",
      message: "",
      credit: null,
      createdAt: now(),
      finishedAt: 0,
      verifyUrl: "",
      windowOpened: false,
      windowError: "",
      window: null,
    }
    sessions.set(token, s)
    const verifyUrl = spawnVerifyWindow(s)
    return {
      status: "verification_required",
      token,
      verifyUrl,
      expiresAt: s.expiresAt,
      windowOpened: s.windowOpened,
      windowError: s.windowError || undefined,
      message: s.windowOpened
        ? "每日签到需要安全验证：已在独立窗口打开验证页，请完成验证，完成后会自动签到"
        : `每日签到需要安全验证，但验证窗口没能打开（${s.windowError}）。请手动打开验证页完成验证`,
    }
  }

  const completeVerification = async (token, rawMaterials) => {
    purgeSessions()
    const s = sessions.get(token)
    if (!s) return { ok: false, error: "验证会话不存在或已过期，请回到签到页重新点击签到" }
    if (s.state === "success") return { ok: true, state: "success", credit: s.credit ?? 0, message: s.message }
    if (s.state === "verifying") return { ok: false, state: "verifying", error: "安全验证正在提交中，请稍候" }
    if (s.state !== "pending") return { ok: false, state: s.state, error: s.message || "验证会话已结束，请重新点击签到" }
    if (now() > s.expiresAt) {
      finishSession(s, "failed", "安全验证已过期，请回到签到页重新点击签到")
      return { ok: false, state: "failed", error: s.message }
    }
    const materials = materialsOf({ ...(rawMaterials && typeof rawMaterials === "object" ? rawMaterials : {}), verificationId: s.verificationId })
    if (!materials) return { ok: false, error: "安全验证材料不完整，请重新完成验证" }

    // 同步进入 verifying：并发的第二个提交会立刻被上面挡住，避免重复调用 verify / 覆盖终态
    s.state = "verifying"
    const backToPending = () => {
      if (s.state === "verifying") s.state = "pending"
    }

    let vr
    try {
      vr = await verifyRewardCall(s.access, materials, { fetchImpl })
    } catch (e) {
      backToPending()
      return { ok: false, error: `提交安全验证失败：${e?.message ?? e}` }
    }
    if (AUTH_CODES.has(codeOf(vr.json))) {
      finishSession(s, "failed", "Loomy 登录态已失效，请重新登录")
      return { ok: false, state: "failed", error: s.message }
    }
    if (!vr.ok || vr.json?.success !== true) {
      const said = vr.json?.error || vr.json?.message || vr.text.slice(0, 160) || `HTTP ${vr.status}`
      // 验证结果失效（FREE_REWARD_VERIFICATION_INVALID 等）：会话作废，让用户重新发起
      finishSession(s, "failed", `安全验证未通过：${said}。请回到签到页重新点击签到`)
      return { ok: false, state: "failed", error: s.message }
    }

    let p
    try {
      p = await dailyCheckInCall(s.access, s.businessDate, { verificationId: s.verificationId, fetchImpl })
    } catch (e) {
      finishSession(s, "failed", `安全验证已通过，但签到请求失败：${e?.message ?? e}`)
      return { ok: false, state: "failed", error: s.message }
    }
    if (AUTH_CODES.has(codeOf(p.json))) {
      finishSession(s, "failed", "Loomy 登录态已失效，请重新登录")
      return { ok: false, state: "failed", error: s.message }
    }
    if (!p.ok || p.json?.success !== true) {
      const said = p.json?.error || p.json?.message || p.text.slice(0, 160) || `HTTP ${p.status}`
      const msg = needsRewardVerification(p.json)
        ? "安全验证已通过，但签到仍然要求重新验证，请回到签到页重新点击签到"
        : `安全验证已通过，但签到失败：${said}`
      finishSession(s, "failed", msg)
      return { ok: false, state: "failed", error: s.message }
    }
    const after = p.json.data?.dailyCheckIn || {}
    if (after.status !== "claimed") {
      finishSession(s, "failed", `签到接口返回了未预期的状态（${after.status ?? "未知"}），请刷新查看积分`)
      return { ok: false, state: "failed", error: s.message }
    }
    const credit = toNum(after.amount) ?? 0
    const message = `签到成功 +${credit} 积分（${after.businessDate || s.businessDate}）`
    finishSession(s, "success", message, credit)
    log("info", `checkin verified for ${s.key}: +${credit}`)
    return { ok: true, state: "success", credit, message }
  }

  // ── 签到（与 auth.checkin 钩子相同的接口；遇人机验证转验证窗口） ──

  const runCheckin = async (accountKey) => {
    const auth = readJson(authFile) || {}
    const account = listLoomyAccounts(auth).find((a) => a.key === accountKey)
    if (!account || !account.access) return { status: "failed", message: "没有找到这个 Loomy 账号（可能已退出登录）" }
    const access = account.access

    let sum
    try {
      sum = await workspaceCall("GET", "/api/workspace/auth/points-summary", access, undefined, { fetchImpl })
    } catch (e) {
      return { status: "failed", message: `读取签到状态失败：${e?.message ?? e}` }
    }
    if (AUTH_CODES.has(codeOf(sum.json))) return { status: "expired", message: "Loomy 登录态已失效，请重新登录" }
    if (!sum.ok || sum.json?.success !== true) {
      const said = sum.json?.error || sum.json?.message || sum.text.slice(0, 120) || `HTTP ${sum.status}`
      return { status: "failed", message: `读取签到状态失败：${said}` }
    }
    const data = sum.json.data || {}
    const ci = data.dailyCheckIn || {}
    const amount = toNum(ci.amount)
    if (ci.status === "claimed") {
      return { status: "done", message: `今日已签到（${ci.businessDate || "今日"}，每日赠送积分 ${amount ?? "?"} 已到账）` }
    }
    if (ci.status !== "available") {
      return { status: "failed", message: `当前签到状态不可用（${ci.status ?? "未知"}）` }
    }
    const businessDate = /^\d{4}-\d{2}-\d{2}$/.test(ci.businessDate || "") ? ci.businessDate : beijingDate(now())

    let p
    try {
      p = await dailyCheckInCall(access, businessDate, { fetchImpl })
    } catch (e) {
      return { status: "failed", message: `每日签到失败：${e?.message ?? e}` }
    }
    if (AUTH_CODES.has(codeOf(p.json))) return { status: "expired", message: "Loomy 登录态已失效，请重新登录" }
    if (!p.ok || p.json?.success !== true) {
      if (needsRewardVerification(p.json)) {
        const challenge = parseRewardChallenge(p.json)
        if (!challenge) {
          return { status: "failed", message: `每日签到需要安全验证，但响应缺少验证参数（${p.text.slice(0, 120)}）` }
        }
        return startVerification({ account, access, businessDate, challenge })
      }
      const said = p.json?.error || p.json?.message || p.text.slice(0, 160) || `HTTP ${p.status}`
      return { status: "failed", message: `每日签到失败：${said}` }
    }
    const after = p.json.data?.dailyCheckIn || {}
    if (after.status === "claimed") {
      const credit = toNum(after.amount) ?? amount ?? 0
      log("info", `checkin claimed for ${account.key}: +${credit}`)
      return { status: "claimed", credit, message: `每日签到成功 +${credit} 积分（${after.businessDate || businessDate}）` }
    }
    return { status: "failed", message: `签到接口返回了未预期的状态（${after.status ?? "未知"}），请刷新查看积分` }
  }

  /**
   * 用量卡按钮（auth.action）用：按插件拿到的 auth 记录找到对应账号（access 优先，其次 uid），
   * 走同一套签到 / 隔离验证窗口流程。
   */
  const checkinByAuth = async (auth) => {
    const list = listLoomyAccounts(readJson(authFile) || {})
    const access = typeof auth?.access === "string" ? auth.access : ""
    const uid = String(auth?.metadata?.userId ?? auth?.uid ?? "")
    let account = access ? list.find((a) => a.access === access) : null
    if (!account && uid) account = list.find((a) => a.uid && a.uid === uid)
    if (!account) return { status: "failed", message: "没有找到对应的 Loomy 账号（请到 magpie「供应商 → 讯飞 Loomy」的「Loomy 签到」面板重试）" }
    return runCheckin(account.key)
  }

  const accountsPayload = async () => {
    const auth = readJson(authFile) || {}
    const checkin = readJson(checkinFile) || {}
    const accounts = await Promise.all(
      listLoomyAccounts(auth).map(async (acc) => {
        const base = {
          key: acc.key,
          name: acc.name,
          accountId: acc.accountId,
          expiresAt: acc.expires ? new Date(acc.expires).toISOString() : "",
          signedIn: acc.expires > now() && Boolean(acc.access),
          points: null,
          error: null,
          last: lastCheckinRecord(checkin, acc.key),
        }
        if (!base.signedIn) return base
        try {
          const r = await workspaceCall("GET", "/api/workspace/auth/points-summary", acc.access, undefined, { fetchImpl })
          if (AUTH_CODES.has(codeOf(r.json))) {
            base.signedIn = false
            base.error = "登录态已失效，请重新登录"
            return base
          }
          if (!r.ok || r.json?.success !== true) {
            base.error = r.json?.error || r.json?.message || r.text.slice(0, 120) || `HTTP ${r.status}`
            return base
          }
          const d = r.json.data || {}
          const ci = d.dailyCheckIn || {}
          base.points = {
            permanent: toNum(d.permanent),
            daily: toNum(d.daily),
            dailyCheckIn: {
              status: ci.status ?? "",
              amount: toNum(ci.amount),
              businessDate: ci.businessDate || "",
              resetsAt: ci.resetsAt || "",
            },
          }
        } catch (e) {
          base.error = `积分查询失败：${e?.message ?? e}`
        }
        return base
      }),
    )
    return { accounts, now: new Date(now()).toISOString(), service: SERVICE }
  }

  // ── HTTP 路由 ──

  const serveUi = async (req, res, pathname) => {
    if (req.method !== "GET" && req.method !== "HEAD") return send(req, res, 405, { error: "method not allowed" }, { cors: false })
    const file = pathname === "/" ? "index.html" : pathname === "/app.js" ? "app.js" : pathname === "/style.css" ? "style.css" : null
    if (!file) return send(req, res, 404, { error: "not found" }, { cors: false })
    if (file === "index.html") {
      // 注入口令的 HTML 只交给导航请求，别的页面用 fetch 读不到它
      const mode = String(req.headers["sec-fetch-mode"] || "")
      if (mode && mode !== "navigate") return send(req, res, 403, { error: "this page is only served to navigation requests" }, { cors: false })
      const source = await readFile(join(UI_ROOT, "index.html"), "utf8")
      const meta = `<meta name="loomy-checkin-key" content="${KEY}" data-service="${SERVICE}">`
      const html = /<head[^>]*>/i.test(source) ? source.replace(/<head[^>]*>/i, (head) => `${head}\n${meta}`) : `${meta}\n${source}`
      const origin = `http://${String(req.headers.host).toLowerCase()}`
      const csp = [
        "default-src 'none'",
        `script-src 'self' ${origin}`,
        `style-src 'self' ${origin} 'unsafe-inline'`,
        `img-src 'self' ${origin} data:`,
        `font-src 'self' ${origin}`,
        `connect-src 'self' ${origin}`,
        "base-uri 'none'",
        "form-action 'none'",
      ].join("; ")
      return send(req, res, 200, html, { type: MIME[".html"], cors: false, headers: { "content-security-policy": csp, "referrer-policy": "no-referrer" } })
    }
    const data = await readFile(join(UI_ROOT, file)).catch(() => null)
    if (!data) return send(req, res, 404, { error: "not found" }, { cors: false })
    return send(req, res, 200, data, { type: MIME[file.slice(file.lastIndexOf("."))] || "application/octet-stream" })
  }

  // 极验 v4 会从 static.geetest.com 与备用 CDN static.geevisit.com 加载脚本/资源（实测 2027-01-02：
  // 只放行 geetest.com 时 gcaptcha4.js 的 geevisit.com 回退请求被 CSP 拦掉，验证页卡在“正在加载”）。
  const verifyCsp = [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' https://static.geetest.com https://static.geevisit.com https://gcaptcha4.geetest.com",
    "connect-src 'self' https://static.geetest.com https://static.geevisit.com https://gcaptcha4.geetest.com",
    "img-src 'self' data: blob: https://static.geetest.com https://static.geevisit.com https://gcaptcha4.geetest.com",
    "media-src blob: https://static.geetest.com https://static.geevisit.com https://gcaptcha4.geetest.com",
    "style-src 'self' 'unsafe-inline' https://static.geetest.com https://static.geevisit.com https://gcaptcha4.geetest.com",
    "font-src https://static.geetest.com https://static.geevisit.com https://gcaptcha4.geetest.com",
    "frame-src https://static.geetest.com https://static.geevisit.com https://gcaptcha4.geetest.com",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ")

  const serveVerify = async (req, res, url) => {
    if (req.method !== "GET" && req.method !== "HEAD") return send(req, res, 405, "method not allowed", { type: MIME[".html"], cors: false })
    purgeSessions()
    const token = url.searchParams.get("t") || ""
    const s = token ? sessions.get(token) : null
    const esc = (v) =>
      String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
    const html = (title, text) =>
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:16px/1.6 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;padding:28px;color:#1f2328;background:#fff}h1{font-size:18px;margin:0 0 10px}p{font-size:15px;color:#444;margin:6px 0}</style></head><body><h1>${esc(title)}</h1><p>${esc(text)}</p></body></html>`
    if (!s) return send(req, res, 404, html("安全验证已失效", "这次验证会话不存在或已结束。请回到 magpie「供应商 → 讯飞 Loomy」的「Loomy 签到」面板重新点击签到。"), { type: MIME[".html"], cors: false, headers: { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } })
    if (s.state === "success") {
      return send(req, res, 200, html("签到成功", `${s.message || "已签到"}。本窗口即将关闭。`), { type: MIME[".html"], cors: false, headers: { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } })
    }
    if (s.state !== "pending") {
      return send(req, res, 410, html("安全验证已结束", `${s.message || "验证未完成"}。请回到 magpie「供应商 → 讯飞 Loomy」的「Loomy 签到」面板重新点击签到。`), { type: MIME[".html"], cors: false, headers: { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } })
    }
    const tpl = await readFile(VERIFY_PAGE, "utf8")
    const cfg = JSON.stringify({ token: s.token, captchaId: s.captchaId }).replace(/</g, "\\u003c")
    const out = tpl.replace("__CONFIG__", () => cfg)
    return send(req, res, 200, out, { type: MIME[".html"], cors: false, headers: { "content-security-policy": verifyCsp, "referrer-policy": "no-referrer" } })
  }

  const handle = async (req, res) => {
    res.on("error", () => {})
    try {
      if (!hostAllowed(req)) return send(req, res, 403, { error: "invalid host" }, { cors: false })
      if (!originAllowed(req)) return send(req, res, 403, { error: "cross-origin requests are not allowed" }, { cors: false })
      const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`)
      const pathname = url.pathname

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...corsHeaders(req),
          "access-control-allow-methods": "GET,POST,OPTIONS",
          "access-control-allow-headers": `content-type, ${KEY_HEADER}`,
          "access-control-max-age": "600",
          "cache-control": "no-store",
        })
        return res.end()
      }
      if (pathname === "/api/ping") return send(req, res, 200, { ok: true, service: SERVICE, port: actualPort })
      if (pathname === "/favicon.ico") {
        res.writeHead(204, { "cache-control": "no-store" })
        return res.end()
      }
      if (pathname === "/verify") return await serveVerify(req, res, url)
      if (!pathname.startsWith("/api/")) return await serveUi(req, res, pathname)

      // /api/verify：由独立验证窗口里的页面发起（自身来源 + 一次性 token）
      if (pathname === "/api/verify") {
        if (req.method !== "POST") return send(req, res, 405, { error: "method not allowed" })
        const origin = String(req.headers.origin || "")
        if (!ORIGINS.has(origin)) return send(req, res, 403, { error: "forbidden origin" })
        let body
        try {
          body = await readBody(req)
        } catch (e) {
          return send(req, res, Number(e.status) || 400, { error: e.message })
        }
        const result = await completeVerification(String(body.token || ""), body.materials)
        return send(req, res, 200, result)
      }

      if (!keyOk(req)) return send(req, res, 401, { error: `unauthorized: send the ${KEY_HEADER} header` })

      if (pathname === "/api/accounts") {
        if (req.method !== "GET") return send(req, res, 405, { error: "method not allowed" })
        return send(req, res, 200, await accountsPayload())
      }
      if (pathname === "/api/checkin") {
        if (req.method !== "POST") return send(req, res, 405, { error: "method not allowed" })
        let body
        try {
          body = await readBody(req)
        } catch (e) {
          return send(req, res, Number(e.status) || 400, { error: e.message })
        }
        const key = String(body.key || "")
        if (!key) return send(req, res, 400, { error: "缺少账号 key" })
        return send(req, res, 200, await runCheckin(key))
      }
      if (pathname === "/api/session") {
        if (req.method !== "GET") return send(req, res, 405, { error: "method not allowed" })
        purgeSessions()
        const token = url.searchParams.get("token") || ""
        const s = sessions.get(token)
        if (!s) return send(req, res, 200, { state: "unknown", message: "验证会话不存在或已过期" })
        return send(req, res, 200, { state: s.state, message: s.message, credit: s.credit, verifyUrl: s.verifyUrl, windowOpened: s.windowOpened })
      }
      if (pathname === "/api/reopen") {
        if (req.method !== "POST") return send(req, res, 405, { error: "method not allowed" })
        let body
        try {
          body = await readBody(req)
        } catch (e) {
          return send(req, res, Number(e.status) || 400, { error: e.message })
        }
        const s = sessions.get(String(body.token || ""))
        if (!s || s.state !== "pending") return send(req, res, 200, { ok: false, error: "验证会话已结束，请重新点击签到" })
        if (s.window) {
          try {
            s.window.close()
          } catch {}
          s.window = null
        }
        const verifyUrl = spawnVerifyWindow(s)
        return send(req, res, 200, { ok: s.windowOpened, verifyUrl, windowOpened: s.windowOpened, windowError: s.windowError || undefined })
      }
      return send(req, res, 404, { error: "not found" })
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500
      if (status >= 500) log("error", `${req.method} ${String(req.url).split("?")[0]} failed: ${error?.message ?? error}`)
      return send(req, res, status, { error: String(error?.message ?? error) })
    }
  }

  const server = createServer(handle)
  const sweeper = setInterval(purgeSessions, 60_000)
  sweeper.unref?.()

  return new Promise((resolveStart, rejectStart) => {
    const onError = (error) => {
      clearInterval(sweeper)
      rejectStart(error)
    }
    server.once("error", onError)
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onError)
      own(server.address().port)
      const url = `http://127.0.0.1:${actualPort}/`
      log("info", `listening on ${url} (config: ${config})`)
      resolveStart({
        url,
        port: actualPort,
        /** 按账号 key 走一次签到 / 验证流程（auth.action 用） */
        checkin: (accountKey) => runCheckin(String(accountKey || "")),
        /** 按插件 auth 记录（getAuth 的返回值）定位账号并签到（auth.action 用） */
        checkinByAuth,
        /** 停止服务并关掉所有验证窗口 */
        close() {
          clearInterval(sweeper)
          for (const s of sessions.values()) {
            if (s.window) {
              try {
                s.window.close()
              } catch {}
              s.window = null
            }
          }
          sessions.clear()
          return new Promise((done) => server.close(() => done()))
        },
      })
    })
  })
}
