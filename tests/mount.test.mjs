import test from "node:test"
import assert from "node:assert/strict"
import * as mod from "../index.mjs"

const { LoomyAuthPlugin, _internal } = mod

test("入口：导出供应商插件函数 + 页面服务函数 + _internal（不能有会遮蔽钩子的 default.server）", () => {
  const fnExports = Object.entries(mod).filter(([, v]) => typeof v === "function").map(([k]) => k)
  assert.deepEqual(fnExports, ["LoomyAuthPlugin", "LoomyCheckinPageService"])
  assert.equal(typeof _internal, "object")
  // magpie host.js：default 导出带 server/id/tui 时只认 default.server，其它导出全被忽略
  assert.ok(!(mod.default && typeof mod.default === "object" && ("server" in mod.default || "id" in mod.default || "tui" in mod.default)))
})

test("页面服务函数：非 magpie 宿主（OpenCode，无 input.magpie）不启动服务，返回 {}", async () => {
  assert.deepEqual(await mod.LoomyCheckinPageService(undefined, undefined), {})
  assert.deepEqual(await mod.LoomyCheckinPageService({ directory: "x" }, { port: 1 }), {})
})

test("界面 V4：极简表格 + 一键签到（无只看未签到、无标题头、无页脚）", async () => {
  const read = (p) => import("node:fs/promises").then((fs) => fs.readFile(new URL(p, import.meta.url), "utf8"))
  const html = await read("../src/page/ui/index.html")
  const app = await read("../src/page/ui/app.js")
  assert.match(html, /id="batch"/)
  assert.match(html, /一键签到/)
  assert.match(app, /一键签到/)
  assert.match(app, /doBatch/)
  assert.doesNotMatch(html + app, /只看未签到/)
  assert.doesNotMatch(html, /<h1/i)
  assert.doesNotMatch(html, /class="foot"/)
  assert.match(app, /col-daily/)
  assert.match(app, /col-perm/)
})

test("package.json：不声明 magpie.page/actions（隐藏左侧栏页签），只保留 provider 面板；默认端口与 boot 一致", async () => {
  const pkg = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.magpie.page, undefined, "不声明 magpie.page 才不会在左侧栏出现页签")
  assert.equal(pkg.magpie.actions, undefined)
  assert.equal(pkg.magpie.panels[0].slot, "provider")
  assert.equal(pkg.magpie.panels[0].file, "page/panel.html")
  assert.equal(pkg.magpie.options.port, 3488)
  assert.ok(pkg.files.includes("page"))
  const boot = await (await import("node:fs/promises")).readFile(new URL("../page/boot.js", import.meta.url), "utf8")
  assert.match(boot, /DEFAULT_PORT = 3488/)
})

test("boot.js：缺少 #title/#retry/#address 等可选元素时不抛错（panel.html 只有 #said）", async () => {
  const boot = await (await import("node:fs/promises")).readFile(new URL("../page/boot.js", import.meta.url), "utf8")
  assert.doesNotMatch(boot, /document\.getElementById\("title"\)\.textContent\s*=/)
  assert.match(boot, /if \(titleEl\) titleEl\.textContent =/)
  assert.match(boot, /if \(said\) said\.textContent =/)
  assert.match(boot, /if \(retry\) \{/)
  assert.match(boot, /\.catch\(/)
})

test("供应商编辑器面板（magpie.panels provider 槽位）：带路页 + panel=1 + 高度回报桥协议", async () => {
  const read = (p) => import("node:fs/promises").then((fs) => fs.readFile(new URL(p, import.meta.url), "utf8"))
  const panel = await read("../page/panel.html")
  assert.match(panel, /_magpie\/bridge\.js/)
  assert.match(panel, /boot\.js/)
  // magpie 页面 CSP 不放行内联脚本：panel.html 不能靠内联脚本打标记，面板身份只能来自 bridge 的 data-magpie-panel
  assert.doesNotMatch(panel, /<script>[^<]*__LOOMY_PANEL__/)
  const boot = await read("../page/boot.js")
  assert.match(boot, /data-magpie-panel/)
  assert.match(boot, /query\.set\("panel", "1"\)/)
  // 必须在 await magpie.ready 之后再判断面板身份（bridge 在 hello 回答时才给 html 加 data-magpie-panel）
  assert.ok(boot.indexOf("await window.magpie?.ready") > 0)
  assert.ok(boot.indexOf('hasAttribute("data-magpie-panel")') > boot.indexOf("await window.magpie?.ready"), "isPanel 要在 ready 之后判断")
  const app = await read("../src/page/ui/app.js")
  assert.match(app, /method: "size"/)
  assert.match(app, /params: \{ height \}/)
})

test("主题跟随 magpie：boot 把 hello 的 tokens 带进 URL（t=），app 写成 --magpie-* 并监听 theme 事件；面板用卡片色铺底并留内边距", async () => {
  const read = (p) => import("node:fs/promises").then((fs) => fs.readFile(new URL(p, import.meta.url), "utf8"))
  const boot = await read("../page/boot.js")
  assert.match(boot, /current\.tokens/)
  assert.match(boot, /query\.set\("t"/)
  const app = await read("../src/page/ui/app.js")
  assert.match(app, /params\.get\("t"\)/)
  assert.match(app, /"--magpie-" \+ k/)
  assert.match(app, /m\.event !== "theme"/)
  assert.match(app, /ev\.source !== window\.parent/)
  const css = await read("../src/page/ui/style.css")
  assert.match(css, /--bg: var\(--magpie-bg, var\(--own-bg\)\)/)
  assert.match(css, /--card: var\(--magpie-card, var\(--own-card\)\)/)
  // 面板模式不再靠透明 iframe（真实 magpie 的 WebView 会露白），改为铺 --card 并保留内边距
  assert.match(css, /html\[data-panel\] body \{ background: var\(--card\); padding: 10px 12px 12px; \}/)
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
  assert.equal(labels.length, 1)
  assert.ok(labels[0].includes("网页登录"))
  assert.ok(!labels.some((l) => l.includes("短信")), "短信验证码登录入口应已移除")
  assert.ok(!labels.some((l) => l.includes("客户端")), "客户端导入方式应已移除")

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

test("网页登录方法具备 oauth/authorize 结构", async () => {
  const p = await LoomyAuthPlugin()
  const m = p.auth.methods[0]
  assert.equal(m.type, "oauth")
  assert.equal(typeof m.authorize, "function")
})

test("loader：未登录返回 {}；已登录返回 baseURL/apiKey/fetch", async () => {
  const p = await LoomyAuthPlugin()
  assert.deepEqual(await p.auth.loader(async () => null), {})
  const l = await p.auth.loader(async () => ({ type: "oauth", access: "x".repeat(32) }))
  assert.match(l.baseURL, /\/api\/v1$/)
  assert.equal(l.apiKey, "loomy")
  assert.equal(typeof l.fetch, "function")
})

test("loader.fetch：账号缺少设备令牌凭据时返回 503 并说明原因；其它路径 404", async () => {
  const p = await LoomyAuthPlugin()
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
  assert.match(j.error.message, /网站会话|设备令牌/)
})

test("插件加载即把 Loomy 域名加入 NO_PROXY（避免宿主代理导致上游静默降级）", () => {
  const np = String(process.env.NO_PROXY || "")
  for (const h of ["loomyad.xunfei.cn", "loomy.xunfei.cn", "account.xfinfr.com"]) {
    assert.ok(np.split(",").includes(h), `NO_PROXY 缺少 ${h}: ${np}`)
  }
})
