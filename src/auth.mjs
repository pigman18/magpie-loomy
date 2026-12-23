// auth 对象装配（magpie 插件 API）

import { PROVIDER, ICON_DATA } from "./context.mjs"
import { methods } from "./hooks/methods.mjs"
import { loaderHook } from "./hooks/loader.mjs"
import { usageHook, checkinHook } from "./hooks/usage.mjs"

export function authHooks() {
  return {
    provider: PROVIDER,
    // 与 package.json 的 magpie.icon 保持一致
    icon: ICON_DATA,
    // 和 magpie-marvis 一样：同一时间只让 magpie 用 1 个账号，并发 2
    maxAccounts: 1,
    maxConcurrency: 2,
    methods: methods(),
    loader: loaderHook(),
    usage: usageHook(),
    checkin: checkinHook(),
  }
}
