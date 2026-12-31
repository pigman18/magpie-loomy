// 客户端形状的模型请求头构造：设备令牌 + 纯 JS mark 签名 traceparent + 客户端版本头
//
// 与 2026-12-23 抓包（Loomy 2.0.2）对齐的请求头：
//   Authorization: Bearer <model session>
//   Content-Type: application/json
//   X-Loomy-Client: loomy-desktop/<客户端版本>
//   X-Loomy-Kernel: pi/1.4.0（聊天有；画图不带）
//   X-Loomy-Request-Purpose: <画图 image_generate 等>
//   ChatId / TurnId / MsgId / X-Loomy-Request-Id: uuid
//   X-Loomy-Device-ID: desktop-<uuid>（插件自生成并持久化，见 device-id.mjs）
//   X-Loomy-Device-Token: v2:…（设备证据令牌，见 device-token.mjs）
//   X-Loomy-Risk-Authorized: true
//   traceparent: 00-<traceId>-<b><mark>-01（mark 由纯 JS mark-algo.mjs 计算）

import { randomUUID } from "node:crypto"
import { modelBase, KERNEL, CLIENT_FALLBACK_VERSION } from "../context.mjs"
import { signedTraceparent } from "./mark.mjs"
import { ClientUnavailableError } from "./errors.mjs"
import { resolveDeviceId } from "./device-id.mjs"

let serverOffsetMs = 0
let calibratedAt = 0

export function getServerOffsetMs() {
  return serverOffsetMs
}

/** 客户端 observe()：用响应 Date 头校准服务器分钟 */
export function observeDateHeader(res) {
  try {
    const ms = Date.parse(res?.headers?.get?.("date") || "")
    if (Number.isFinite(ms)) serverOffsetMs = ms + 500 - Date.now()
  } catch {}
}

export function resetProtocolStateForTests() {
  serverOffsetMs = 0
  calibratedAt = 0
}

async function ensureCalibrated(session) {
  if (calibratedAt && Date.now() - calibratedAt < 10 * 60_000) return
  try {
    const res = await fetch(`${modelBase()}/desktop/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${session}`,
        "X-Loomy-Client": `loomy-desktop/${CLIENT_FALLBACK_VERSION}`,
        accept: "application/json",
        "user-agent": "node",
      },
      signal: AbortSignal.timeout(8000),
    })
    observeDateHeader(res)
    calibratedAt = Date.now()
  } catch {
    /* 校准失败就用本地时钟 */
  }
}

/** 创建一次客户端形状的模型请求（已签名）；纯 JS，不依赖 Loomy 客户端 */
export async function createSignedModelRequest({
  session,
  method,
  pathname,
  body,
  kernel = true,
  purpose,
  extraHeaders = {},
  markFn,
  now,
  deviceToken,
}) {
  if (!session) throw new ClientUnavailableError("缺少 Loomy 登录态（model session）")
  if (!deviceToken) throw new ClientUnavailableError("缺少 Loomy 设备令牌（X-Loomy-Device-Token），请重新网页登录")
  const deviceId = resolveDeviceId()
  const install = { version: CLIENT_FALLBACK_VERSION }
  await ensureCalibrated(session)

  const headers = await buildSignedHeaders({
    install,
    deviceId,
    deviceToken,
    session,
    method,
    pathname,
    body,
    kernel,
    purpose,
    extraHeaders,
    offsetMs: serverOffsetMs,
    appVersion: CLIENT_FALLBACK_VERSION,
    markFn,
  })
  return { headers, install, creds: { deviceToken }, deviceId }
}

/** 组装带签名的模型请求头（纯函数式：依赖注入 markFn，便于单测） */
export async function buildSignedHeaders({
  install,
  deviceId,
  deviceToken,
  session,
  method,
  pathname,
  body,
  kernel = true,
  purpose,
  extraHeaders = {},
  offsetMs = 0,
  appVersion,
  markFn,
  now,
}) {
  const { traceparent } = await signedTraceparent(install, {
    method,
    pathname,
    body,
    session,
    offsetMs,
    appVersion: appVersion ?? install?.version ?? CLIENT_FALLBACK_VERSION,
    markFn,
    now,
  })
  const headers = new Headers()
  headers.set("Authorization", `Bearer ${session}`)
  headers.set("X-Loomy-Client", `loomy-desktop/${appVersion ?? install?.version ?? CLIENT_FALLBACK_VERSION}`)
  if (kernel) headers.set("X-Loomy-Kernel", KERNEL)
  if (purpose) headers.set("X-Loomy-Request-Purpose", purpose)
  headers.set("X-Loomy-Device-ID", deviceId)
  headers.set("X-Loomy-Device-Token", deviceToken)
  headers.set("X-Loomy-Risk-Authorized", "true")
  headers.set("traceparent", traceparent)
  headers.set("accept", "*/*")
  headers.set("accept-language", "*")
  headers.set("sec-fetch-mode", "cors")
  headers.set("user-agent", "node")
  for (const [k, v] of Object.entries(extraHeaders)) if (v !== undefined && v !== null) headers.set(k, String(v))
  return headers
}

/** 聊天请求额外头（每次请求新 UUID） */
export function chatRequestHeaders() {
  return {
    "Content-Type": "application/json",
    ChatId: randomUUID(),
    TurnId: randomUUID(),
    MsgId: randomUUID(),
    "X-Loomy-Request-Id": randomUUID(),
  }
}

/** 画图请求额外头 */
export function drawRequestHeaders() {
  return {
    "Content-Type": "application/json;charset=utf-8",
    Accept: "application/json",
  }
}
