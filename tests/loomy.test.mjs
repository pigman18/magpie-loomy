import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"

import { _internal } from "../index.mjs"
import {
  bodyDigestString,
  sessionHashOf,
  apiPathOf,
  markInputs,
  assembleTraceparent,
  initialTraceparent,
  signedTraceparent,
} from "../src/loomy/mark.mjs"
import { buildSignedHeaders } from "../src/loomy/protocol.mjs"
import { computeMark, markMask, validMarkInputs } from "../src/loomy/mark-algo.mjs"
import {
  foldReasoning,
  prefersTagFormat,
  rewriteImagesToTags,
  splitRateSuffix,
  catalogModel,
  listedModel,
} from "../src/loomy/chat.mjs"
import { totalOf, beijingMidnight } from "../src/loomy/quota.mjs"
import { normalizePhone, businessRefusal, retryableRefusal, toNum } from "../src/loomy/gateway.mjs"

test("bodyDigestString：空 body 与客户端规则一致", () => {
  const empty = createHash("sha256").update(Buffer.alloc(0)).digest("hex").slice(0, 32)
  assert.equal(bodyDigestString(null), empty)
  assert.equal(bodyDigestString(""), empty)
  assert.equal(empty, "e3b0c44298fc1c149afbf4c8996fb924")
})

test("bodyDigestString：超过 64KB 时按客户端切片规则（65537 字符 → 65536 字节）", () => {
  const body = "a".repeat(100_000)
  const expected = createHash("sha256").update(Buffer.from(body.slice(0, 65537), "utf8").subarray(0, 65536)).digest("hex").slice(0, 32)
  assert.equal(bodyDigestString(body), expected)
  // 与多字节字符：按 JS 字符切片后再截字节
  const cn = "中".repeat(40_000)
  const exp2 = createHash("sha256").update(Buffer.from(cn.slice(0, 65537), "utf8").subarray(0, 65536)).digest("hex").slice(0, 32)
  assert.equal(bodyDigestString(cn), exp2)
})

test("sessionHashOf / apiPathOf / initialTraceparent", () => {
  assert.equal(sessionHashOf(" 0123456789abcdef0123456789abcdef "), "3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9")
  assert.equal(apiPathOf("/api/v1/chat/completions"), "/api/v1/chat/completions")
  assert.equal(apiPathOf("/v1/chat/completions"), null)
  const tp = initialTraceparent()
  assert.match(tp, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
})

test("markInputs + assembleTraceparent：字段与客户端一致（minute 用 offset 校准）", () => {
  const now = Date.parse("2026-12-23T09:14:52.000Z")
  const inp = markInputs({ method: "post", pathname: "/api/v1/chat/completions", body: "{}", session: "abc", offsetMs: 1500, now })
  assert.equal(inp.method, "POST")
  assert.equal(inp.path, "/api/v1/chat/completions")
  assert.equal(inp.minute, Math.floor((now + 1500) / 60000))
  assert.equal(inp.digest, bodyDigestString("{}"))
  assert.match(inp.b, /^[0-9a-f]{8}$/)
  assert.equal(inp.sessionHash, sessionHashOf("abc"))
  assert.equal(assembleTraceparent("a".repeat(32), "deadbeef", "41268343"), `00-${"a".repeat(32)}-deadbeef41268343-01`)
})

test("computeMark：与 loomy-native.node 2.0.2 的固定向量一致", () => {
  // 向量由 2026-12-29 在本机用 Loomy.exe (ELECTRON_RUN_AS_NODE=1) 调 native.mark 采集
  const vectors = [
    [
      { minute: 29966954, method: "POST", path: "/api/v1/chat/completions", digest: "09a156fec385db0829d42a7c04751be4", b: "bd5af93b", sessionHash: "a".repeat(64) },
      "5106ab82",
    ],
    [
      {
        minute: 0,
        method: "GET",
        path: "/api/v1/desktop/models",
        digest: "-",
        b: "77432d10",
        sessionHash: "26706d7e805da846a32c3bb81e3c29b62179273c8eb5bb682575ec87a171ac82",
      },
      "180e9628",
    ],
    [
      { minute: 1099511627775, method: "DELETE", path: "/api/x", digest: "f".repeat(32), b: "00000000", sessionHash: "0".repeat(64) },
      "b0389539",
    ],
    [
      {
        minute: 12345678,
        method: "POST",
        path: "/api/v1/images/generations",
        digest: "0123456789abcdef0123456789abcdef",
        b: "deadbeef",
        sessionHash: "f".repeat(64),
      },
      "f9f74789",
    ],
  ]
  for (const [input, expect] of vectors) {
    assert.equal(computeMark(input), expect)
    assert.equal(validMarkInputs(input), true)
  }
  assert.equal(markMask().length, 32)
  // 与 native 相同的输入校验：非法输入返回 null
  assert.equal(computeMark({ ...vectors[0][0], method: "post" }), null)
  assert.equal(computeMark({ ...vectors[0][0], minute: -1 }), null)
  assert.equal(computeMark({ ...vectors[0][0], minute: 2 ** 40 }), null)
  assert.equal(computeMark({ ...vectors[0][0], path: "api/x" }), null)
  assert.equal(computeMark({ ...vectors[0][0], digest: "xyz" }), null)
})

test("signedTraceparent：不传 markFn 时走纯 JS mark，不依赖 Loomy 客户端", async () => {
  const now = 1_798_016_292_000
  const { traceparent, inputs } = await signedTraceparent(null, {
    method: "POST",
    pathname: "/api/v1/chat/completions",
    body: "{}",
    session: "abc",
    offsetMs: 0,
    now,
  })
  const expect = computeMark(inputs)
  assert.ok(expect)
  assert.equal(traceparent, `00-${traceparent.split("-")[1]}-${inputs.b}${expect}-01`)
})

test("signedTraceparent：用注入的 markFn 验证调用参数与 traceparent 拼接", async () => {
  const calls = []
  const markFn = async (install, req) => {
    calls.push(req)
    return { ok: true, marked: true, mark: "41268343" }
  }
  const install = { version: "2.0.2", exe: "x", native: "y" }
  const now = 1_798_016_292_000
  const { traceparent } = await signedTraceparent(install, {
    method: "POST",
    pathname: "/api/v1/chat/completions",
    body: "{}",
    session: "59".repeat(16),
    offsetMs: 0,
    markFn,
    now,
  })
  assert.match(traceparent, /^00-[0-9a-f]{32}-([0-9a-f]{8})41268343-01$/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].op, "mark")
  assert.equal(calls[0].appVersion, "2.0.2")
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].path, "/api/v1/chat/completions")
  assert.equal(calls[0].digest, bodyDigestString("{}"))
  assert.equal(calls[0].b, traceparent.split("-")[2].slice(0, 8))
  assert.equal(calls[0].sessionHash, sessionHashOf("59".repeat(16)))
})

