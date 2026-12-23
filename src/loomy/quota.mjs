// 积分窗口换算（复用自 @magpie-community/opencode-loomy-auth，MIT）

export const beijingMidnight = () => Math.floor((Date.now() + 8 * 3600e3) / 86400e3) * 86400e3 + 86400e3 - 8 * 3600e3

// 账号总积分窗口：每日钱包（已花/上限）+ 永久余额；每日积分北京时间零点重置，路由优先花每日积分。
export function totalOf(dailyWallet, dailyLeft, permanent) {
  if (dailyLeft == null && permanent == null) return null
  const spent = dailyWallet?.amount ?? 0
  const left = Math.max(0, dailyLeft ?? 0) + Math.max(0, permanent ?? 0)
  const limit = spent + left
  const w = {
    name: "积分合计",
    used: limit > 0 ? (100 * spent) / limit : 100,
    display: `${left} credits left`,
    amount: spent,
    limit,
    unit: "credits",
  }
  if (dailyWallet) {
    if (dailyLeft > 0 || left === 0) {
      w.resetsAt = beijingMidnight()
      if (dailyWallet.span) w.span = dailyWallet.span
    }
    if (dailyLeft > 0) Object.assign(w, { runsOutAt: w.resetsAt, runsOut: dailyLeft })
  }
  return w
}
