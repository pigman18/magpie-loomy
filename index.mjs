// magpie-loomy —— 讯飞 Loomy 的 magpie / OpenCode 供应商插件
//
// 纯 JS 插件（不依赖 Loomy 客户端文件）：
//   ① 业务逻辑复用官方插件 @magpie-community/opencode-loomy-auth（MIT）：
//      网页登录（隔离浏览器）、模型目录、积分钱包、每日签到、请求体适配、错误映射
//   ② 请求签名用纯 JS 复现的 mark 算法（src/loomy/mark-algo.mjs，2026-12-29 反汇编 native 还原）
//   ③ device-id 插件自生成并持久化（device-id.mjs），设备令牌持久化 + 浏览器设备证据续期
//   ④ client.mjs / memory.mjs / mark-helper.cjs 仅保留作 native 基线对拍，运行时不再使用
//
// 入口导出 LoomyAuthPlugin（供应商钩子）、LoomyCheckinPageService（「Loomy 签到」面板的本地服务宿主）与 _internal。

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
import { startService as startPageService, DEFAULT_PORT as PAGE_SERVICE_PORT } from "./src/page/server.mjs"
import { setRunningPageService } from "./src/page/host-state.mjs"

export async function LoomyAuthPlugin(input, options) {
  return {
    config: configHook(),
    // input.magpie.cardActions 为 true 时用量卡才有「去验证签到」按钮（见 auth.mjs）
    auth: authHooks(input),
    provider: {
      id: PROVIDER,
      models: modelsHook(),
    },
  }
}

// 「Loomy 签到」界面（供应商编辑器的 provider 面板）的本地服务宿主（不再声明 magpie.page，左侧栏没有页签）。
//
// ⚠ magpie 对入口导出的每个函数都调用一次 `fn(input, options)`（见 internal/plugin/host.js servers()），
// 所以这里用命名导出与 LoomyAuthPlugin 并列；不能改成 `export default { server }` —— 那样宿主只认
// default.server，供应商钩子会整个消失。OpenCode 没有 input.magpie，这里直接跳过不启服务。
// 页面服务起不来（端口被占等）只记日志，绝不能让供应商插件加载失败。
//
// 宿主重启/交接时，旧进程可能还短暂占着页面服务端口（实测 2027-01-02 23:37 出现 EADDRINUSE，
// 新宿主从此整个生命周期都不再有签到服务）：遇到 EADDRINUSE 不在加载流程里干等（宿主单插件
// 加载上限 20 秒），转后台每 2 秒重试，最多 60 次；其它错误直接放弃并记日志。
let pageService = null
let pageRetryTimer = null
const isPortBusy = (error) => error?.code === "EADDRINUSE" || /EADDRINUSE/.test(String(error?.message ?? error))

export async function LoomyCheckinPageService(input, options) {
  if (!input?.magpie) return {}
  const log = (level, message) => {
    try {
      input?.client?.app?.log?.({ body: { service: "loomy-checkin", level, message } })
    } catch {}
  }
  const value = Number(options?.port)
  const port = Number.isInteger(value) && value > 0 && value < 65536 ? value : PAGE_SERVICE_PORT
  const attempt = () => startPageService({ port, configDir: input?.directory, log })
  if (!pageService) {
    pageService = attempt().catch((error) => {
      pageService = null
      setRunningPageService(null)
      if (!isPortBusy(error) || pageRetryTimer) throw error
      log("warn", `port ${port} is busy (old host still closing?), retrying in the background`)
      let tries = 0
      pageRetryTimer = setInterval(async () => {
        tries++
        try {
          const svc = await attempt()
          clearInterval(pageRetryTimer)
          pageRetryTimer = null
          pageService = Promise.resolve(svc)
          // 给 auth.action（用量卡按钮）用：同一套签到 / 隔离验证窗口
          setRunningPageService(svc)
          log("info", `bound port ${port} after retry #${tries}`)
        } catch (e) {
          if (!isPortBusy(e) || tries >= 60) {
            clearInterval(pageRetryTimer)
            pageRetryTimer = null
            log("error", `could not bind port ${port}: ${e?.message ?? e}`)
          }
        }
      }, 2000)
      pageRetryTimer.unref?.()
      return null
    })
  }
  try {
    const running = await pageService
    if (running) setRunningPageService(running)
  } catch (error) {
    log("error", String(error?.message ?? error))
  }
  return {}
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
