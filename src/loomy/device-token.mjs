// X-Loomy-Device-Token 解析（按账号来源分流）
//
// 客户端自身行为（2026-12-29 解包 Loomy 2.0.2 的 resources/app.asar 确认）：
//   - deviceToken 只在主进程内存（DeviceEvidenceService.cache.token），不落盘、不加密；
//     客户端重启后靠持久化的 loomy_web_session cookie 重新走 silent 设备证据。
//   - 客户端提前 3–6 分钟续期：lead = min(3min + random*3min, 剩余寿命/2)，到点用隐藏窗口
//     跑 silent 取证；另有 30 分钟空闲抑制（长时间无活动时跳过定时续期，等下次请求再续）。
//   - 唯一落盘的是 web session：~/.loomy/Partitions/loomy-auth/Network/Cookies（DPAPI 加密），
//     它不是设备令牌，不能直接当 X-Loomy-Device-Token 用。
//
// 因此插件侧自己做一层持久化：
// - 网页登录账号（metadata.websiteCookie）：用网站会话 + 浏览器设备证据拿/续期。
//   令牌**持久化到本地缓存文件**（默认 ~/.config/magpie/loomy-device-token.json），
//   插件宿主重启后直接复用，不再重新跑浏览器设备证据（实测冷续期约 7.4 秒、读缓存约 2 毫秒，
//   是宿主机重启后首字慢的主因）。
// - 提前续期：剩余寿命低于 REFRESH_LEAD_MS（默认 5 分钟，落在客户端的 3–6 分钟区间内）时，
//   用旧令牌先把本次请求发出去，同时在后台跑设备证据续期；只有已过期（剩余 < 30 秒）才同步等待。
// - 客户端导入 / 手动粘贴账号已移除（它们依赖客户端内存里的令牌）；只保留网页登录账号。

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { renewDeviceTokenViaWeb } from "./web.mjs"
import { ClientUnavailableError } from "./errors.mjs"

// 令牌约 28 分钟有效（上游 remainingMs ≈ 1.68e6）。缓存文件按 cookie 哈希分账号存。
// 路径在调用时计算，便于测试用 LOOMY_DEVICE_TOKEN_FILE 指到临时文件。
const CONFIG_HOME = () => process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
export const cachePath = () => process.env.LOOMY_DEVICE_TOKEN_FILE || join(CONFIG_HOME(), "magpie", "loomy-device-token.json")

/** 剩余寿命低于它就后台续期（不阻塞当前请求） */
export const REFRESH_LEAD_MS = 5 * 60_000
/** 剩余寿命低于它就必须同步续期（再用下去会被上游拒绝） */
const MIN_VALID_MS = 30_000

const cache = new Map() // cookieKey -> { deviceToken, expiresAt, savedAt }
const inflight = new Map()
let fileMtimeMs = 0

const keyOf = (cookie) => createHash("sha1").update(String(cookie)).digest("hex").slice(0, 16)

function readDisk() {
  const out = {}
  if (!existsSync(cachePath())) return out
  try {
    const j = JSON.parse(readFileSync(cachePath(), "utf8"))
    const tokens = j?.tokens && typeof j.tokens === "object" ? j.tokens : {}
    for (const [k, v] of Object.entries(tokens)) {
      if (typeof v?.deviceToken !== "string" || !v.deviceToken) continue
      const expiresAt = Number(v.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= 0) continue
      out[k] = { deviceToken: v.deviceToken, expiresAt, savedAt: Number(v.savedAt) || 0 }
    }
  } catch {
    /* 文件损坏就当没有，下一次续期会重写 */
  }
  return out
}

/** 只在缓存文件被别人改过（mtime 变化）时重新读，兼顾多 host 进程共享 */
function ensureLoaded() {
  let mtime = 0
  try {
    mtime = statSync(cachePath()).mtimeMs
  } catch {
    return
  }
  if (mtime === fileMtimeMs) return
  for (const [k, v] of Object.entries(readDisk())) {
    const old = cache.get(k)
    if (!old || v.savedAt >= (old.savedAt || 0)) cache.set(k, v)
  }
  fileMtimeMs = mtime
}

