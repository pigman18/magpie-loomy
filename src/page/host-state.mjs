// 共享状态：正在运行的「Loomy 签到」页服务实例。
//
// auth.action（用量卡上的「去验证签到」按钮）在插件宿主进程里执行，通过这里拿到
// 页面服务实例，复用同一套签到 / 隔离验证窗口流程。由 index.mjs 的
// LoomyCheckinPageService 启动成功后写入，启动失败时清空。

let current = null

export function setRunningPageService(service) {
  current = service || null
}

export function getRunningPageService() {
  return current
}
