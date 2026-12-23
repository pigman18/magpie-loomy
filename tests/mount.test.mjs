import test from "node:test"
import assert from "node:assert/strict"
import * as mod from "../index.mjs"

const { LoomyAuthPlugin, _internal } = mod

test("入口：只导出一个插件函数和 _internal", () => {
  const fnExports = Object.entries(mod).filter(([, v]) => typeof v === "function").map(([k]) => k)
  assert.deepEqual(fnExports, ["LoomyAuthPlugin"])
  assert.equal(typeof _internal, "object")
})

test("钩子齐全 + 静态模型表非空 + 图标是 PNG data URI", async () => {
  const p = await LoomyAuthPlugin()
  assert.equal(typeof p.config, "function")
  assert.equal(p.provider.id, "loomy")
  assert.equal(typeof p.provider.models, "function")
  assert.equal(p.auth.provider, "loomy")
  assert.match(p.auth.icon, /^data:image\/png;base64,/)
  assert.equal(p.auth.maxAccounts, 1)
  assert.equal(typeof p.auth.loader, "function")
  assert.equal(typeof p.auth.usage, "function")
  assert.equal(typeof p.auth.checkin, "function")
  const labels = p.auth.methods.map((m) => m.label)
  assert.equal(labels.length, 3)
  assert.ok(labels.some((l) => l.includes("网页登录")))
  assert.ok(labels.some((l) => l.includes("从本机 Loomy 客户端导入")))
  assert.ok(labels.some((l) => l.includes("手动粘贴")))
  assert.ok(!labels.some((l) => l.includes("短信")), "短信验证码登录入口应已移除")

  const cfg = {}
  await p.config(cfg)
  const loomy = cfg.provider.loomy
  assert.equal(loomy.npm, "@ai-sdk/openai-compatible")
  assert.ok(loomy.models["deepseek-v4.1-flash-1214"])
  assert.ok(Object.keys(loomy.models).length >= 5)
})

test("config 不覆盖用户已改的字段", async () => {
  const p = await LoomyAuthPlugin()
  const cfg = { provider: { loomy: { name: "我的名字", models: { custom: { name: "X" } } } } }
  await p.config(cfg)
  assert.equal(cfg.provider.loomy.name, "我的名字")
  assert.ok(cfg.provider.loomy.models.custom)
  assert.ok(cfg.provider.loomy.models["deepseek-v4.1-flash-1214"])
})

test("authorize() 立刻返回 opened:true + callback", async () => {
  const p = await LoomyAuthPlugin()
  const m = p.auth.methods.find((x) => x.label.includes("客户端"))
  const r = await m.authorize()
  assert.equal(r.url, "")
  assert.equal(r.opened, true)
  assert.equal(r.method, "auto")
  assert.equal(typeof r.callback, "function")
})

test("loader：未登录返回 {}；已登录返回 baseURL/apiKey/fetch", async () => {
  const p = await LoomyAuthPlugin()
  assert.deepEqual(await p.auth.loader(async () => null), {})
  const l = await p.auth.loader(async () => ({ type: "oauth", access: "x".repeat(32) }))
  assert.match(l.baseURL, /\/api\/v1$/)
  assert.equal(l.apiKey, "loomy")
  assert.equal(typeof l.fetch, "function")
})

test("loader.fetch：没有本机 Loomy 客户端时返回 503 并说明原因；其它路径 404", async () => {
  const p = await LoomyAuthPlugin()
  const prev = process.env.LOOMY_EXE
  process.env.LOOMY_EXE = "C:/definitely/not/a/loomy/Loomy.exe"
  _internal.clearMemoryCache?.()
  try {
    const l = await p.auth.loader(async () => ({ type: "oauth", access: "x".repeat(32) }))
    const r404 = await l.fetch(`${l.baseURL}/unknown`, { method: "POST", body: "{}" })
    assert.equal(r404.status, 404)
    const r = await l.fetch(`${l.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(r.status, 503)
    const j = await r.json()
    assert.match(j.error.message, /Loomy 客户端/)
  } finally {
    if (prev === undefined) delete process.env.LOOMY_EXE
    else process.env.LOOMY_EXE = prev
  }
})

test("插件加载即把 Loomy 域名加入 NO_PROXY（避免宿主代理导致上游静默降级）", () => {
  const np = String(process.env.NO_PROXY || "")
  for (const h of ["loomyad.xunfei.cn", "loomy.xunfei.cn", "account.xfinfr.com"]) {
    assert.ok(np.split(",").includes(h), `NO_PROXY 缺少 ${h}: ${np}`)
  }
})
