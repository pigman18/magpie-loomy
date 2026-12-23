// ① config —— 声明 provider + 静态模型表
//
// 规则同官方插件：config.models 必须有内容（未登录也能看到模型）；
// 用户已改过的 provider 配置字段优先，只补缺。

import { PROVIDER, PROVIDER_NAME, SDK, modelBase, STATIC_MODELS } from "../context.mjs"

export function configHook() {
  return async function config(config) {
    config.provider ??= {}
    const was = config.provider[PROVIDER] ?? {}
    config.provider[PROVIDER] = {
      name: PROVIDER_NAME,
      npm: SDK,
      api: modelBase(),
      ...was,
      models: { ...STATIC_MODELS, ...(was.models ?? {}) },
    }
  }
}
