// 聊天请求体适配与模型目录字段（复用自 @magpie-community/opencode-loomy-auth，MIT）

// reasoning_effort / reasoning.effort 折叠到 Loomy 客户端支持的 low/medium/high（其余删除）
export function foldReasoning(body) {
  let changed = false
  const of = (v) => {
    if (v === "minimal" || v === "low") return "low"
    if (v === "medium") return "medium"
    if (v === "high" || v === "max") return "high"
    return null
  }
  if (typeof body.reasoning_effort === "string") {
    const folded = of(body.reasoning_effort)
    if (folded !== body.reasoning_effort) {
      if (folded) body.reasoning_effort = folded
      else delete body.reasoning_effort
      changed = true
    }
  }
  if (body.reasoning && typeof body.reasoning === "object" && typeof body.reasoning.effort === "string") {
    const folded = of(body.reasoning.effort)
    if (folded !== body.reasoning.effort) {
      if (folded) body.reasoning.effort = folded
      else delete body.reasoning.effort
      changed = true
    }
  }
  return changed
}

// 老 DeepSeek（deepseek-v4-flash-0731）只认 <image_base64> 文本标记；其它模型保持 image_url
export function prefersTagFormat(model) {
  const m = String(model ?? "").toLowerCase().replace(/^.*\//, "")
  return /^deepseek-v4-flash(?:-0731)?$/.test(m)
}
function toTagText(part) {
  const kind = String(part?.type ?? "").trim().toLowerCase()
  if (kind !== "image_url" && kind !== "input_image") return null
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
  if (typeof url !== "string" || !url.startsWith("data:")) return null
  return `<image_base64>${url}</image_base64>`
}
export function rewriteImagesToTags(body) {
  let converted = 0
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue
    for (let i = message.content.length - 1; i >= 0; i--) {
      const tag = toTagText(message.content[i])
      if (!tag) continue
      message.content.splice(i, 1)
      const prev = i > 0 && message.content[i - 1]?.type === "text" ? message.content[i - 1] : null
      if (prev) prev.text += `\n${tag}`
      else if (message.content[i]?.type === "text") message.content[i].text = `${tag}\n${message.content[i].text}`
      else message.content.splice(i, 0, { type: "text", text: tag })
      converted++
    }
  }
  return converted
}

export function splitRateSuffix(name) {
  const trimmed = String(name ?? "").trimEnd()
  for (const [close, open] of [
    [")", "("],
    ["）", "（"],
  ]) {
    if (!trimmed.endsWith(close)) continue
    const body = trimmed.slice(0, -1)
    const at = body.lastIndexOf(open)
    if (at < 0) continue
    const inner = body.slice(at + 1).trim()
    if (!/^x\d+(\.\d+)?$/i.test(inner)) return { name: trimmed, rate: undefined }
    const bare = body.slice(0, at).trimEnd()
    return { name: bare || trimmed, rate: inner.toLowerCase() }
  }
  return { name: trimmed, rate: undefined }
}

import { toNum } from "./gateway.mjs"

export function catalogModel(entry) {
  const id = String(entry?.id ?? "").trim()
  if (!id) return null
  const caps = entry?.capabilities ?? {}
  const { name, rate } = splitRateSuffix(entry?.name ?? entry?.display_name ?? id)
  const config = { name: name || id }
  const limit = {}
  const context = toNum(entry?.context_window ?? entry?.context_length ?? entry?.limit?.context)
  const output = toNum(entry?.max_output_tokens ?? entry?.max_tokens ?? entry?.limit?.output)
  if (context != null) limit.context = context
  if (output != null) limit.output = output
  if (Object.keys(limit).length) config.limit = limit
  if (caps.reasoning) config.reasoning = true
  if (caps.function_calling) config.tool_call = true
  if (caps.vision) config.modalities = { input: ["text", "image"], output: ["text"] }
  if (rate) config.rate = rate
  return { id, config }
}

export function listedModel(was, m, entry) {
  const caps = entry?.capabilities ?? {}
  const had = was?.capabilities ?? { temperature: true, toolcall: true, input: { text: true }, output: { text: true } }
  const capabilities = { ...had, input: { ...(had.input ?? { text: true }) } }
  if (typeof caps.reasoning === "boolean") capabilities.reasoning = caps.reasoning
  if (typeof caps.function_calling === "boolean") capabilities.toolcall = caps.function_calling
  if (typeof caps.vision === "boolean") {
    capabilities.input.image = caps.vision
    capabilities.attachment = caps.vision
  }
  return {
    ...(was ?? {}),
    ...m.config,
    id: m.id,
    limit: { ...(was?.limit ?? {}), ...(m.config.limit ?? {}) },
    capabilities,
  }
}