test("buildSignedHeaders：客户端形状请求头齐全、kernel/purpose 开关生效", async () => {
  const markFn = async () => ({ ok: true, marked: true, mark: "41268343" })
  const headers = await buildSignedHeaders({
    install: { version: "2.0.2" },
    deviceId: "desktop-11111111-2222-4333-8444-555555555555",
    deviceToken: "v2:token",
    session: "0123456789abcdef0123456789abcdef",
    method: "POST",
    pathname: "/api/v1/chat/completions",
    body: "{}",
    kernel: true,
    extraHeaders: { "Content-Type": "application/json", ChatId: "c1", TurnId: "t1", MsgId: "m1" },
    markFn,
  })
  assert.equal(headers.get("authorization"), "Bearer 0123456789abcdef0123456789abcdef")
  assert.equal(headers.get("x-loomy-client"), "loomy-desktop/2.0.2")
  assert.equal(headers.get("x-loomy-kernel"), "pi/1.4.0")
  assert.equal(headers.get("x-loomy-device-id"), "desktop-11111111-2222-4333-8444-555555555555")
  assert.equal(headers.get("x-loomy-device-token"), "v2:token")
  assert.equal(headers.get("x-loomy-risk-authorized"), "true")
  assert.match(headers.get("traceparent"), /^00-[0-9a-f]{32}-[0-9a-f]{8}41268343-01$/)
  assert.equal(headers.get("chatid"), "c1")
  assert.equal(headers.get("content-type"), "application/json")

  const draw = await buildSignedHeaders({
    install: { version: "2.0.2" },
    deviceId: "desktop-x",
    deviceToken: "v2:t",
    session: "s",
    method: "POST",
    pathname: "/api/v1/images/generations",
    body: "{}",
    kernel: false,
    purpose: "image_generate",
    markFn,
  })
  assert.equal(draw.get("x-loomy-kernel"), null)
  assert.equal(draw.get("x-loomy-request-purpose"), "image_generate")
})

test("聊天请求体适配：foldReasoning / prefersTagFormat / rewriteImagesToTags", () => {
  const b = { reasoning_effort: "max" }
  foldReasoning(b)
  assert.equal(b.reasoning_effort, "high")
  const b2 = { reasoning_effort: "none", reasoning: { effort: "minimal" } }
  foldReasoning(b2)
  assert.equal(b2.reasoning_effort, undefined)
  assert.equal(b2.reasoning.effort, "low")
  assert.equal(prefersTagFormat("deepseek-v4-flash-0731"), true)
  assert.equal(prefersTagFormat("deepseek-v4.1-flash-1214"), false)
  const body = {
    messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      { role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } }] },
    ],
  }
  assert.equal(rewriteImagesToTags(body), 2)
  assert.match(body.messages[0].content[0].text, /<image_base64>data:image\/png;base64,AAAA<\/image_base64>/)
  assert.equal(body.messages[1].content.length, 1)
  assert.match(body.messages[1].content[0].text, /hi\n<image_base64>/)
})

