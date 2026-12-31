// X-Loomy-Device-ID 的纯 JS 生成与持久化
//
// 客户端行为（2026-12-29 解包 app.asar 的 DeviceIdStore）：设备号就是
// `desktop-${randomUUID()}` 写入 ~/.loomy/device-id，与账号/令牌没有绑定关系。
// 因此插件自己生成并保存即可，不再要求本机安装 Loomy 客户端：
//   1. 环境变量 LOOMY_DEVICE_ID（调试/测试用）
//   2. 插件缓存文件 ~/.config/magpie/loomy-device-id（可用 LOOMY_DEVICE_ID_FILE 覆盖）
//   3. 旧客户端文件 ~/.loomy/device-id（存在则沿用，保持已有账号的设备号不变）
//   4. 都没有 → 生成 desktop-<uuid> 并写入插件缓存文件

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const DEVICE_ID_RE = /^desktop-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const configHome = () => process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
export const deviceIdPath = () => process.env.LOOMY_DEVICE_ID_FILE || join(configHome(), "magpie", "loomy-device-id")
const legacyPath = () => join(process.env.USERPROFILE || process.env.HOME || homedir(), ".loomy", "device-id")

export function validDeviceId(v) {
  return typeof v === "string" && DEVICE_ID_RE.test(v.trim())
}

function readValid(path) {
  try {
    const v = readFileSync(path, "utf8").trim()
    return validDeviceId(v) ? v : null
  } catch {
    return null
  }
}

function save(id) {
  try {
    mkdirSync(dirname(deviceIdPath()), { recursive: true })
    writeFileSync(deviceIdPath(), `${id}\n`, { encoding: "utf8", mode: 0o600 })
  } catch {
    /* 写不了也能用本次生成的 id，只是下次会重新生成 */
  }
}

let cached = null

/** 返回稳定的 X-Loomy-Device-ID（desktop-<uuid>），必要时自动生成并落盘 */
export function resolveDeviceId({ fresh = false } = {}) {
  if (cached && !fresh) return cached
  const envId = process.env.LOOMY_DEVICE_ID?.trim()
  if (envId && validDeviceId(envId)) return (cached = envId)
  const own = readValid(deviceIdPath())
  if (own) return (cached = own)
  const legacy = existsSync(legacyPath()) ? readValid(legacyPath()) : null
  const id = legacy || `desktop-${randomUUID()}`
  save(id)
  return (cached = id)
}

/** 测试用：清掉进程内缓存 */
export function resetDeviceIdCache() {
  cached = null
}
