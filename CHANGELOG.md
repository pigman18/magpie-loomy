# Changelog

## 0.3.3 — 2026-12-29

**去除运行时对 Loomy 本地文件/客户端的依赖（浏览器登录与设备证据保留）**

- 新增 `src/loomy/device-id.mjs`：`X-Loomy-Device-ID` 由插件自己生成 `desktop-<uuid>` 并持久化到 `~/.config/magpie/loomy-device-id`（首次若存在旧 `~/.loomy/device-id` 则沿用）；实测全新随机 device-id 发 `chat/completions` 返回 200。
- 移除「从本机 Loomy 客户端导入」「手动粘贴 session」登录方式与 `memory.mjs` 进程内存扫描；登录方式只剩网页登录（隔离浏览器）。`device-token.mjs` 不再回落客户端内存令牌。
- `protocol.mjs` / `web.mjs` / `device-token.mjs` 不再读取安装目录、`loomy-build.json`、`loomy-native.node`；客户端版本用常量 `CLIENT_FALLBACK_VERSION`（2.0.2）。
- 新增 `src/loomy/errors.mjs` 共享 `ClientUnavailableError`；`client.mjs` / `memory.mjs` / `mark-helper.cjs` 仅保留作 native 基线对拍，运行时不再调用。
- `scripts/smoke.mjs` 改为读取 `plugin-auth.json` 里已登录的 loomy 网页账号。

## 0.3.2 — 2026-12-29

**逆向：`loomy-native.node` 的 mark 算法改为纯 JS**

- 反汇编 Loomy 2.0.2 `resources/native/win32-x64/loomy-native.node`（N-API addon），还原 `mark(minute, method, path, digest, b, sessionHash)`：内嵌 mask（两张 32 字节表 + 4 字节置换表 + 固定 LCG）→ `HMAC-SHA256(mask, sessionHash)` → `HMAC-SHA256(上一步, "lm1\n<minute>\n<METHOD>\n<PATH>\n<digest>\n<b>")` → 取前 4 字节 hex。
- 新增 `src/loomy/mark-algo.mjs`（纯 JS，输入校验与 native 一致）；默认请求签名走纯 JS，不再需要 `Loomy.exe` / `loomy-native.node`。
- `runNativeMark` 保留为基线；新增 `scripts/verify-mark-native.mjs` 与 native 随机对拍（实测 40/40 一致），测试里加入 4 组 native 固定向量。
- 实测：把 `LOOMY_EXE` 指向不存在的路径后，用纯 JS mark 发真实 `chat/completions` 请求返回 200。

## 0.3.1 — 2026-12-29

**优化（设备令牌持久化 + 提前续期，修复宿主重启后首字慢）**

- 网页登录账号的 `X-Loomy-Device-Token` 现在持久化到 `~/.config/magpie/loomy-device-token.json`（按网站会话哈希分账号、原子写、0600，可用 `LOOMY_DEVICE_TOKEN_FILE` 覆盖）。插件宿主重启或令牌尚未过期时直接读缓存，不再重新跑浏览器设备证据。
- 提前续期：剩余寿命低于 5 分钟时，本次请求先用旧令牌发出，后台异步续期并写盘（stale-while-revalidate）；只有剩余不足 30 秒/已过期才同步等待续期。
- 网页登录成功后立即把拿到的令牌落盘；若登录时未拿到，则后台预热一次，避免第一次对话等设备证据（实测续期约 7.4 秒，读缓存约 2 毫秒）。
- 额度查询（usage）与签到时顺带预热设备令牌（不阻塞钩子返回），magpie 周期性刷新额度即可保持令牌新鲜。
- 多 host 进程共享缓存：写前合并磁盘条目，避免互相覆盖；上游 401/403 时清掉对应账号的缓存条目。

## 0.3.0 — 2026-12-24

**修复（签到改用 2.0 新接口 + 积分钱包改用 points-summary）**

