import test from "node:test"
import assert from "node:assert/strict"
import { parseRewardChallenge, materialsOf, needsRewardVerification, beijingDate } from "../src/loomy/points.mjs"

test("parseRewardChallenge：顶层字段（实测形态）+ 毫秒 expiresAt", () => {
  const c = parseRewardChallenge({ code: "FREE_REWARD_VERIFICATION_REQUIRED", verificationId: "v1", captchaId: "c1", expiresAt: 1798892503171 })
  assert.deepEqual(c, { verificationId: "v1", captchaId: "c1", expiresAt: 1798892503171 })
})

test("parseRewardChallenge：details 嵌套 + 秒级 expiresAt 换算成毫秒 + ISO 时间", () => {
  assert.deepEqual(parseRewardChallenge({ details: { verificationId: "v2", captchaId: "c2", expiresAt: 1798892503 } }), {
    verificationId: "v2",
    captchaId: "c2",
    expiresAt: 1798892503000,
  })
  const iso = parseRewardChallenge({ verificationId: "v3", captchaId: "c3", expiresAt: "2027-01-02T12:00:00.000Z" })
  assert.equal(iso.expiresAt, Date.parse("2027-01-02T12:00:00.000Z"))
  // 缺字段 / 非对象 → null
  assert.equal(parseRewardChallenge({ verificationId: "v" }), null)
  assert.equal(parseRewardChallenge(null), null)
  assert.equal(parseRewardChallenge({ verificationId: 1, captchaId: "c" }), null)
})

test("needsRewardVerification：业务码 / verificationId / captchaId / details 任一命中", () => {
  assert.equal(needsRewardVerification({ code: "FREE_REWARD_VERIFICATION_REQUIRED" }), true)
  assert.equal(needsRewardVerification({ verificationId: "v" }), true)
  assert.equal(needsRewardVerification({ captchaId: "c" }), true)
  assert.equal(needsRewardVerification({ details: { captchaId: "c" } }), true)
  assert.equal(needsRewardVerification({ code: "FREE_REWARD_REJECTED" }), false)
  assert.equal(needsRewardVerification(null), false)
})

test("materialsOf：归一化数字 gen_time、必填校验、拒绝数组与缺字段", () => {
  assert.deepEqual(materialsOf({ verificationId: "v", lot_number: "l", captcha_output: "o", pass_token: "p", gen_time: 1798892503 }), {
    verificationId: "v",
    lot_number: "l",
    captcha_output: "o",
    pass_token: "p",
    gen_time: "1798892503",
  })
  assert.equal(materialsOf({ verificationId: "v", lot_number: "l", captcha_output: "o", pass_token: "p" }), null)
  assert.equal(materialsOf({ verificationId: "", lot_number: "l", captcha_output: "o", pass_token: "p", gen_time: "1" }), null)
  assert.equal(materialsOf([]), null)
  assert.equal(materialsOf(null), null)
})

test("beijingDate：按 UTC+8 切日（UTC 16:00 之后是北京次日）", () => {
  assert.equal(beijingDate(Date.parse("2027-01-01T15:59:59Z")), "2027-01-01")
  assert.equal(beijingDate(Date.parse("2027-01-01T16:00:00Z")), "2027-01-02")
})
