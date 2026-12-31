// auth.methods —— 登录方法
//
// 只保留网页登录（隔离浏览器，自动完成）：起一次性隔离浏览器打开官网登录页
// （微信扫码/手机验证码），CDP 捕获回调后换网站会话、设备令牌与 model session。
// 从本机 Loomy 客户端导入 / 手动粘贴 / 短信验证码登录已移除（纯 JS 化后不再读客户端内存）。

import { SESSION_TTL } from "../context.mjs"
import { resolveDeviceId } from "../loomy/device-id.mjs"
import { startWebLogin, completeWebLogin } from "../loomy/web.mjs"
import { findBrowser, openIsolatedLogin } from "../loomy/browser.mjs"
import { rememberDeviceToken, warmDeviceToken } from "../loomy/device-token.mjs"

// 待完成的网页登录请求：state -> pending（单进程内可能并行多个登录流程）
const pendingWebLogins = new Map()
function prunePendingWebLogins() {
  const now = Date.now()
  for (const [k, v] of pendingWebLogins) if (v.expiresAt < now - 60_000) pendingWebLogins.delete(k)
}

function webAccountFromResult(out) {
  const uid = out.userId || ""
  const nickname = String(out.nickname || "").trim()
  const accountId = nickname || `Loomy 网页 ···${String(uid || out.session).slice(-4)}`
  return {
    type: "success",
    refresh: "",
    access: out.session,
    expires: out.expiresAt || 0,
    signedInAt: out.expiresAt && out.expiresAt > SESSION_TTL ? out.expiresAt - SESSION_TTL : Date.now(),
    accountId,
    ...(nickname ? { name: nickname } : {}),
    ...(out.headpic ? { avatar: out.headpic } : {}),
    uid: uid || undefined,
    source: "web",
    metadata: {
      userId: uid,
      phone: out.phone || "",
      ...(nickname ? { nickname } : {}),
      ...(out.headpic ? { headpic: out.headpic } : {}),
      websiteCookie: out.cookie,
      ...(out.deviceToken ? { deviceToken: out.deviceToken, deviceTokenExpiresAt: out.deviceTokenExpiresAt } : {}),
      deviceId: resolveDeviceId(),
    },
  }
}

function webLoginMethod() {
  return {
    type: "oauth",
    label: "网页登录（隔离浏览器，自动完成）",
    async authorize() {
      try {
        prunePendingWebLogins()
        const pending = await startWebLogin()
        pendingWebLogins.set(pending.state, pending)
        return {
          url: pending.authorizeUrl,
          // 插件自己起一次性隔离浏览器（全新 temp profile），宿主不要再开默认浏览器
          opened: true,
          method: "auto",
          instructions:
            "已打开一次性隔离浏览器（无痕式全新 profile，不碰你日常浏览器的 Cookie）：用微信扫码或手机验证码登录，并勾选同意协议（含设备风险识别授权，用于生成设备令牌）。" +
            "登录完成后插件会自动继续，无需复制/粘贴。",
          async callback(_url, _input, signal) {
            const pendingForCallback = pending
            try {
              const browser = findBrowser()
              if (!browser) {
                return {
                  type: "failed",
                  error: "没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。请装一个再试。",
                }
              }
              const { url: callbackUrl } = await openIsolatedLogin({
                browser,
                url: pendingForCallback.authorizeUrl,
                timeoutMs: 5 * 60_000,
                signal,
              })
              pendingWebLogins.delete(pendingForCallback.state)
              const out = await completeWebLogin({ pending: pendingForCallback, pasted: callbackUrl })
              // 登录拿到的令牌立刻落盘；没拿到就后台预热，避免第一次对话等 5.8 秒设备证据
              if (out.deviceToken) rememberDeviceToken(out.cookie, out.deviceToken, out.deviceTokenExpiresAt)
              else warmDeviceToken({ metadata: { websiteCookie: out.cookie } })
              return webAccountFromResult(out)
            } catch (e) {
              pendingWebLogins.delete(pendingForCallback.state)
              return { type: "failed", error: String(e?.message ?? e) }
            }
          },
        }
      } catch (e) {
        return { type: "failed", error: String(e?.message ?? e) }
      }
    },
  }
}

export function methods() {
  return [webLoginMethod()]
}
