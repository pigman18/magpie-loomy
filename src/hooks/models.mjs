// ⑥ provider.models —— 实时模型目录（/api/v1/models，token + Bearer，官方插件同款）

import { OK } from "../context.mjs"
import { tokenRequest, codeOf, fellBack } from "../loomy/gateway.mjs"
import { catalogModel, listedModel } from "../loomy/chat.mjs"

export function modelsHook() {
  return async function models(p, { auth } = {}) {
    if (auth?.type !== "oauth" || !auth.access) return p.models
    try {
      const payload = await tokenRequest("GET", "/api/v1/models", auth.access)
      if (codeOf(payload) && codeOf(payload) !== OK) return fellBack(p.models)
      const entries = Array.isArray(payload?.data) ? payload.data : []
      for (const entry of entries) {
        const m = catalogModel(entry)
        if (!m) continue
        p.models[m.id] = listedModel(p.models[m.id], m, entry)
      }
      return p.models
    } catch {
      return fellBack(p.models)
    }
  }
}
