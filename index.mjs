// magpie-loomy —— 讯飞 Loomy 的 magpie / OpenCode 供应商插件
//
// 纯 JS 插件（不依赖 Loomy 客户端文件）：
//   ① 业务逻辑复用官方插件 @magpie-community/opencode-loomy-auth（MIT）：
//      网页登录（隔离浏览器）、模型目录、积分钱包、每日签到、请求体适配、错误映射
//   ② 请求签名用纯 JS 复现的 mark 算法（src/loomy/mark-algo.mjs，2026-12-29 反汇编 native 还原）
//   ③ device-id 插件自生成并持久化（device-id.mjs），设备令牌持久化 + 浏览器设备证据续期
//   ④ client.mjs / memory.mjs / mark-helper.cjs 仅保留作 native 基线对拍，运行时不再使用
//
// 入口只导出一个函数 + _internal（与 magpie-marvis 约定一致）。

import { configHook } from "./src/hooks/config.mjs"
import { modelsHook } from "./src/hooks/models.mjs"
import { authHooks } from "./src/auth.mjs"
import { PROVIDER, PROVIDER_NAME, SDK, modelBase, STATIC_MODELS, KERNEL } from "./src/context.mjs"
import {
  bodyDigestString,
  sessionHashOf,
  apiPathOf,
  markInputs,
  assembleTraceparent,
  initialTraceparent,
  sha256hex,
  randomHex,
} from "./src/loomy/mark.mjs"
import { resolveLoomyInstall, readDeviceId, loomyPids, MISSING_CLIENT_TEXT, clearInstallCache } from "./src/loomy/client.mjs"
import { parseScanOutput, clearMemoryCache } from "./src/loomy/memory.mjs"
import { ClientUnavailableError } from "./src/loomy/errors.mjs"
import { buildSignedHeaders } from "./src/loomy/protocol.mjs"

export async function LoomyAuthPlugin(input, options) {
  return {
    config: configHook(),
    auth: authHooks(),
    provider: {
      id: PROVIDER,
      models: modelsHook(),
    },
  }
}

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  modelBase,
  STATIC_MODELS,
  KERNEL,
  bodyDigestString,
  sessionHashOf,
  apiPathOf,
  markInputs,
  assembleTraceparent,
  initialTraceparent,
  sha256hex,
  randomHex,
  resolveLoomyInstall,
  readDeviceId,
  loomyPids,
  MISSING_CLIENT_TEXT,
  parseScanOutput,
  ClientUnavailableError,
  clearMemoryCache,
  clearInstallCache,
  buildSignedHeaders,
}
