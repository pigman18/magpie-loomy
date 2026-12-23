// 隔离浏览器登录（参考 magpie-marvis 的 src/marvis/browser.mjs，MIT）
//
// 为什么不用系统默认浏览器：一次性 user-data-dir（无痕式全新 profile），不碰用户日常浏览器的
// Cookie / 扩展 / 同步；每次登录都是干净的浏览器身份，也不会和之前的登录请求互相干扰。
// （实测：用默认浏览器打开授权页时，浏览器里已有 Cookie 会让服务端报「此登录请求已在其他浏览器打开」。）
//
// 流程：起一个带 --remote-debugging-port 的 Chromium（Chrome/Edge/国产 Chromium 皆可），
// 先开 about:blank 装好 CDP 监听，再导航到授权页；用户在里面微信扫码/验证码登录。
// 插件从 CDP 捕获登录接口响应里的 `loomy-desktop://auth/callback?code=…&state=…&request_id=…`
// （页面登录成功后会用它回调客户端），拿到后关掉窗口，后续换取在 Node 里做。
//
// 不依赖第三方包：Node 22+ 的全局 WebSocket 足够。

import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"

const WIN_EXES = [
  "chrome.exe",
  "360ChromeX.exe",
  "360chrome.exe",
  "360se.exe",
  "QQBrowser.exe",
  "Brave.exe",
  "vivaldi.exe",
  "opera.exe",
  "SogouExplorer.exe",
  "2345Explorer.exe",
  "liebao.exe",
  "Maxthon.exe",
  "UCBrowser.exe",
  "Quark.exe",
  "msedge.exe",
]

const CALLBACK_RE = /loomy-desktop:\/\/auth\/callback\?[A-Za-z0-9_=&%.-]+/

/** 从任意文本（JSON 响应、CDP 事件）里抠出回调地址。纯函数，便于测试。 */
export function extractCallbackUrl(text) {
  if (!text) return null
  const s = String(text).replace(/\\u0026/g, "&").replace(/&amp;/g, "&").replace(/\\\//g, "/")
  const m = CALLBACK_RE.exec(s)
  return m ? m[0] : null
}

export function registryAppPath(exe) {
  if (process.platform !== "win32") return ""
  for (const root of ["HKCU", "HKLM"]) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync("reg", ["query", `${root}\\${tail}`, "/ve"], {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        })
        const line = out.split("\n").find((l) => /REG_SZ/i.test(l))
        const p = line?.split("REG_SZ")[1]?.trim()
        if (p && existsSync(p)) return p
      } catch {}
    }
  }
  return ""
}

