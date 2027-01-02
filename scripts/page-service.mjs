// 独立运行「Loomy 签到」页的本地服务（开发/调试用，不经过 magpie 也能在浏览器里打开界面）。
//   node scripts/page-service.mjs [--port 3488] [--config <magpie 配置目录>]
// 默认端口 3488，配置目录 ~/.config/magpie（读 plugin-auth.json 里的 loomy 账号）。
import { startService, DEFAULT_PORT } from "../src/page/server.mjs"

const args = process.argv.slice(2)
const take = (name) => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
const portArg = take("--port")
const raw = portArg === undefined ? DEFAULT_PORT : Number(portArg)
const port = Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : DEFAULT_PORT

const service = await startService({
  port,
  configDir: take("--config"),
  log: (level, message) => console.log(`[loomy-checkin] ${level}: ${message}`),
})
console.log(`[loomy-checkin] open ${service.url}`)
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    service.close().finally(() => process.exit(0))
  })
}
