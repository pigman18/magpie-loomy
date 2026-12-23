// 常量与静态模型表（magpie-loomy）
//
// provider id 沿用官方插件：loomy

import { ICON } from "./icon.mjs"

// ⚠ 关键：Loomy 域名必须直连，不能走 magpie 宿主进程继承的 HTTP(S)_PROXY（如 v2ray 127.0.0.1:10809）。
// 实测（2026-12-23）：同一个请求、同样的签名与 body，经代理出口（43.133.0.199）发到 loomyad 时，
// 上游会把 deepseek-v4.1-flash-1214 静默降级成纯文本模型（图片被忽略、prompt_tokens 62 而不是 241）；
// 直连（本地出口）则正常识别图片（content "42"、prompt_tokens 241）。
// 因此插件加载时把自己的域名追加进 NO_PROXY/no_proxy。
const DIRECT_HOSTS = [
  "loomyad.xunfei.cn",
  "loomy.xunfei.cn",
  "account.xfinfr.com",
  ".xunfei.cn",
  ".xfinfr.com",
  ".xf-yun.cn",
  ".xf-yun.com",
  ".iflytek.com",
]
for (const key of ["NO_PROXY", "no_proxy"]) {
  const parts = String(process.env[key] || "").split(",").map((x) => x.trim()).filter(Boolean)
  for (const h of DIRECT_HOSTS) if (!parts.includes(h)) parts.push(h)
  process.env[key] = parts.join(",")
}

export const PROVIDER = "loomy"
export const PROVIDER_NAME = "讯飞 Loomy"
export const SDK = "@ai-sdk/openai-compatible"
export const KERNEL = "pi/1.4.0"
export const CLIENT_FALLBACK_VERSION = "2.0.2"
export const REFRESH_LEAD_MS = 0

// 线上地址（可用环境变量覆盖，与官方插件/测试同名）
export const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
export const integrationBase = () => env("LOOMY_POINTS_BASE_URL", "https://loomyad.xunfei.cn")
export const modelBase = () => `${integrationBase()}/api/v1`
export const workspaceBase = () => env("LOOMY_WORKSPACE_BASE_URL", "https://loomy.xunfei.cn")
// 账号域（登录短信，HMAC 签名）：官方插件同款
export const xfyunBase = () => env("LOOMY_XFYUN_BASE_URL", "https://account.xfinfr.com")
export const accessKeyId = () => env("LOOMY_XFYUN_ACCESS_KEY_ID", "2thryby66wxi53sk")
export const accessKeySecret = () => env("LOOMY_XFYUN_ACCESS_KEY_SECRET", "zsak6eadrbawz683wf5r3m2snrwj868r")
export const appId = () => env("LOOMY_XFYUN_APP_ID", "GM3LOOMY")

export const ICON_DATA = ICON

// 业务码（官方插件同款）
export const OK = "000000"
export const AUTH_CODES = new Set(["020002", "100002"])
export const REQUEST_TIMEOUT = 20_000
// 客户端登录态有效期（14 天）
export const SESSION_TTL = 14 * 86400e3

// 静态模型表：来自 2026-12-23 实测 Loomy 2.0.2 客户端（/api/v1/desktop/models）的目录。
// 未登录时给模型选择器用；登录后 provider.models 会从 /api/v1/models 拉实时目录覆盖/补齐。
const IMAGE_TEXT = ["text", "image"]
export const STATIC_MODELS = {
  "deepseek-v4.1-flash-1214": {
    name: "DeepSeek V4.1 Flash 1214",
    limit: { context: 1_000_000, output: 393_216 },
    reasoning: true,
    tool_call: true,
    modalities: { input: IMAGE_TEXT, output: ["text"] },
  },
  "spark-x2.6": {
    name: "Spark X2.6",
    limit: { context: 1_048_576, output: 131_072 },
    tool_call: true,
  },
  "Hy4-Flash": {
    name: "Hy4 Flash",
    limit: { context: 1_000_000, output: 64_000 },
    reasoning: true,
    tool_call: true,
    modalities: { input: IMAGE_TEXT, output: ["text"] },
  },
  "GLM-5.3-Flash": {
    name: "GLM 5.3 Flash",
    limit: { context: 1_048_576, output: 131_072 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
  },
  "qwen3.8-flash": {
    name: "Qwen 3.8 Flash",
    limit: { context: 1_000_000, output: 131_072 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text", "image", "video"], output: ["text"] },
  },
  auto: {
    name: "自动",
    limit: { context: 1_048_576, output: 393_216 },
    tool_call: true,
    modalities: { input: IMAGE_TEXT, output: ["text"] },
  },
  "doubao-seedream-5.5": { name: "doubao-seedream-5.5", modalities: { input: IMAGE_TEXT, output: ["image"] } },
  "doubao-seedream-5-lite": {
    name: "Doubao seedream 5 lite",
    limit: { context: 128_000, output: 131_072 },
    modalities: { input: IMAGE_TEXT, output: ["image"] },
  },
  "Hy-Image-3.5-preview": {
    name: "Hy image 3.5 preview",
    limit: { context: 100_000 },
    modalities: { input: IMAGE_TEXT, output: ["image"] },
  },
  "seedance-2-0-fast": { name: "Seedance 2.0 Fast", modalities: { input: ["text", "image", "video", "audio"], output: ["video"] } },
  "seedance-2-0": { name: "Seedance 2.0", modalities: { input: ["text", "image", "video", "audio"], output: ["video"] } },
  "seedance-2-5": { name: "Seedance 2.5", modalities: { input: ["text", "image", "video", "audio"], output: ["video"] } },
}
