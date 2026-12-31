// loomy-native.node 的 mark 算法纯 JS 复现（loomy 2.0.2 / win32-x64）
//
// 来源：2026-12-29 反汇编 Loomy.exe 安装目录的 resources/native/win32-x64/loomy-native.node
// （N-API C++ addon）。关键位置（RVA，imagebase 0x180000000）：
//   - napi_register_module_v1(0x4050) 注册 mark 回调 → 0x2e70，hasMark 回调 → 0x2530
//   - mark 回调校验 6 个参数后：
//       mask = buildMask()                                  // 0x338f..0x342c，32 字节
//       k1   = HMAC-SHA256(key=mask, data=sessionHash)      // 0x343e 调用 0x2860（HMAC-SHA256）
//       k2   = HMAC-SHA256(key=k1,   data=message)          // 0x346c
//       mark = hex(k2[0..4])                                // 0x348d..0x3548
//   - message = "lm1\n" + minute + "\n" + METHOD + "\n" + PATH + "\n" + digest + "\n" + b
//     （0x32ec 写入 "lm1\n" 四个字节 6c 6d 31 0a，随后依次拼分钟十进制、方法、路径、digest、b）
//   - buildMask 读取 .rdata 的两张 32 字节表（0x1e5e8 / 0x1e5c8）与置换表（0x1e608 = [1,2,0,3]），
//     用固定 32 位 LCG 生成第三份字节后异或。
//
// 校验结果（2026-12-29）：用 Loomy.exe (ELECTRON_RUN_AS_NODE=1) 调 native.mark 采 16 组随机向量
// + 4 组边界向量（minute=0 / 2^40-1、digest="-" 等），本实现逐条一致。
// 参数校验与 native 一致，非法输入返回 null。

import { createHmac } from "node:crypto"

// .rdata 0x1e5e8（32 字节）
const K1 = Buffer.from("3a821101cc2e1ce2664afa50ddf3b7ed614683810097de0c0ee49fd2b1882d96", "hex")
// .rdata 0x1e5c8（32 字节）
const K2 = Buffer.from("680c57f3e251377c290486fa69b0d1232e419ae8fbd7242e7eb51bdf79839d22", "hex")
// .rdata 0x1e608（4 字节，取低 2 位作为 8 字节块的下标）
const PERM = [1, 2, 0, 3]

const MASK = (() => {
  const out = Buffer.alloc(32)
  let ebx = 0
  for (let i = 0; i < 4; i++) {
    let r11 = 0
    for (let j = 0; j < 8; j++) {
      const idx = i * 8 + j
      const eax = (ebx - r11 + 0x543e5724) >>> 0
      const ecx = (eax ^ (eax >>> 15)) >>> 0
      const r8 = (Math.imul(ecx, 0x19660d) + 0x3c6ef35f) >>> 0
      out[(PERM[i] & 3) * 8 + j] = K1[idx] ^ K2[idx] ^ ((r8 >>> 24) & 0xff)
      r11 = (r11 + 0xfa694c03) >>> 0
    }
    ebx = (ebx + 0x2cb59fe8) >>> 0
  }
  return out
})()

/** 32 字节固定 mask（= native 内部的派生 key），导出仅供测试/排查 */
export function markMask() {
  return Buffer.from(MASK)
}

function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest()
}

function validHex(s, len) {
  return typeof s === "string" && s.length === len && /^[0-9a-f]+$/.test(s)
}

/** 与 native mark 回调相同的输入校验 */
export function validMarkInputs({ minute, method, path, digest, b, sessionHash }) {
  if (!Number.isInteger(minute) || minute < 0 || minute >= 2 ** 40) return false
  if (typeof method !== "string" || !/^[A-Z]{1,17}$/.test(method)) return false
  if (typeof path !== "string" || path.length < 5 || path.length > 0x801 || !path.startsWith("/api/")) return false
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i)
    if (c < 0x21 || c > 0x7e) return false
  }
  if (digest !== "-" && !validHex(digest, 32)) return false
  if (!validHex(b, 8)) return false
  if (!validHex(sessionHash, 64)) return false
  return true
}

/**
 * 纯 JS 计算 mark（8 位小写 hex）；输入非法返回 null。
 * @param {{minute:number, method:string, path:string, digest:string, b:string, sessionHash:string}} input
 */
export function computeMark(input) {
  if (!validMarkInputs(input)) return null
  const { minute, method, path, digest, b, sessionHash } = input
  const k1 = hmac(MASK, Buffer.from(sessionHash, "utf8"))
  const msg = `lm1\n${minute}\n${method}\n${path}\n${digest}\n${b}`
  const k2 = hmac(k1, Buffer.from(msg, "utf8"))
  return k2.subarray(0, 4).toString("hex")
}
