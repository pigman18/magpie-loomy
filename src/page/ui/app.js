// 「Loomy 签到」面板界面（V4 极简表格 + 一键签到；docs/原型图/V4-极简表格.html）
// 由本地服务托管；沙盒里 Origin: null，用注入的 x-loomy-checkin-key 调 /api/*。
(() => {
  const KEY = document.querySelector('meta[name="loomy-checkin-key"]')?.content || ""
  const params = new URLSearchParams(location.search)
  // 主题：boot.js 把 magpie hello 的主题（dark + tokens）带在 URL 里（t=JSON），写成 --magpie-* 变量让样式跟随；
  // 并监听父窗口的 theme 事件——bridge 导航前已应答过 hello，magpie 切主题时会向本 iframe 推 theme。
  function applyTheme(t) {
    if (!t) return
    document.documentElement.dataset.theme = t.dark ? "dark" : "light"
    const tokens = t.tokens && typeof t.tokens === "object" ? t.tokens : {}
    for (const [k, v] of Object.entries(tokens)) {
      if (typeof v === "string" && v) document.documentElement.style.setProperty("--magpie-" + k, v)
    }
  }
  let bootTokens = null
  try {
    bootTokens = JSON.parse(params.get("t") || "null")
  } catch {}
  applyTheme({ dark: params.get("theme") === "dark", tokens: bootTokens })
  window.addEventListener("message", (ev) => {
    if (ev.source !== window.parent) return
    const m = ev.data
    if (!m || m.magpie !== 1 || m.event !== "theme" || !m.data) return
    applyTheme(m.data)
    reportSize()
  })
  // panel=1：内嵌在供应商编辑器里（magpie.panels provider 槽位）。透明底、贴边、向父窗口回报高度。
  const isPanel = params.get("panel") === "1"
  if (isPanel) document.documentElement.dataset.panel = "1"

  const mainEl = document.getElementById("main")
  const summaryEl = document.getElementById("summary")
  const noticeEl = document.getElementById("notice")
  const batchBtn = document.getElementById("batch")
  const refreshBtn = document.getElementById("refresh")

  const state = {
    accounts: [],
    busy: new Set(), // 正在请求签到的账号 key
    batchBusy: false, // 一键签到进行中
    verifications: new Map(), // key -> { token, verifyUrl, windowOpened, timer }
    notice: null, // 最近一条提示 { tone: ""|"ok"|"err", text }
  }

  const el = (tag, cls, text) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined) n.textContent = text
    return n
  }

  let reloadingForNewKey = false
  async function api(method, path, body) {
    const res = await fetch(path, {
      method,
      headers: { "x-loomy-checkin-key": KEY, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const json = await res.json().catch(() => null)
    if (res.status === 401 && !reloadingForNewKey) {
      // magpie 重启插件宿主后口令会变：整页重载，重新从首页拿新口令
      reloadingForNewKey = true
      location.reload()
      throw new Error("页面口令已更新，正在重新加载…")
    }
    if (!res.ok || !json) throw new Error((json && json.error) || `HTTP ${res.status}`)
    return json
  }

  const fmtNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString("zh-CN") : null)
  const fmtTime = (iso) => {
    if (!iso) return ""
    const d = new Date(iso)
    if (!Number.isFinite(d.getTime())) return ""
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
  }
  const isClaimed = (acc) => acc.points?.dailyCheckIn?.status === "claimed"

  // 面板模式：把内容高度报给 magpie 的 pluginpages.js（它按 {magpie:1, method:"size", params:{height}} 设 iframe 高度）
  function reportSize() {
    if (!isPanel) return
    try {
      const height = Math.ceil(document.body.getBoundingClientRect().height)
      if (height > 0) window.parent.postMessage({ magpie: 1, method: "size", params: { height } }, "*")
    } catch {}
  }

  function setNotice(tone, text) {
    state.notice = text ? { tone: tone || "", text } : null
  }

  // 一键签到要处理的账号：已登录、今日未签到、当前没在验证中
  function pendingTargets() {
    return state.accounts.filter((a) => a.signedIn && !isClaimed(a) && !state.verifications.has(a.key))
  }

  function render() {
    // 提示行
    if (state.notice?.text) {
      noticeEl.textContent = state.notice.text
      noticeEl.className = "notice" + (state.notice.tone ? " " + state.notice.tone : "")
      noticeEl.hidden = false
    } else {
      noticeEl.hidden = true
      noticeEl.textContent = ""
      noticeEl.className = "notice"
    }

    const accounts = state.accounts
    const claimedCount = accounts.filter(isClaimed).length
    summaryEl.textContent = accounts.length ? `今日已签到 ${claimedCount}/${accounts.length}` : "今日已签到 —/—"

    const pending = pendingTargets().length
    batchBtn.textContent = state.batchBusy ? "一键签到中…" : `一键签到（${pending}）`
    batchBtn.disabled = state.batchBusy || pending === 0

    mainEl.replaceChildren()
    if (!accounts.length) {
      mainEl.append(el("p", "loading", "没有找到 Loomy 账号。请先在 magpie 的「供应商 → 讯飞 Loomy」里登录。"))
      reportSize()
      return
    }

    const table = el("table", "grid")
    const thead = el("thead")
    const hr = el("tr")
    for (const [label, cls] of [
      ["账号", "col-name"],
      ["状态", "col-state"],
      ["每日剩余", "col-daily"],
      ["永久", "col-perm"],
      ["操作", "col-op"],
    ]) {
      hr.append(el("th", cls, label))
    }
    thead.append(hr)
    const tbody = el("tbody")
    for (const acc of accounts) tbody.append(renderRow(acc))
    table.append(thead, tbody)
    mainEl.append(table)
    reportSize()
  }

  function renderRow(acc) {
    const tr = el("tr")
    if (state.busy.has(acc.key)) tr.classList.add("busy")

    // 账号（悬停提示账号 ID / 登录有效期 / 查询错误）
    const tdName = el("td", "col-name")
    tdName.append(el("span", "name", acc.name || acc.key))
    const tip = []
    if (acc.accountId && acc.accountId !== acc.name) tip.push(`账号 ${acc.accountId}`)
    if (acc.expiresAt) tip.push(`登录有效期至 ${fmtTime(acc.expiresAt)}`)
    if (acc.error) tip.push(acc.error)
    if (tip.length) tdName.title = tip.join(" · ")
    tr.append(tdName)

    // 状态
    const v = state.verifications.get(acc.key)
    let cls = ""
    let text = "未知"
    if (!acc.signedIn) {
      cls = "err"
      text = "未登录"
    } else if (v) {
      cls = "accent"
      text = v.windowOpened ? "验证中…" : "等待验证"
    } else if (acc.error) {
      cls = "err"
      text = "查询失败"
    } else {
      const s = acc.points?.dailyCheckIn?.status
      if (s === "claimed") {
        cls = "ok"
        text = "已签到"
      } else if (s === "available") {
        cls = "warn"
        text = "未签到"
      } else if (s) {
        text = String(s)
      }
    }
    const st = el("td", "col-state")
    const stWrap = el("span", `st${cls ? " " + cls : ""}`)
    stWrap.title = acc.error || ""
    stWrap.append(el("span", `dot${cls ? " " + cls : ""}`), text)
    st.append(stWrap)
    tr.append(st)

    // 每日剩余
    const p = acc.points
    const daily = p ? fmtNum(p.daily) : null
    const limit = p ? fmtNum(p.dailyCheckIn?.amount) : null
    const tdDaily = el("td", "col-daily num")
    if (daily != null || limit != null) {
      tdDaily.append(daily ?? "—")
      if (limit != null) tdDaily.append(el("span", "dim", ` / ${limit}`))
    } else {
      tdDaily.append(el("span", "dim", "—"))
    }
    tr.append(tdDaily)

    // 永久
    const perm = p ? fmtNum(p.permanent) : null
    tr.append(el("td", "col-perm num", perm != null ? perm : "—"))

    // 操作
    const op = el("td", "col-op")
    if (v) {
      const b = el("button", "linkbtn", "重新打开")
      b.type = "button"
      b.title = "重新打开安全验证窗口"
      b.addEventListener("click", () => reopenWindow(acc.key))
      op.append(b)
    } else if (state.busy.has(acc.key)) {
      op.append(el("span", "done", "签到中…"))
    } else if (isClaimed(acc)) {
      op.append(el("span", "done", "已签到"))
    } else {
      const b = el("button", "linkbtn", "签到")
      b.type = "button"
      b.disabled = !acc.signedIn || state.batchBusy
      b.title = acc.signedIn ? "立即签到" : "账号登录已失效，请重新登录"
      b.addEventListener("click", () => checkOne(acc.key))
      op.append(b)
    }
    tr.append(op)
    return tr
  }

  function startPolling(key, token) {
    const v = state.verifications.get(key)
    if (!v) return
    const tick = async () => {
      const cur = state.verifications.get(key)
      if (!cur || cur.token !== token) return
      try {
        const s = await api("GET", "/api/session?token=" + encodeURIComponent(token))
        if (s.state === "success") {
          state.verifications.delete(key)
          setNotice("ok", s.message || `签到成功 +${s.credit ?? 0} 积分`)
          await loadAccounts()
          return
        }
        if (s.state === "failed" || s.state === "cancelled" || s.state === "unknown") {
          state.verifications.delete(key)
          setNotice("err", s.message || "安全验证未完成，请重试")
          render()
          return
        }
        if (s.state === "pending") {
          // 验证窗口被手动关掉时服务端会把 windowOpened 置 false：更新状态并允许「重新打开」
          const opened = Boolean(s.windowOpened)
          if (cur.windowOpened !== opened) {
            cur.windowOpened = opened
            if (!opened) setNotice("", "验证窗口已关闭但还没完成验证，可点「重新打开」，或重新签到。")
            render()
          }
        }
      } catch {
        // 服务暂时不可达：下一轮再试
      }
      cur.timer = setTimeout(tick, 1500)
    }
    v.timer = setTimeout(tick, 1200)
  }

  // 调一次签到接口并按结果更新状态；返回接口原始结果（失败抛错）
  async function runCheckin(key) {
    const acc = state.accounts.find((a) => a.key === key)
    const who = acc?.name || key
    const res = await api("POST", "/api/checkin", { key })
    if (res.status === "verification_required") {
      state.verifications.set(key, {
        token: res.token,
        verifyUrl: res.verifyUrl,
        windowOpened: Boolean(res.windowOpened),
        timer: null,
      })
      if (res.windowOpened) {
        setNotice("", res.message || "每日签到需要安全验证：已在独立窗口打开验证页，完成后会自动签到")
      } else {
        setNotice(
          "err",
          `${res.message || "每日签到需要安全验证，但验证窗口没能打开"}${res.verifyUrl ? "（验证页地址：" + res.verifyUrl + "）" : ""}`,
        )
      }
      startPolling(key, res.token)
    } else if (res.status === "claimed" || res.status === "done") {
      setNotice("ok", `${who}：${res.message || (res.status === "claimed" ? "签到成功" : "今日已签到")}`)
      await loadAccounts()
    } else {
      setNotice("err", `${who}：${res.message || res.status || "签到失败"}`)
    }
    return res
  }

  async function checkOne(key) {
    if (state.busy.has(key) || state.verifications.has(key)) return null
    state.busy.add(key)
    render()
    try {
      return await runCheckin(key)
    } catch (e) {
      const acc = state.accounts.find((a) => a.key === key)
      setNotice("err", `${acc?.name || key}：签到请求失败：${e?.message ?? e}`)
      return null
    } finally {
      state.busy.delete(key)
      render()
    }
  }

  // 一键签到：依次处理所有未签到账号（需验证的会起验证窗口，其余继续）
  async function doBatch() {
    if (state.batchBusy) return
    const list = pendingTargets()
    if (!list.length) return
    state.batchBusy = true
    setNotice("", `正在一键签到：共 ${list.length} 个未签到账号…`)
    render()
    let claimed = 0
    let done = 0
    let verify = 0
    let failed = 0
    let firstErr = ""
    for (const acc of list) {
      const res = await checkOne(acc.key)
      if (!res) {
        failed++
        if (!firstErr) firstErr = "请求失败"
        continue
      }
      if (res.status === "claimed") claimed++
      else if (res.status === "done") done++
      else if (res.status === "verification_required") verify++
      else {
        failed++
        if (!firstErr) firstErr = res.message || res.status || "失败"
      }
    }
    state.batchBusy = false
    const parts = []
    if (claimed) parts.push(`成功 ${claimed}`)
    if (done) parts.push(`已签到 ${done}`)
    if (verify) parts.push(`待验证 ${verify}（验证窗口已打开）`)
    if (failed) parts.push(`失败 ${failed}${firstErr ? `（${firstErr}）` : ""}`)
    setNotice(failed ? "err" : verify ? "" : "ok", `一键签到：${parts.join("，") || "没有需要处理的账号"}`)
    render()
  }

  async function reopenWindow(key) {
    const v = state.verifications.get(key)
    if (!v) return
    try {
      const res = await api("POST", "/api/reopen", { token: v.token })
      v.windowOpened = Boolean(res.windowOpened)
      if (res.verifyUrl) v.verifyUrl = res.verifyUrl
      if (res.ok) {
        setNotice("", "每日签到需要安全验证：已重新打开验证窗口，请完成验证。")
      } else {
        setNotice(
          "err",
          `验证窗口没能打开（${res.windowError || res.error || "未知原因"}）${res.verifyUrl ? "。验证页地址：" + res.verifyUrl : ""}`,
        )
      }
    } catch (e) {
      setNotice("err", `重新打开验证窗口失败：${e?.message ?? e}`)
    }
    render()
  }

  async function loadAccounts() {
    try {
      const res = await api("GET", "/api/accounts")
      state.accounts = Array.isArray(res.accounts) ? res.accounts : []
    } catch (e) {
      setNotice("err", `读取账号状态失败：${e?.message ?? e}`)
    }
    render()
  }

  refreshBtn.addEventListener("click", () => {
    refreshBtn.disabled = true
    loadAccounts().finally(() => {
      refreshBtn.disabled = false
    })
  })

  batchBtn.addEventListener("click", () => doBatch())

  if (isPanel) {
    // 内容高度变化（加载完成、出现提示行、出现验证状态等）时同步给父窗口
    window.addEventListener("resize", reportSize)
    if (typeof ResizeObserver === "function") new ResizeObserver(() => reportSize()).observe(document.body)
  }

  loadAccounts()
})()
