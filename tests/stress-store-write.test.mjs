// tests/stress-store-write.test.mjs —— 压测脚本的判定逻辑（不真起进程）
//
// 压测脚本自己的判据必须被测死：否则它可能对着一次真实丢写报「通过」。
// 2026-12-03 就发生过一次 —— 旧版压测没查 writeJson 的返回值
// （它失败只返回 false、不抛），于是 0% 丢失的假象持续了一轮。

import test from "node:test"
import assert from "node:assert/strict"

import { judgeStress } from "../scripts/stress-store-write.mjs"

const clean = {
  badExits: [],
  writeFail: 0,
  badReads: 0,
  emptyReads: 0,
  finalOk: true,
  tmpCount: 0,
}

test("judgeStress：全指标干净 → 通过", () => {
  assert.equal(judgeStress(clean).ok, true)
})

test("judgeStress：有丢写 → 不通过（这是核心指标）", () => {
  const v = judgeStress({ ...clean, writeFail: 1 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /1 次 writeJson 返回 false/)
})

test("judgeStress：中途读到半截 JSON → 不通过", () => {
  const v = judgeStress({ ...clean, badReads: 2 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /半截 JSON/)
})

test("judgeStress：中途读到空文件 → 不通过", () => {
  const v = judgeStress({ ...clean, emptyReads: 1 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /空文件/)
})

test("judgeStress：最终文件损坏 → 不通过", () => {
  const v = judgeStress({ ...clean, finalOk: false })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /最终文件不完整/)
})

test("judgeStress：残留 tmp → 不通过", () => {
  const v = judgeStress({ ...clean, tmpCount: 3 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /残留 3 个 \.tmp/)
})

test("judgeStress：进程非正常退出 → 不通过", () => {
  const v = judgeStress({ ...clean, badExits: [{ id: 0, code: 1 }] })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /非正常退出/)
})

test("judgeStress：多个问题同时出现时全部列出（不掩盖）", () => {
  const v = judgeStress({ ...clean, writeFail: 2, badReads: 1, finalOk: false })
  assert.equal(v.ok, false)
  assert.equal(v.reasons.length, 3, `应列出 3 条，实际：${v.reasons.join(" / ")}`)
})
