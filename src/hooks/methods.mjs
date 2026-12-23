// auth.methods —— 登录方法
//
// 1) 网页登录（默认浏览器）：点一下 → 默认浏览器打开官网登录页（微信扫码/手机验证码）→
//    插件轮询 /api/auth/desktop/preview 自动拿到回调，换网站会话、设备令牌与 model session；
//    用户无需复制/粘贴任何令牌。
// 2) 从本机 Loomy 客户端导入：读运行中客户端进程内存里的 model session（需客户端运行）。
// 3) 手动粘贴 session（14 天有效，无续期；模型请求仍需本机客户端运行以提供设备令牌）。
//
// 短信验证码登录入口已移除。

import { SESSION_TTL } from "../context.mjs"
import { pastedName } from "../loomy/gateway.mjs"
import { importFromDesktop } from "../loomy/memory.mjs"
import { resolveLoomyInstall, loomyRunning, readDeviceId } from "../loomy/client.mjs"
import { startWebLogin, completeWebLogin } from "../loomy/web.mjs"
import { findBrowser, openIsolatedLogin } from "../loomy/browser.mjs"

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
      deviceId: readDeviceId() || "",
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

function clientImportMethod() {
  return {
    type: "oauth",
    label: "从本机 Loomy 客户端导入（需已安装并登录）",
    async authorize() {
      // authorize() 必须立刻返回；真正干活在 callback()
      let ok = false
      try {
        ok = !!resolveLoomyInstall({ fresh: true }) && loomyRunning()
      } catch {}
      return {
        url: "",
        // 不让 magpie 去打开空 url
        opened: true,
        method: "auto",
        instructions: ok
          ? "已检测到本机 Loomy 客户端，正在读取本地登录态…"
          : "本机没找到运行中的 Loomy 客户端。请先安装并打开 Loomy 客户端并登录，再点完成（或改用网页登录）。",
        async callback() {
          try {
            const acct = importFromDesktop()
            const deviceId = readDeviceId()
            if (!acct?.session) return { type: "failed", error: "没读到 Loomy 客户端登录态，请先在客户端里登录一次。" }
            return {
              type: "success",
              refresh: "",
              access: acct.session,
              expires: acct.expiresAt || 0,
              signedInAt: acct.expiresAt && acct.expiresAt > SESSION_TTL ? acct.expiresAt - SESSION_TTL : Date.now(),
              accountId: `Loomy 客户端 ···${String(acct.userId || acct.session).slice(-4)}`,
              uid: acct.userId || undefined,
              source: "client",
              metadata: { userId: acct.userId || "", deviceId: deviceId || "" },
            }
          } catch (e) {
            return { type: "failed", error: String(e?.message ?? e) }
          }
        },
      }
    },
  }
}

function manualPasteMethod() {
  return {
    type: "oauth",
    label: "手动粘贴 session（Paste token）",
    prompts: [
      {
        type: "text",
        key: "session",
        message: "session（token 头的值，14 天有效）",
        validate: (v) => (v && v.trim() ? undefined : "必填"),
      },
    ],
    authorize: async (inputs) => {
      const session = String(inputs?.session ?? "").trim()
      if (!session) return { type: "failed", error: "session 必填" }
      return {
        url: "",
        instructions: "已取到粘贴的 session，确认即完成登录。",
        method: "auto",
        callback: async () => ({ type: "success", refresh: "", access: session, expires: 0, accountId: pastedName(session), source: "manual" }),
      }
    },
  }
}

export function methods() {
  return [webLoginMethod(), clientImportMethod(), manualPasteMethod()]
}
