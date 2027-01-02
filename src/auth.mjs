// auth 对象装配（magpie 插件 API）

import { PROVIDER, ICON_DATA } from "./context.mjs"
import { methods } from "./hooks/methods.mjs"
import { loaderHook } from "./hooks/loader.mjs"
import { usageHook, checkinHook, actionHook } from "./hooks/usage.mjs"

export function authHooks(input) {
  // magpie 0.1.8257+ 在 input.magpie.cardActions 声明支持用量卡按钮（auth.usage 的 actions + auth.action）
  const cardActions = input?.magpie?.cardActions === true
  return {
    provider: PROVIDER,
    // 与 package.json 的 magpie.icon 保持一致
    icon: ICON_DATA,
    // 和 magpie-marvis 一样：同一时间只让 magpie 用 1 个账号，并发 2
    maxAccounts: 1,
    maxConcurrency: 2,
    methods: methods(),
    loader: loaderHook(),
    usage: usageHook({ cardActions }),
    checkin: checkinHook(),
    action: actionHook(),
  }
}
