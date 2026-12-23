# NOTICE

## @magpie-community/opencode-loomy-auth（官方 Loomy 插件）

- 来源：https://github.com/magpie-community/plugins/tree/main/packages/loomy（MIT；Copyright (c) 2026 magpie-community contributors）
- 吸收内容（本项目 `src/loomy/gateway.mjs`、`src/loomy/chat.mjs`、`src/loomy/quota.mjs`、`src/hooks/usage.mjs`、`src/hooks/models.mjs`、`src/hooks/config.mjs` 与登录/拖拽适配）：
  账号域 HMAC-SHA1 短信登录、手动粘贴 session、`/api/v1/models` 目录映射、积分双钱包与每日签到、
  `foldReasoning` / 图片标记改写、业务码错误映射（`businessRefusal` / `deniedStatus` / `retryableRefusal`）、`totalOf` 积分合计。
  请求发送部分已替换为本机 Loomy 客户端形状（`src/loomy/protocol.mjs`、`src/loomy/mark.mjs`、`src/loomy/memory.mjs`、`src/loomy/mark-helper.cjs`）。
- 该插件本身移植自 aimod-cc/agent2api（MIT）的 `providers/loomy`。

## 工程模式

- 插件结构、`auth.methods` 的 `opened: true` 写法、进程内存只读扫描（`ReadProcessMemory` + 临时 C#/PowerShell）参考
  `pigman18/magpie-marvis`（MIT）。

## 图标

- `icon.png` 由本机 Loomy 2.0.2 客户端 `resources/icons/loomy-macos.png` 缩放为 256×256 生成；版权归 Loomy 客户端所有，仅用于标识该服务。
