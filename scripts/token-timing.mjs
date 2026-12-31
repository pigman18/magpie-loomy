// 设备令牌冷/热耗时探针（本地排查用）
//
//   node scripts/token-timing.mjs            # 冷启动测一次（必要时会跑浏览器设备证据续期）
//   node scripts/token-timing.mjs --warm     # 只读缓存，验证宿主重启后不再续期
//
// 令牌来自本机 magpie 账号（~/.config/magpie/plugin-auth.json 的 loomy 账号），
// 缓存文件为 ~/.config/magpie/loomy-device-token.json。输出只打印耗时和令牌长度，不打印令牌本身。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { resolveDeviceToken, cachePath, clearDeviceTokenCache } from "../src/loomy/device-token.mjs"

const warmOnly = process.argv.includes("--warm")
const authFile = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "plugin-auth.json")
const store = JSON.parse(readFileSync(authFile, "utf8"))
const entry = Object.entries(store).find(([k, v]) => k.startsWith("loomy") && v?.type === "oauth" && v?.metadata?.websiteCookie)
if (!entry) {
  console.error("没找到带 websiteCookie 的 loomy 账号")
  process.exit(1)
}

if (warmOnly) clearDeviceTokenCache()
const t0 = performance.now()
const token = await resolveDeviceToken(entry[1])
const ms = Math.round(performance.now() - t0)
console.log(JSON.stringify({ account: entry[0], ms, tokenLength: token.length, cacheFile: cachePath(), warmOnly }))
