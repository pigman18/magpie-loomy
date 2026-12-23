// magpie-loomy —— 讯飞 Loomy 的 magpie / OpenCode 供应商插件
//
// 要求本机安装并运行 Loomy 桌面客户端（2.0.x）：
//   ① 发包复用官方插件 @magpie-community/opencode-loomy-auth（MIT）的业务逻辑：
//      短信/手动粘贴登录、模型目录、积分钱包、每日签到、请求体适配、错误映射
//   ② 发包换成 Loomy 2.0 客户端形状：本地读取 model session（进程内存）与
//      X-Loomy-Device-Token，并用客户端自带的 loomy-native.node 给 traceparent 签名
//      （loomy-native.node 的 hasMark/mark 在 Bun/普通 Node 下为 false，只有用
//       Loomy 的 Electron 运行时 ELECTRON_RUN_AS_NODE=1 起一个短命助手进程才可用）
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
import { parseScanOutput, ClientUnavailableError, clearMemoryCache } from "./src/loomy/memory.mjs"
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