- 每日签到改用 Loomy 2.0 客户端的新接口：先 `GET /api/workspace/auth/points-summary` 看 `dailyCheckIn.status`，为 `available` 时 `POST /api/workspace/points/daily-check-in {businessDate:"YYYY-MM-DD"}` 领取（返回 `status:"claimed"`、`amount:5000`），已签到直接返回 `done`；两个接口只要 `Authorization: Bearer` + `token` 头（model session），不需要网站会话 cookie。
- 旧接口 `loomyad /api/v1/points/first-login` 已失效：返回成功但 `dailyCheckIn` 仍是 `available`、每日积分不会到账，插件不再调用它。
- 积分钱包（usage）改读 `points-summary` 的 `permanent` / `daily` / `dailyCheckIn`：未签到时显示「今日未签到（0/5000）」，不再虚报每日 5000 已用/剩余；已签到时按 `amount - daily` 计算已用。
- 签到遇到人机验证（`FREE_REWARD_VERIFICATION_REQUIRED`）时明确提示失败原因，不伪造成功。

## 0.2.3 — 2026-12-23

- 网页登录后调用 `/api/workspace/auth/profile` 获取账号昵称与头像：账号显示名改用昵称（拿不到才回落到「Loomy 网页 ···xxxx」），并写入 metadata.nickname/headpic 与 avatar

## 0.2.2 — 2026-12-23

- 网页登录改为**隔离浏览器 + 自动完成**：参考 magpie-marvis 的 `openIsolatedLogin`，插件自己起一次性 Chromium（temp profile、独立 Cookie，不碰日常浏览器），从 CDP 捕获登录接口响应里的 `loomy-desktop://auth/callback?...` 后自动换取网站会话 / 设备令牌 / model session；用户无需复制/粘贴，也避免默认浏览器已有 Cookie 导致的「此登录请求已在其他浏览器打开」
- 移除「短信验证码登录」入口（方法列表：网页登录（隔离浏览器，自动完成）、从本机 Loomy 客户端导入、手动粘贴 session）

## 0.2.0 — 2026-12-23

- 新增登录方式「网页登录（默认浏览器，自动更新设备资料）」：默认浏览器打开 `loomy.xunfei.cn` 官网登录页（微信扫码 / 手机验证码），页面自动完成腾讯 TDID 设备证据；用户复制 `loomy-desktop://auth/callback?...` 令牌粘贴回来，插件换出网站会话 `loomy_web_session`、`X-Loomy-Device-Token` 与 model session
- 新增 `src/loomy/web.mjs` / `src/loomy/device-token.mjs`：网页登录账号的 `X-Loomy-Device-Token` 约 28 分钟过期后，自动用网站会话 + 无头 Edge/Chrome（没有则回落默认浏览器）跑 `auth/desktop/device-evidence` 页面续期，不再要求 Loomy 客户端进程运行
- `X-Loomy-Device-ID` 与 `traceparent` 的 native mark 仍来自本机安装的 Loomy 客户端（`~/.loomy/device-id` 与 `loomy-native.node`）
- 修复：加载时把 Loomy 域名加入 `NO_PROXY`/`no_proxy`，避免宿主代理导致上游静默降级（0.1.0 之后的修复并入本版）

## 0.1.0 — 2026-12-23

- 首个版本：fork 自官方 `@magpie-community/opencode-loomy-auth` 0.1.14，复用登录/模型目录/积分/签到/请求体适配/错误映射逻辑
- 发包改为 Loomy 2.0.2 客户端形状：`X-Loomy-Device-Token`、`X-Loomy-Risk-Authorized: true`、`loomy-native.node` 签名的 `traceparent`、`ChatId/TurnId/MsgId/X-Loomy-Request-Id`
- 要求本机安装并运行 Loomy 客户端：`src/loomy/client.mjs` 发现安装目录/版本/native/device-id，`src/loomy/memory.mjs` 只读扫描客户端内存读取 model session 与设备令牌
- 新增登录方式「从本机 Loomy 客户端导入」；保留短信验证码登录与手动粘贴 session
- 静态模型表更新为 2026-12-23 客户端目录（`deepseek-v4.1-flash-1214` 等 12 个模型）
- 新版 Loomy 图标（取自客户端 2.0.2 资源）
- 修复：加载时把 Loomy 域名加入 `NO_PROXY`/`no_proxy`，避免宿主进程的 `HTTP(S)_PROXY`（v2ray 等）导致上游把 `deepseek-v4.1-flash-1214` 静默降级到纯文本模型（实测经代理出口 prompt_tokens 62/图片被忽略，直连 241/识别正确）