export function browserCandidates({ platform = process.platform, env = process.env, lookup = registryAppPath } = {}) {
  if (platform !== "win32") return []
  const local = env.LOCALAPPDATA || ""
  const roaming = env.APPDATA || ""
  const pf = env.PROGRAMFILES || ""
  const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || ""
  const list = []
  const add = (name, path) => {
    if (path) list.push({ name, path })
  }
  for (const exe of WIN_EXES) {
    const fromRegistry = lookup(exe)
    if (fromRegistry) add(exe.replace(/\.exe$/i, ""), fromRegistry)
  }
  add("Chrome", join(pf, "Google", "Chrome", "Application", "chrome.exe"))
  add("Chrome", join(pf86, "Google", "Chrome", "Application", "chrome.exe"))
  add("Chrome", join(local, "Google", "Chrome", "Application", "chrome.exe"))
  add("Chromium", join(local, "Chromium", "Application", "chrome.exe"))
  add("Chromium", join(pf, "Chromium", "Application", "chrome.exe"))
  add("360极速浏览器X", join(local, "360ChromeX", "Chrome", "Application", "360ChromeX.exe"))
  add("360浏览器", join(local, "360Chrome", "Chrome", "Application", "360chrome.exe"))
  add("360安全浏览器", join(roaming, "secoresdk", "360se6", "Application", "360se.exe"))
  add("QQ浏览器", join(local, "Tencent", "QQBrowser", "Application", "QQBrowser.exe"))
  add("Brave", join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
  add("Brave", join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"))
  add("Vivaldi", join(local, "Vivaldi", "Application", "vivaldi.exe"))
  add("Opera", join(local, "Programs", "Opera", "opera.exe"))
  add("Opera", join(roaming, "Opera Software", "Opera Stable", "opera.exe"))
  add("搜狗浏览器", join(local, "SogouExplorer", "SogouExplorer.exe"))
  add("2345浏览器", join(local, "2345Explorer", "2345Explorer.exe"))
  add("猎豹浏览器", join(local, "liebao", "liebao.exe"))
  add("Maxthon", join(roaming, "Maxthon3", "Bin", "Maxthon.exe"))
  add("UC浏览器", join(local, "UCBrowser", "Application", "UCBrowser.exe"))
  add("夸克浏览器", join(local, "Quark", "Quark.exe"))
  add("Edge", join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"))
  add("Edge", join(pf, "Microsoft", "Edge", "Application", "msedge.exe"))
  const seen = new Set()
  return list.filter((x) => {
    const k = x.path.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

let browserCache = null
let browserCached = false

/** 第一个真实存在的候选浏览器；进程内缓存（注册表查询慢） */
export function findBrowser({ exists = existsSync, lookup = registryAppPath } = {}) {
  if (browserCached) return browserCache
  browserCache = browserCandidates({ lookup }).find((b) => exists(b.path)) ?? null
  browserCached = true
  return browserCache
}

export function resetBrowserCache() {
  browserCache = null
  browserCached = false
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function getJson(url, timeoutMs = 1000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const DONE_PAGE =
  "data:text/html;charset=utf-8," +
  encodeURIComponent("<!doctype html><meta charset=utf-8><title>登录完成</title><body style='font:16px sans-serif;padding:40px'>✓ 登录已完成，本窗口即将关闭。</body>")

/**
 * 打开一次性隔离浏览器（全新 temp profile）等待用户登录，从 CDP 捕获回调地址。
 *
 * @param {object} o
 * @param {{name:string,path:string}} o.browser
 * @param {string} o.url 授权页地址
 * @param {number} [o.timeoutMs] 默认 5 分钟
 * @param {number} [o.settleMs] 命中后稍等再关窗，默认 300ms
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{url:string, browser:string, capturedBy:string}>}
 */
export async function openIsolatedLogin({ browser, url, timeoutMs = 5 * 60_000, settleMs = 300, signal }) {
  if (!browser?.path) throw new Error("没有找到可用的 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 浏览器都行）。")

  const profile = mkdtempSync(join(tmpdir(), "magpie-loomy-login-"))
  const port = await freePort()
  const child = spawn(
    browser.path,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--exclude-switches=enable-automation",
      "--lang=zh-CN",
      "about:blank",
    ],
    { stdio: "ignore", windowsHide: false },
  )

  const cleanup = () => {
    try {
      child.kill()
    } catch {}
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {}
  }

  const deadline = Date.now() + timeoutMs
  let ws = null
  try {
    let pageWs = ""
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("登录已取消")
      if (child.exitCode !== null) throw new Error("登录窗口已关闭，已取消登录。")
      try {
        const pages = await getJson(`http://127.0.0.1:${port}/json/list`, 1000)
        pageWs = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
        if (pageWs) break
      } catch {}
      await sleep(250)
    }
    if (!pageWs) {
      throw new Error("隔离浏览器没有打开调试端口（可能浏览器吞掉了 --remote-debugging-port，或安全软件拦截）。请换一个 Chromium 内核浏览器再试。")
    }

    ws = new WebSocket(pageWs)
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true })
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连不上")), { once: true })
    })

    let nextId = 0
    const pending = new Map()
    const send = (method, params = {}, cmdTimeout = 10_000) =>
      new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }, cmdTimeout)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          ws.send(JSON.stringify({ id, method, params }))
        } catch (e) {
          clearTimeout(timer)
          pending.delete(id)
          reject(e)
        }
      })

    let hit = null // { url, capturedBy }
    const inflightBodies = new Set()
    const reqUrls = new Map() // CDP requestId -> url

    const scanText = (text, via) => {
      if (hit) return
      const found = extractCallbackUrl(text)
      if (found) hit = { url: found, capturedBy: via }
    }

    const onMessage = (event) => {
      const raw = typeof event.data === "string" ? event.data : ""
      if (!raw) return
      let msg
      try {
        msg = JSON.parse(raw)
      } catch {
        return
      }
      if (msg.id !== undefined) {
        const waiting = pending.get(msg.id)
        if (!waiting) return
        pending.delete(msg.id)
        clearTimeout(waiting.timer)
        if (msg.error) waiting.reject(new Error(msg.error.message || "CDP error"))
        else waiting.resolve(msg.result)
        return
      }
      // 任何 CDP 事件（导航/请求）里出现回调地址都能抓到
      if (!hit && raw.includes("loomy-desktop://auth/callback")) scanText(raw, "event:" + (msg.method || ""))

      if (msg.method === "Network.requestWillBeSent") {
        const p = msg.params || {}
        if (p.requestId && p.request?.url) reqUrls.set(String(p.requestId), String(p.request.url))
        if (!hit && typeof p.request?.url === "string" && p.request.url.startsWith("loomy-desktop://auth/callback")) {
          scanText(p.request.url, "requestWillBeSent")
        }
        return
      }
      if (msg.method === "Network.responseReceived") {
        const p = msg.params || {}
        const rid = String(p.requestId || "")
        const u = String(p.response?.url || reqUrls.get(rid) || "")
        const ct = String(p.response?.mimeType || "")
        // 只读登录接口的 JSON 响应（里面可能带 callbackUrl）
        if (rid && /\/api\/auth\/(desktop|workspace)\//.test(u) && /json/i.test(ct) && !inflightBodies.has(rid)) {
          inflightBodies.add(rid)
          send("Network.getResponseBody", { requestId: rid }, 5000)
            .then((r) => {
              const bodyRaw = String(r?.body ?? "")
              const text = r?.base64Encoded ? Buffer.from(bodyRaw, "base64").toString("utf8") : bodyRaw
              scanText(text, "network:" + u.replace(/^https?:\/\/[^/]+/, "").split("?")[0])
            })
            .catch(() => {})
            .finally(() => inflightBodies.delete(rid))
        }
        return
      }
      if (msg.method === "Page.frameRequestedNavigation" || msg.method === "Page.frameScheduledNavigation") {
        const u = String(msg.params?.url || "")
        if (!hit && u.startsWith("loomy-desktop://auth/callback")) scanText(u, msg.method)
      }
    }

    const failPending = () => {
      for (const [id, waiting] of pending) {
        clearTimeout(waiting.timer)
        waiting.reject(new Error("CDP 连接已关闭"))
        pending.delete(id)
      }
    }
    ws.addEventListener("message", onMessage)
    ws.addEventListener("close", failPending)

    try {
      await send("Network.enable").catch(() => {})
      await send("Page.enable").catch(() => {})
      // 抹掉 navigator.webdriver
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})",
      }).catch(() => {})

      await send("Page.navigate", { url }).catch(() => {})

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("登录已取消")
        if (hit) {
          // 命中后把页面导到一个静态完成页，避免页面继续跳转 loomy-desktop:// 去拉起 Loomy 客户端
          try {
            await send("Page.navigate", { url: DONE_PAGE }, 3000)
          } catch {}
          if (settleMs > 0) await sleep(settleMs)
          return { url: hit.url, browser: browser.name, capturedBy: hit.capturedBy }
        }
        await sleep(150)
      }
      throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒还没完成登录。可以重新点一次登录。`)
    } finally {
      ws.removeEventListener("message", onMessage)
      ws.removeEventListener("close", failPending)
      failPending()
      try {
        ws.close()
      } catch {}
    }
  } finally {
    cleanup()
  }
}
