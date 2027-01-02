// 带路页：magpie 的沙盒 iframe 先加载本页（有 bridge、但 connect-src 'none' 不能联网），
// 读端口后把 iframe 导航到插件宿主进程托管的本地签到服务（默认 127.0.0.1:3488，端口可由
// 插件选项 port 改）。用于供应商编辑器里的 panel（page/panel.html 先设 window.__LOOMY_PANEL__），
// 面板模式带 panel=1，界面按内嵌模式渲染并向父窗口回报高度。
//
// ⚠ 脚本必须容忍页面上缺少可选元素：panel.html 只有 #said，没有 #title/#retry/#address
// （2027-01-03 实测：直接写 document.getElementById("title").textContent 抛错，面板卡在“正在连接…”）。
(async () => {
  const DEFAULT_PORT = 3488
  const words = {
    en: {
      title: "Loomy Check-in",
      connecting: "Connecting to the local check-in service…",
      stopped: (port) => `The local check-in service is not answering (127.0.0.1:${port}). If this page stays like this, copy this address into a browser on this computer:`,
      remote: (port) => `The service listens on 127.0.0.1:${port} on the machine running magpie. Open the page there, or forward that port.`,
      retry: "Retry",
      failed: (why) => `Couldn't reach the local check-in service: ${why}`,
    },
    zh: {
      title: "Loomy 签到",
      connecting: "正在连接本地签到服务…",
      stopped: (port) => `本地签到服务没有应答（127.0.0.1:${port}）。如果页面一直停在这里，请把下面的地址复制到本机浏览器打开：`,
      remote: (port) => `服务只在运行 magpie 的那台机器上监听 127.0.0.1:${port}，请在本机打开或做端口转发。`,
      retry: "重试",
      failed: (why) => `连接本地签到服务出错：${why}`,
    },
  }

  const byId = (id) => document.getElementById(id)
  const said = byId("said")
  const retry = byId("retry")
  const address = byId("address")

  let port = DEFAULT_PORT
  let theme = "light"
  let lang = "zh"

  const pickLang = (value) => (String(value || "").toLowerCase().startsWith("zh") ? "zh" : "en")
  function followLanguage(value) {
    lang = pickLang(value)
    const text = words[lang]
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en"
    document.title = text.title
    const titleEl = byId("title")
    if (titleEl) titleEl.textContent = text.title
    if (said) said.textContent = text.connecting
    if (retry) retry.textContent = text.retry
  }

  let tokens = null
  try {
    const current = await window.magpie?.ready
    if (current) {
      theme = current.dark ? "dark" : "light"
      lang = current.lang || lang
      if (current.tokens && typeof current.tokens === "object") tokens = current.tokens
    }
  } catch {
    // 没有桥接（比如直接在浏览器里打开）也照样能连。
  }

  try {
    const options = await window.magpie?.options?.get?.()
    const value = Number(options?.port)
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value
  } catch {
    // 用默认端口。
  }

  // 面板身份以 bridge 为准：magpie 页面 CSP（script-src 只放行自身文件，无 unsafe-inline）会拦掉内联脚本，
  // panel.html 里设的 __LOOMY_PANEL__ 在真实 magpie 里不执行；bridge 是在 hello 回答后（ready 兑现时）才给
  // <html> 加上 data-magpie-panel 的——所以必须在 await ready 之后再判断。
  // （2027-01-03 实测：在 ready 之前判断导致 isPanel=false：没带 panel=1，界面不紧凑，也不回报高度，框卡在默认小高度。）
  const isPanel = document.documentElement.hasAttribute("data-magpie-panel") || window.__LOOMY_PANEL__ === true

  // 只支持本机桌面窗口：直接导航到 127.0.0.1 上的服务。
  // （magpie web 远程访问时 magpie.service 指向代理地址，本服务只认 127.0.0.1 的 Host/Origin，未支持。）

  followLanguage(lang)

  const query = new URLSearchParams()
  query.set("theme", theme)
  query.set("lang", lang)
  query.set("embedded", "1")
  if (isPanel) query.set("panel", "1")
  // magpie 主题色板（hello 的 tokens）带给本地服务页面，界面才能跟随 magpie 的明暗主题与配色
  if (tokens) query.set("t", JSON.stringify(tokens))
  // 每次打开换一个地址，浏览器不会拿缓存里的旧文档（旧口令）。
  query.set("_", String(Date.now()))

  const go = (base) => location.replace(base + (base.includes("?") ? "&" : "?") + query.toString())

  if (retry) {
    retry.hidden = false
    retry.addEventListener("click", () => location.reload())
  }

  const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "")
  const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)
  if (!local) {
    if (said) said.textContent = words[lang].remote(port)
    return
  }
  const base = "http://127.0.0.1:" + port + "/"
  // 服务没应答时 location.replace 后会停在浏览器自己的错误页，这里只保留地址提示以防 replace 被拦。
  setTimeout(() => {
    if (said) said.textContent = words[lang].stopped(port)
    if (address) {
      address.value = base
      address.hidden = false
      address.onclick = () => address.select()
    }
  }, 5000)

  go(base)
})().catch((err) => {
  // 兜底：任何意外都显示出来，而不是永远停在“正在连接…”
  const said = document.getElementById("said")
  if (said) said.textContent = `连接本地签到服务出错：${err?.message ?? err}`
})
