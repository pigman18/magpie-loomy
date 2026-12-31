// 纯 JS mark 与本地 loomy-native.node 的随机向量对拍（仅本机有 Loomy 客户端时可用）
//
//   node scripts/verify-mark-native.mjs [--count 16]
//
// 通过 Loomy.exe (ELECTRON_RUN_AS_NODE=1) 调 native.mark 采向量，与 src/loomy/mark-algo.mjs
// 的 computeMark 逐条比较；不一致时退出码 1。

import { randomBytes, randomInt } from "node:crypto"
import { execFileSync } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveLoomyInstall } from "../src/loomy/client.mjs"
import { computeMark } from "../src/loomy/mark-algo.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const countArg = process.argv.indexOf("--count")
const count = countArg > 0 ? Number(process.argv[countArg + 1]) || 16 : 16
const install = resolveLoomyInstall({ fresh: true })
if (!install?.exe || !install?.native) {
  console.error("没找到本机 Loomy 客户端（Loomy.exe / loomy-native.node），无法对拍")
  process.exit(2)
}

const hex = (n) => randomBytes(n).toString("hex")
const methods = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]
const paths = ["/api/v1/chat/completions", "/api/v1/images/generations", "/api/v1/desktop/models", "/api/v1/models", "/api/x"]
const vecs = []
for (let i = 0; i < count; i++) {
  vecs.push({
    minute: i === 0 ? 0 : i === 1 ? 2 ** 40 - 1 : randomInt(0, 2 ** 40),
    method: i === 2 ? "GET" : methods[randomInt(0, methods.length)],
    path: i === 3 ? "/api/v1/desktop/models" : paths[randomInt(0, paths.length)],
    digest: i % 5 === 0 ? "-" : hex(16),
    b: hex(4),
    sessionHash: hex(32),
  })
}

const lines = vecs.map((v) => JSON.stringify({ op: "mark", appVersion: install.version || "2.0.2", ...v })).join("\n") + "\n"
const helper = join(root, "src", "loomy", "mark-helper.cjs")
const out = execFileSync(install.exe, [helper, install.native], {
  input: lines,
  encoding: "utf8",
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  timeout: 30_000,
})
const results = out
  .trim()
  .split(/\r?\n/)
  .map((l) => JSON.parse(l))

let ok = 0
for (let i = 0; i < vecs.length; i++) {
  const expect = results[i]?.mark
  const got = computeMark(vecs[i])
  if (expect && expect === got) ok++
  else console.error("MISMATCH", JSON.stringify(vecs[i]), "native", expect, "js", got)
}
console.log(JSON.stringify({ vectors: vecs.length, matched: ok }))
process.exit(ok === vecs.length ? 0 : 1)
