// ⑤ auth.loader —— 模型请求（chat/completions、images/generations）
//
// 复用官方插件的请求体适配与错误映射；发包换成客户端形状（见 src/loomy/protocol.mjs）：
//   - 请求签名 mark 为纯 JS（mark-algo.mjs），设备号由插件自生成并持久化（device-id.mjs）
//   - 设备令牌（X-Loomy-Device-Token）缺失或续期失败时返回 503，提示重新网页登录

import { modelBase } from "../context.mjs"
import {
  errorResponse,
  deniedStatus,
  businessRefusal,
  retryableRefusal,
  bodyText,
} from "../loomy/gateway.mjs"
import { foldReasoning, prefersTagFormat, rewriteImagesToTags } from "../loomy/chat.mjs"
import { createSignedModelRequest, chatRequestHeaders, drawRequestHeaders, observeDateHeader } from "../loomy/protocol.mjs"
import { ClientUnavailableError } from "../loomy/errors.mjs"
import { resolveDeviceToken, clearDeviceTokenCache } from "../loomy/device-token.mjs"

function clientErrorResponse(e, a) {
  const missing = e instanceof ClientUnavailableError
  const status = missing ? 503 : 502
  const msg = missing ? String(e?.message || "Loomy 凭据缺失") : `Loomy 请求签名失败：${e?.message ?? e}`
  const r = errorResponse(status, msg)
  if (a) r.headers.set("x-magpie-sign-in", "kept")
  return r
}

export function loaderHook() {
  return async function loader(getAuth) {
    const a = await getAuth()
    if (a?.type !== "oauth") return {}

    const draw = async (body, signal) => {
      const now = (await getAuth()) ?? a
      const session = now?.access ?? a.access
      if (!session) return errorResponse(401, "Loomy 登录态缺失，请重新登录")
      let headers
      try {
        const deviceToken = await resolveDeviceToken(now)
        ;({ headers } = await createSignedModelRequest({
          session,
          method: "POST",
          pathname: "/api/v1/images/generations",
          body,
          kernel: false,
          purpose: "image_generate",
          extraHeaders: drawRequestHeaders(),
          deviceToken,
        }))
      } catch (e) {
        return clientErrorResponse(e, now)
      }
      let res
      try {
        res = await fetch(`${modelBase()}/images/generations`, { method: "POST", headers, body, signal })
      } catch (e) {
        return errorResponse(502, e?.message ?? String(e))
      }
      observeDateHeader(res)
      if (res.status === 401 || res.status === 403) {
        clearDeviceTokenCache(now?.metadata?.websiteCookie)
        return deniedStatus(res, now)
      }
      if (!res.ok) {
        const raw = await res.text().catch(() => "")
        return errorResponse(res.status, `Loomy 上游返回 ${res.status}: ${raw.slice(0, 4096) || "无错误说明"}`)
      }
      return businessRefusal(res, now)
    }

    return {
      baseURL: modelBase(),
      apiKey: "loomy",
      async fetch(input, init = {}) {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const pathname = new URL(url).pathname
        if (/\/images\/generations$/.test(pathname)) return draw(await bodyText(input, init), init.signal)
        if (!/\/chat\/completions$/.test(pathname)) return errorResponse(404, "only chat completions and image generations are served")

        let chat
        try {
          chat = JSON.parse(await bodyText(input, init))
        } catch {
          return errorResponse(400, "a request that isn't JSON")
        }
        const now = (await getAuth()) ?? a
        const session = now?.access ?? a.access
        if (!session) return errorResponse(401, "Loomy 登录态缺失，请重新登录")

        // 请求体按 Loomy 2.0 客户端形状适配（官方插件同款）
        try {
          foldReasoning(chat)
          if (chat.max_tokens !== undefined && chat.max_completion_tokens === undefined) {
            chat.max_completion_tokens = chat.max_tokens
            delete chat.max_tokens
          }
          if (chat.store === undefined) chat.store = false
          if (prefersTagFormat(chat.model)) rewriteImagesToTags(chat)
        } catch {}

        const body = JSON.stringify(chat)
        let headers
        try {
          const deviceToken = await resolveDeviceToken(now)
          ;({ headers } = await createSignedModelRequest({
            session,
            method: "POST",
            pathname: "/api/v1/chat/completions",
            body,
            kernel: true,
            extraHeaders: chatRequestHeaders(),
            deviceToken,
          }))
        } catch (e) {
          return clientErrorResponse(e, now)
        }

        let res
        try {
          res = await fetch(`${modelBase()}/chat/completions`, { method: "POST", headers, body, signal: init.signal })
        } catch (e) {
          return errorResponse(502, e?.message ?? String(e))
        }
        observeDateHeader(res)
        if (res.status === 401 || res.status === 403) {
            return deniedStatus(res, now)
        }
        if (!res.ok) {
            const raw = await res.text().catch(() => "")
          const refusal = retryableRefusal(res.status, raw)
          if (refusal) return refusal
          return errorResponse(res.status, `Loomy 上游返回 ${res.status}: ${raw.slice(0, 4096) || "无错误说明"}`)
        }
        const out = await businessRefusal(res, now)
        if (out !== res && (out.status === 401 || out.status === 502)) {
            clearDeviceTokenCache(now?.metadata?.websiteCookie)
        }
        return out
      },
    }
  }
}