test("模型目录映射：splitRateSuffix / catalogModel / listedModel", () => {
  assert.deepEqual(splitRateSuffix("DeepSeek V4.1 Flash (x2.0)"), { name: "DeepSeek V4.1 Flash", rate: "x2.0" })
  const entry = {
    id: "deepseek-v4.1-flash-1214",
    name: "DeepSeek V4.1 Flash 1214",
    context_length: 1_000_000,
    max_output_tokens: 393_216,
    capabilities: { reasoning: true, vision: true, function_calling: true },
  }
  const m = catalogModel(entry)
  assert.equal(m.id, "deepseek-v4.1-flash-1214")
  assert.deepEqual(m.config.limit, { context: 1_000_000, output: 393_216 })
  assert.equal(m.config.reasoning, true)
  assert.equal(m.config.tool_call, true)
  assert.deepEqual(m.config.modalities, { input: ["text", "image"], output: ["text"] })
  const listed = listedModel(undefined, m, entry)
  assert.equal(listed.capabilities.input.image, true)
  assert.equal(listed.capabilities.toolcall, true)
})

test("积分窗口：totalOf 与北京时间零点", () => {
  const daily = { amount: 400, limit: 5000, span: 86400 }
  const total = totalOf(daily, 4600, 6144)
  assert.equal(total.amount, 400)
  assert.equal(total.limit, 400 + 4600 + 6144)
  assert.ok(total.resetsAt > Date.now())
  assert.equal(total.runsOut, 4600)
  assert.equal(totalOf(null, null, null), null)
  assert.equal(typeof beijingMidnight(), "number")
})

test("手机号归一与错误映射", async () => {
  assert.equal(normalizePhone("+86 138-1234-5678"), "13812345678")
  assert.equal(normalizePhone("12345"), null)
  assert.equal(toNum("12"), 12)
  // 200 + 业务码 100002 → 401 expired
  const r1 = await businessRefusal(new Response(JSON.stringify({ code: "100002", desc: "登录已失效" }), { status: 200, headers: { "content-type": "application/json" } }), { signedInAt: Date.now() })
  assert.equal(r1.status, 401)
  assert.equal(r1.headers.get("x-magpie-sign-in"), "expired")
  // 200 + 其它业务码 → 502
  const r2 = await businessRefusal(new Response(JSON.stringify({ code: "123456", desc: "积分不足" }), { status: 200, headers: { "content-type": "application/json" } }), {})
  assert.equal(r2.status, 502)
  // SSE 原样放行
  const sse = new Response("data: {}\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  assert.equal(await businessRefusal(sse, {}), sse)
  // 内容过长改写
  const r3 = retryableRefusal(400, "内容太长了，请精简输入或开启新对话")
  assert.equal(r3.status, 400)
  assert.match(await r3.text(), /上下文超出长度限制/)
})

test("parseScanOutput：解析内存扫描结果并选出最新 session 与 token", () => {
  const lines = [
    '{"k":"s","pid":100,"userId":"123","session":"' + "a".repeat(32) + '","expiresAt":100}',
    '{"k":"s","pid":100,"userId":"123","session":"' + "b".repeat(32) + '","expiresAt":9999999999999}',
    '{"k":"t","pid":100,"token":"v2:aaa"}',
    '{"k":"t","pid":200,"token":"v2:bbb"}',
    "not-json",
  ].join("\n")
  const out = _internal.parseScanOutput(Buffer.from(lines).toString("base64"))
  assert.equal(out.sessions.length, 2)
  assert.equal(out.tokens.length, 2)
  assert.equal(out.tokens[0].token, "v2:aaa")
})

test("resolveLoomyInstall：LOOMY_EXE 覆盖 + 读取 build/release/native", () => {
  const prev = process.env.LOOMY_EXE
  const dir = mkdtempSync(join(tmpdir(), "loomy-install-test-"))
  try {
    mkdirSync(join(dir, "resources", "native", "win32-x64"), { recursive: true })
    writeFileSync(join(dir, "Loomy.exe"), "")
    writeFileSync(join(dir, "resources", "native", "win32-x64", "loomy-native.node"), "")
    writeFileSync(join(dir, "resources", "loomy-build.json"), JSON.stringify({ version: "2.0.99" }))
    writeFileSync(join(dir, "resources", "loomy-release.json"), JSON.stringify({ modelBaseUrl: "https://loomyad.xunfei.cn/api/v1" }))
    process.env.LOOMY_EXE = join(dir, "Loomy.exe")
    _internal.clearInstallCache()
    const inst = _internal.resolveLoomyInstall({ fresh: true })
    assert.equal(inst.version, "2.0.99")
    assert.ok(inst.native.endsWith("loomy-native.node"))
    assert.equal(inst.release.modelBaseUrl, "https://loomyad.xunfei.cn/api/v1")

    process.env.LOOMY_EXE = join(dir, "missing", "Loomy.exe")
    _internal.clearInstallCache()
    assert.equal(_internal.resolveLoomyInstall({ fresh: true }), null)
  } finally {
    if (prev === undefined) delete process.env.LOOMY_EXE
    else process.env.LOOMY_EXE = prev
    _internal.clearInstallCache()
    rmSync(dir, { recursive: true, force: true })
  }
})
