// 实测脚本：用插件自己的钩子走一遍「已登录账号 → 模型请求 → 积分查询」
// 用法：node scripts/smoke.mjs [--prompt "只回复 OK"] [--model deepseek-v4.1-flash-1214]
// 账号取本机 magpie 的 ~/.config/magpie/plugin-auth.json（loomy 网页登录账号）。

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { LoomyAuthPlugin } from "../index.mjs"

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const prompt = arg("prompt", "只回复两个字：好的")
const model = arg("model", "deepseek-v4.1-flash-1214")

const plugin = await LoomyAuthPlugin()
const hooks = plugin.auth

console.log("[1] 登录方法:", hooks.methods.map((m) => m.label).join(" | "))
const authFile = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "plugin-auth.json")
const store = JSON.parse(readFileSync(authFile, "utf8"))
const found = Object.entries(store).find(([k, v]) => k.startsWith("loomy") && v?.type === "oauth" && v?.metadata?.websiteCookie)
if (!found) {
  console.error("[2] 没找到网页登录的 loomy 账号（请先在 magpie 里完成网页登录）")
  process.exit(1)
}
const auth = { ...found[1], type: "oauth" }
console.log("[2] 账号:", found[0], "| accountId:", auth.accountId)

const loader = await hooks.loader(async () => auth)
if (!loader?.fetch) {
  console.error("[3] loader 为空")
  process.exit(1)
}
console.log("[3] baseURL:", loader.baseURL)

const res = await loader.fetch(`${loader.baseURL}/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model,
    messages: [{ role: "user", content: prompt }],
    stream: true,
    max_tokens: 64,
  }),
})
const text = await res.text()
console.log("[4] chat status:", res.status, res.headers.get("content-type"))
if (!res.ok) {
  console.error("   error body:", text.slice(0, 400))
  process.exit(1)
}
const models = new Set()
let content = ""
let usage = null
for (const line of text.split("\n")) {
  if (!line.startsWith("data:")) continue
  const d = line.slice(5).trim()
  if (!d || d === "[DONE]") continue
  try {
    const j = JSON.parse(d)
    if (j.model) models.add(j.model)
    const dl = j.choices?.[0]?.delta
    if (dl?.content) content += dl.content
    if (j.usage) usage = j.usage
  } catch {}
}
console.log("[4] models:", [...models].join(", "), "| content:", JSON.stringify(content.slice(0, 120)), "| usage:", JSON.stringify(usage))

if (hooks.usage) {
  const usageRes = await hooks.usage(async () => auth)
  console.log("[5] usage:", usageRes.error ? usageRes.error : `${usageRes.plan} windows=${usageRes.windows?.length}`)
  if (!usageRes.error) for (const w of usageRes.windows || []) console.log("    -", w.name, w.display || `${w.used}/${w.limit}`, w.aside ? "(aside)" : "")
}
console.log("SMOKE OK")
