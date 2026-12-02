// tests/probe-stop-levers.test.mjs —— 杠杆脚本的形状与判定（不联网）
//
// 关键是要锁住「tool_choice=required 那一档必须与基线同形」——
// 它是用来证否 PR #6 核心机制的诊断档，如果它悄悄改了别的变量，结论就不成立。

import test from "node:test"
import assert from "node:assert/strict"

import { LEVERS, NARRATE_SYSTEM, isEarlyStop } from "../scripts/probe-stop-levers.mjs"

test("NARRATE_SYSTEM：必须是「先叙述再动手」的措辞（触发面）", () => {
  assert.match(NARRATE_SYSTEM, /Before each tool call, write one short sentence/i)
  assert.equal(/Emit tool calls when action is needed/.test(NARRATE_SYSTEM), false, "不许带抑制旁白的措辞")
})

test("杠杆表齐全，每个都有 label 与 build", () => {
  for (const [key, lever] of Object.entries(LEVERS)) {
    assert.equal(typeof lever.label, "string", `${key} 缺 label`)
    assert.ok(lever.label.length > 0)
    assert.equal(typeof lever.build, "function", `${key} 缺 build`)
  }
  for (const k of ["base", "temp0", "nudge", "softer", "tc", "one"]) {
    assert.ok(LEVERS[k], `缺少杠杆 ${k}`)
  }
})

test("tc 档唯一差异是 tool_choice：其余字段必须与 base 完全一致", () => {
  const base = LEVERS.base.build("do it")
  const tc = LEVERS.tc.build("do it")
  assert.equal(tc.toolChoice, "required")
  assert.equal(base.toolChoice, undefined, "base 不该设 tool_choice（交给默认 auto）")
  // messages 必须逐字相同 —— 否则「required 也挡不住」这个结论就不可归因
  assert.deepEqual(tc.messages, base.messages)
  assert.equal(tc.tools, undefined, "tc 档不许改 tools")
  assert.equal(tc.temperature, undefined, "tc 档不许改 temperature")
})

test("temp0 档只改 temperature", () => {
  const base = LEVERS.base.build("x")
  const t = LEVERS.temp0.build("x")
  assert.equal(t.temperature, 0)
  assert.deepEqual(t.messages, base.messages)
})

test("one 档只留一个工具，且仍是有 tools 的请求", () => {
  const one = LEVERS.one.build("x")
  assert.equal(one.tools.length, 1)
  assert.equal(one.tools[0].function.name, "read_file")
  assert.deepEqual(one.messages, LEVERS.base.build("x").messages)
})

test("nudge 档在末尾追加了一轮 assistant+user，但不改 system", () => {
  const n = LEVERS.nudge.build("x")
  assert.equal(n.messages.length, 4)
  assert.equal(n.messages[n.messages.length - 1].role, "user")
  const base = LEVERS.base.build("x")
  assert.equal(n.messages[0].content, base.messages[0].content, "system 必须与基线一致")
})

test("softer 档把「必须」改成「可以」，其余不变", () => {
  const s = LEVERS.softer.build("x")
  assert.match(s.messages[0].content, /You may briefly describe/)
  assert.equal(/write one short sentence/.test(s.messages[0].content), false)
})

test("isEarlyStop：0 工具 + stop/缺失 才算", () => {
  assert.equal(isEarlyStop({ finish: "stop", tools: 0 }), true)
  assert.equal(isEarlyStop({ finish: null, tools: 0 }), true)
  assert.equal(isEarlyStop({ finish: "tool_calls", tools: 1 }), false)
  assert.equal(isEarlyStop({ finish: "length", tools: 0 }), false)
  assert.equal(isEarlyStop({ err: "HTTP 502", finish: "stop", tools: 0 }), false)
})
