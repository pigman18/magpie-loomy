// 「Loomy 签到」页界面逻辑（由本地服务托管；沙盒里 Origin: null，用注入口令调 /api/*）
(() => {
  const KEY = document.querySelector('meta[name="loomy-checkin-key"]')?.content || ""
  const params = new URLSearchParams(location.search)
  if (params.get("theme") === "dark") document.documentElement.dataset.theme = "dark"
  // panel=1：内嵌在供应商编辑器里（magpie.panels provider 槽位）。紧凑布局、透明底、向父窗口回报高度；
  // 面板是用来快速处理未签到账号的，默认开启「只看未签到」。
  const isPanel = params.get("panel") === "1"
  if (isPanel) document.documentElement.dataset.panel = "1"

  const accountsEl = document.getElementById("accounts")
  const globalError = document.getElementById("global-error")
  const refreshBtn = document.getElementById("refresh")
  const onlyUnclaimedBtn = document.getElementById("only-unclaimed")

  const state = {
    accounts: [],
    onlyUnclaimed: isPanel, // 「只看未签到」筛选（面板默认开启）
    busy: new Set(), // 正在请求签到的账号 key
    results: new Map(), // key -> { tone: "ok"|"err"|"", text }
    verifications: new Map(), // key -> { token, verifyUrl, windowOpened, message, timer }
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

  const fmtTime = (iso) => {
    if (!iso) return ""
    const d = new Date(iso)
    if (!Number.isFinite(d.getTime())) return ""
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
  }

  const fmtNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v.toLocaleString("zh-CN") : "—")

  function badgeFor(acc) {
    if (!acc.signedIn) return { text: "未登录 / 登录失效", cls: "badge err" }
    if (acc.error) return { text: "查询失败", cls: "badge err" }
    const st = acc.points?.dailyCheckIn?.status
    if (st === "claimed") return { text: "今日已签到", cls: "badge ok" }
    if (st === "available") return { text: "今日未签到", cls: "badge warn" }
    if (st) return { text: `状态 ${st}`, cls: "badge" }
    return { text: "状态未知", cls: "badge muted" }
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

  function render() {
    accountsEl.replaceChildren()
    if (!state.accounts.length) {
      accountsEl.append(el("p", "loading", "没有找到 Loomy 账号。请先在 magpie 的设置 → 供应商 → 讯飞 Loomy 里登录。"))
      reportSize()
      return
    }
    const unclaimedCount = state.accounts.filter((a) => !isClaimed(a)).length
    onlyUnclaimedBtn.textContent = `只看未签到（${unclaimedCount}）`
    onlyUnclaimedBtn.classList.toggle("active", state.onlyUnclaimed)
    onlyUnclaimedBtn.setAttribute("aria-pressed", state.onlyUnclaimed ? "true" : "false")

    let list = state.accounts
    if (state.onlyUnclaimed) {
      // 已签到的隐藏；但本次操作中刚有结果/正在验证/正在签到的账号保留，别让提示消失
      list = state.accounts.filter(
        (a) => !isClaimed(a) || state.results.has(a.key) || state.verifications.has(a.key) || state.busy.has(a.key),
      )
      if (!list.length) {
        accountsEl.append(el("p", "loading", "今天所有账号都已签到。"))
        reportSize()
        return
      }
    }
    for (const acc of list) accountsEl.append(renderAccount(acc))
    reportSize()
  }

  function renderAccount(acc) {
    const card = el("section", "card")
    const head = el("div", "card-head")
    const left = el("div")
    left.append(el("div", "name", acc.name || acc.key))
    const metaBits = []
    if (acc.accountId && acc.accountId !== acc.name) metaBits.push(`账号 ${acc.accountId}`)
    if (acc.signedIn && acc.expiresAt) metaBits.push(`登录有效期至 ${fmtTime(acc.expiresAt)}`)
    if (metaBits.length) left.append(el("div", "meta", metaBits.join(" · ")))
    const badge = badgeFor(acc)
    head.append(left, el("span", badge.cls, badge.text))
    card.append(head)

    if (acc.points) {
      const stats = el("div", "stats")
      const add = (label, value) => {
        const s = el("span", "", `${label}`)
        s.append(el("b", "", value))
        stats.append(s)
      }
      add("永久积分", fmtNum(acc.points.permanent))
      add("每日剩余", fmtNum(acc.points.daily))
      if (acc.points.dailyCheckIn?.amount != null) add("每日签到额度", fmtNum(acc.points.dailyCheckIn.amount))
      card.append(stats)
    }
    if (acc.error) card.append(el("div", "msg err", acc.error))
    // 实时状态已是已签到时，旧的 failed/captcha 记录（magpie 还没到下轮刷新）不再展示，避免同卡片自相矛盾
    const staleRecord = acc.points?.dailyCheckIn?.status === "claimed" && acc.last && !["done", "claimed"].includes(acc.last.outcome)
    if (acc.last && acc.last.day && !staleRecord) {
      const bits = [acc.last.day, acc.last.outcome || ""].filter(Boolean).join(" · ")
      card.append(el("div", "meta", `magpie 签到记录：${bits}${acc.last.msg ? " · " + acc.last.msg : ""}`))
    }

    const v = state.verifications.get(acc.key)
    const res = state.results.get(acc.key)
    const claimed = acc.points?.dailyCheckIn?.status === "claimed"
    const busy = state.busy.has(acc.key)

    if (!v) {
      const row = el("div", "row")
      const btn = el("button", "btn primary", busy ? "签到中…" : "立即签到")
      btn.type = "button"
      btn.disabled = busy || claimed || !acc.signedIn
      btn.addEventListener("click", () => doCheckin(acc.key))
      row.append(btn)
      card.append(row)
    } else {
      const box = el("div", "verify")
      box.append(el("p", "", v.message || "每日签到需要安全验证。"))
      const row = el("div", "row")
      const reopen = el("button", "btn small", "重新打开验证窗口")
      reopen.type = "button"
      reopen.addEventListener("click", () => reopenWindow(acc.key))
      row.append(reopen, el("span", "meta", v.windowOpened ? "验证窗口已打开，请在那里完成验证…" : "验证窗口未打开：可复制下面的地址到浏览器打开"))
      box.append(row)
      if (v.verifyUrl) {
        const input = el("input", "url")
        input.readOnly = true
        input.value = v.verifyUrl
        input.setAttribute("aria-label", "验证页地址")
        input.addEventListener("focus", () => input.select())
        box.append(input)
        box.append(el("p", "meta", "验证页只对本机开放、用一次性口令；在此地址完成极验后会自动签到并关窗。"))
      }
      card.append(box)
    }

    if (res) card.append(el("div", `msg ${res.tone || ""}`, res.text))
    return card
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
          state.results.set(key, { tone: "ok", text: s.message || `签到成功 +${s.credit ?? 0} 积分` })
          await loadAccounts()
          return
        }
        if (s.state === "failed" || s.state === "cancelled" || s.state === "unknown") {
          state.verifications.delete(key)
          state.results.set(key, { tone: "err", text: s.message || "安全验证未完成，请重试" })
          render()
          return
        }
        if (s.state === "pending") {
          // 验证窗口被手动关掉时服务端会把 windowOpened 置 false：更新提示并给出重开按钮
          const opened = Boolean(s.windowOpened)
          if (cur.windowOpened !== opened) {
            cur.windowOpened = opened
            if (!opened) cur.message = "验证窗口已关闭但还没完成验证。可点「重新打开验证窗口」，或重新点击签到。"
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

  async function doCheckin(key) {
    if (state.busy.has(key)) return
    state.busy.add(key)
    state.results.delete(key)
    render()
    try {
      const res = await api("POST", "/api/checkin", { key })
      if (res.status === "verification_required") {
        state.verifications.set(key, {
          token: res.token,
          verifyUrl: res.verifyUrl,
          windowOpened: Boolean(res.windowOpened),
          message: res.message || "每日签到需要安全验证。",
          timer: null,
        })
        startPolling(key, res.token)
      } else {
        const tone = res.status === "claimed" || res.status === "done" ? "ok" : "err"
        state.results.set(key, { tone, text: res.message || res.status })
        if (res.status === "claimed" || res.status === "done") {
          state.busy.delete(key)
          render()
          await loadAccounts()
          return
        }
      }
    } catch (e) {
      state.results.set(key, { tone: "err", text: `签到请求失败：${e?.message ?? e}` })
    } finally {
      state.busy.delete(key)
      render()
    }
  }

  async function reopenWindow(key) {
    const v = state.verifications.get(key)
    if (!v) return
    try {
      const res = await api("POST", "/api/reopen", { token: v.token })
      v.windowOpened = Boolean(res.windowOpened)
      if (res.verifyUrl) v.verifyUrl = res.verifyUrl
      v.message = res.ok
        ? "每日签到需要安全验证：已重新打开验证窗口，请完成验证。"
        : `验证窗口没能打开（${res.windowError || res.error || "未知原因"}）。请复制下面的地址到浏览器打开。`
    } catch (e) {
      v.message = `重新打开验证窗口失败：${e?.message ?? e}`
    }
    render()
  }

  async function loadAccounts() {
    try {
      const res = await api("GET", "/api/accounts")
      state.accounts = Array.isArray(res.accounts) ? res.accounts : []
      globalError.hidden = true
    } catch (e) {
      globalError.textContent = `读取账号状态失败：${e?.message ?? e}`
      globalError.hidden = false
    }
    render()
  }

  refreshBtn.addEventListener("click", () => {
    refreshBtn.disabled = true
    loadAccounts().finally(() => {
      refreshBtn.disabled = false
    })
  })

  onlyUnclaimedBtn.addEventListener("click", () => {
    state.onlyUnclaimed = !state.onlyUnclaimed
    render()
  })

  if (isPanel) {
    // 内容高度变化（加载完成、展开验证框、字号变化等）时同步给父窗口
    window.addEventListener("resize", reportSize)
    if (typeof ResizeObserver === "function") new ResizeObserver(() => reportSize()).observe(document.body)
  }

  loadAccounts()
})()
