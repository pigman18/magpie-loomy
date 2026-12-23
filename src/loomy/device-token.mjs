// X-Loomy-Device-Token 解析（按账号来源分流）
//
// - 网页登录账号（metadata.websiteCookie）：用网站会话 + 浏览器设备证据拿/续期（缓存到过期前 30 秒）；
//   续期失败时如果本机 Loomy 客户端在运行，回落读它的内存令牌。
// - 客户端导入 / 短信 / 手动粘贴账号：沿用本机 Loomy 客户端进程内存里的令牌（要求客户端运行）。

import { createHash } from "node:crypto"
import { renewDeviceTokenViaWeb } from "./web.mjs"
import { getClientCredentials, ClientUnavailableError } from "./memory.mjs"

const cache = new Map() // cookieKey -> { deviceToken, expiresAt }
const inflight = new Map()

const keyOf = (cookie) => createHash("sha1").update(String(cookie)).digest("hex").slice(0, 16)

export function clearDeviceTokenCache(cookie) {
  if (cookie) cache.delete(keyOf(cookie))
  else cache.clear()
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
    const hit = cache.get(key)
    if (hit && hit.expiresAt > now + 30_000) return hit.deviceToken
    if (md.deviceToken && Number(md.deviceTokenExpiresAt) > now + 30_000) {
      cache.set(key, { deviceToken: md.deviceToken, expiresAt: Number(md.deviceTokenExpiresAt) })
      return md.deviceToken
    }
    let p = inflight.get(key)
    if (!p) {
      p = (async () => {
        try {
          const t = await renewImpl({ cookie })
          const e = { deviceToken: t.deviceToken, expiresAt: t.expiresAt || now + Math.max(0, (t.remainingMs || 0) - 5000) }
          cache.set(key, e)
          return e.deviceToken
        } catch (e) {
          try {
            const creds = getClientCredentials({ force: true })
            if (creds.deviceToken) return creds.deviceToken
          } catch {}
          throw new ClientUnavailableError(
            `更新 Loomy 设备令牌失败（浏览器设备证据）：${e?.message ?? e}。请重新网页登录，或打开本机 Loomy 客户端后再试。`,
          )
        } finally {
          inflight.delete(key)
        }
      })()
      inflight.set(key, p)
    }
    return p
  }
  const creds = getClientCredentials()
  if (!creds.deviceToken) throw new ClientUnavailableError("Loomy 客户端内存里没有设备令牌（X-Loomy-Device-Token）")
  return creds.deviceToken
}