function saveCache() {
  try {
    mkdirSync(dirname(cachePath()), { recursive: true })
    // 写前合并磁盘上的新条目，避免两个 host 进程互相覆盖
    const merged = readDisk()
    for (const [k, v] of cache) {
      const old = merged[k]
      if (!old || (v.savedAt || 0) >= (old.savedAt || 0)) merged[k] = v
    }
    const tokens = {}
    const now = Date.now()
    for (const [k, v] of Object.entries(merged)) {
      // 顺带清理早就过期的条目（保留 1 天便于排查）
      if (v.expiresAt > now - 24 * 3600e3) tokens[k] = { deviceToken: v.deviceToken, expiresAt: v.expiresAt, savedAt: v.savedAt || now }
    }
    const tmp = `${cachePath()}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, tokens }, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, cachePath())
    try {
      fileMtimeMs = statSync(cachePath()).mtimeMs
    } catch {}
  } catch {
    /* 缓存写不了不影响本次请求，只是下次要重新续期 */
  }
}

/** 把一份已知的令牌记进缓存（登录流程拿到 deviceToken 时用） */
export function rememberDeviceToken(cookie, deviceToken, expiresAt) {
  if (!cookie || typeof deviceToken !== "string" || !deviceToken) return false
  const exp = Number(expiresAt) || 0
  if (!Number.isFinite(exp) || exp <= Date.now()) return false
  const key = keyOf(cookie)
  const old = cache.get(key)
  if (old && old.deviceToken === deviceToken && old.expiresAt === exp) return true
  cache.set(key, { deviceToken, expiresAt: exp, savedAt: Date.now() })
  saveCache()
  return true
}

export function clearDeviceTokenCache(cookie) {
  if (!cookie) {
    // 只清本进程内存；缓存文件保留（另一个 host 进程可能还在用），下次读取会重新加载
    cache.clear()
    fileMtimeMs = 0
    return
  }
  const key = keyOf(cookie)
  cache.delete(key)
  ensureLoaded()
  const disk = readDisk()
  if (!disk[key]) return
  delete disk[key]
  try {
    writeFileSync(cachePath(), JSON.stringify({ version: 1, tokens: disk }, null, 2), { encoding: "utf8", mode: 0o600 })
    fileMtimeMs = 0
  } catch {}
}

function entryOf(key, md) {
  ensureLoaded()
  const hit = cache.get(key)
  const now = Date.now()
  if (hit?.deviceToken && Number(hit.expiresAt) > now) return hit
  // 兼容登录时写进 auth metadata 的令牌（老账号）
  if (md?.deviceToken && Number(md.deviceTokenExpiresAt) > now) {
    const e = { deviceToken: md.deviceToken, expiresAt: Number(md.deviceTokenExpiresAt), savedAt: now }
    cache.set(key, e)
    saveCache()
    return e
  }
  return null
}

/** 续期失败后的退避：避免 usage 钩子每次被调用都重开无头浏览器 */
const backoff = new Map() // cookieKey -> { retryAt, failures }
const BACKOFF_STEPS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000]

function retryBlocked(key) {
  const b = backoff.get(key)
  return !!b && b.retryAt > Date.now()
}
function noteFailure(key) {
  const prev = backoff.get(key)
  const failures = (prev?.failures || 0) + 1
  const step = BACKOFF_STEPS[Math.min(failures - 1, BACKOFF_STEPS.length - 1)]
  // 抖动，避免多账号同时重试
  backoff.set(key, { failures, retryAt: Date.now() + step + Math.floor(Math.random() * 3000) })
}
function noteSuccess(key) {
  backoff.delete(key)
}

/** 续期（并发合并：同一 cookie 同时只跑一次设备证据） */
function renew(key, cookie, renewImpl) {
  let p = inflight.get(key)
  if (p) return p
  p = (async () => {
    try {
      const t = await renewImpl({ cookie })
      const expiresAt = Number(t.expiresAt) || Date.now() + Math.max(0, Number(t.remainingMs) || 0) - 5000
      // 上游正常返回的 remainingMs 在 (0, 1680s]；这里拒绝空令牌/已过期值，避免把坏令牌写进缓存
      if (typeof t.deviceToken !== "string" || !t.deviceToken || !(expiresAt > Date.now())) {
        throw new Error("上游返回的设备令牌无效（空值或已过期）")
      }
      const e = { deviceToken: t.deviceToken, expiresAt, savedAt: Date.now() }
      cache.set(key, e)
      saveCache()
      noteSuccess(key)
      return e
    } catch (e) {
      noteFailure(key)
      throw e
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, p)
  return p
}

/**
 * 预热：令牌不存在或剩余不足 REFRESH_LEAD_MS 时后台续期。
 * 登录成功后调用可以让第一次真实请求直接命中缓存，不必等设备证据（实测约 7 秒）。
 * 永不抛错（返回 false 表示这次没预热成功）。
 */
export function warmDeviceToken(auth, { renewImpl = renewDeviceTokenViaWeb } = {}) {
  const md = auth?.metadata || {}
  const cookie = md.websiteCookie
  if (!cookie) return Promise.resolve(false)
  const key = keyOf(cookie)
  const hit = entryOf(key, md)
  if (hit && hit.expiresAt > Date.now() + REFRESH_LEAD_MS) return Promise.resolve(true)
  if (retryBlocked(key)) return Promise.resolve(false)
  return renew(key, cookie, renewImpl)
    .then(() => true)
    .catch(() => false)
}

/**
 * @param {any} auth magpie 账号对象（含 metadata）
 * @returns {Promise<string>} deviceToken
 */
export async function resolveDeviceToken(auth, { renewImpl = renewDeviceTokenViaWeb } = {}) {
  const md = auth?.metadata || {}
  const cookie = md.websiteCookie
  if (cookie) {
    const key = keyOf(cookie)
    const now = Date.now()
    const hit = entryOf(key, md)
    if (hit && hit.expiresAt > now + MIN_VALID_MS) {
      // 快到期：先把旧令牌给本次请求，后台换新的（stale-while-revalidate）
      if (hit.expiresAt < now + REFRESH_LEAD_MS && !retryBlocked(key)) renew(key, cookie, renewImpl).catch(() => {})
      return hit.deviceToken
    }
    try {
      return (await renew(key, cookie, renewImpl)).deviceToken
    } catch (e) {
      throw new ClientUnavailableError(
        `更新 Loomy 设备令牌失败（浏览器设备证据）：${e?.message ?? e}。请重新网页登录后再试。`,
      )
    }
  }
  throw new ClientUnavailableError("该账号没有网站会话（websiteCookie），无法获取设备令牌；请用网页登录重新登录。")
}
