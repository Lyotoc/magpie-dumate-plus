// tests/probe-stop-levers.test.mjs —— 杠杆脚本的形状与判定（不联网）
//
// 关键是要锁住「tool_choice=required 那一档必须与基线同形」——
// 它是用来证否 PR #6 核心机制的诊断档，如果它悄悄改了别的变量，结论就不成立。

import test from "node:test"
import assert from "node:assert/strict"

import { LEVERS, NARRATE_SYSTEM, isEarlyStop } from "../scripts/probe-stop-levers.mjs"
import { CODEX_TOOLS } from "../scripts/probe-narration-stop.mjs"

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

// ── 0.1.22 新增两档：effort 与非流式 ──────────────────────────────────

test("effortHigh 档只加 reasoning_effort，其余与基线一致", () => {
  const base = LEVERS.base.build("x")
  const eh = LEVERS.effortHigh.build("x")
  assert.equal(eh.effort, "high")
  assert.deepEqual(eh.messages, base.messages, "messages 必须与基线逐字相同")
  assert.equal(eh.toolChoice, undefined)
  assert.equal(eh.tools, undefined)
})

test("nonStream 档只切 stream，其余与基线一致（用于排除传输层）", () => {
  const base = LEVERS.base.build("x")
  const ns = LEVERS.nonStream.build("x")
  assert.equal(ns.nonStream, true)
  assert.deepEqual(ns.messages, base.messages)
  assert.equal(ns.toolChoice, undefined)
  assert.equal(ns.tools, undefined)
  assert.equal(ns.effort, undefined, "不得同时改 effort，否则无法归因")
})

test("杠杆表里每一档都只声明自己的那一个变量", () => {
  // 这条是坑 45「参数没发出去」的结构化防护：任何新增档都必须自证单一变量。
  // 变量分两类：请求字段（temperature/toolChoice/tools/effort/nonStream）
  // 与 messages 本身（nudge 改消息序列，softer 改 system 文本）。
  // 一档最多动其中一类；两类都动就无法归因。
  const base = LEVERS.base.build("x")
  const fieldVars = ["temperature", "toolChoice", "tools", "effort", "nonStream"]
  for (const [key, lever] of Object.entries(LEVERS)) {
    if (key === "base") continue
    const spec = lever.build("x")
    const changedFields = fieldVars.filter((f) => spec[f] !== undefined && spec[f] !== base[f])
    const changedMessages = JSON.stringify(spec.messages) !== JSON.stringify(base.messages)
    const total = changedFields.length + (changedMessages ? 1 : 0)
    assert.equal(
      total,
      1,
      `${key} 档应当只改一个变量，实际改了：${[...changedFields, ...(changedMessages ? ["messages"] : [])].join(",") || "（无）"}`,
    )
  }
})

// ── 工具集规模档（0.1.23）：用来证明「工具多少不影响早停」─────────────

test("one/two/five 档的工具数正确，且除 tools 外与基线一致", () => {
  for (const [key, expected] of [["one", 1], ["two", 2], ["five", 5]]) {
    const spec = LEVERS[key].build("x")
    assert.equal(spec.tools.length, expected, `${key} 档应有 ${expected} 个工具`)
    assert.deepEqual(spec.messages, LEVERS.base.build("x").messages, `${key} 档不许改 messages`)
  }
})

test("two 档确实只含 read_file 与 write_file", () => {
  const names = LEVERS.two.build("x").tools.map((t) => t.function.name).sort()
  assert.deepEqual(names, ["read_file", "write_file"])
})

test("five 档是 21 个的子集，且工具名不重复", () => {
  const five = LEVERS.five.build("x").tools.map((t) => t.function.name)
  assert.equal(five.length, 5)
  assert.equal(new Set(five).size, 5, "不许有重复工具名")
  const all = new Set(CODEX_TOOLS.map((t) => t.function.name))
  for (const n of five) assert.ok(all.has(n), `${n} 不在完整工具集里`)
})

// ── 触发面证伪对照（0.1.27）────────────────────────────────────────────
// 这两档的意义：如果早停不是「要求先叙述」造成的，中性 system / 无 system 也该有。
// 2026-12-03 实测 n=22：两档都是 0%。它们必须与基线**只差 system 措辞**。

test("narrateOff：system 里不含任何「先叙述」要求，且只改 messages", () => {
  const spec = LEVERS.narrateOff.build("x")
  const sys = spec.messages[0]
  assert.equal(sys.role, "system")
  assert.equal(/Before each tool call/i.test(sys.content), false, "不许保留先叙述要求")
  assert.equal(/describe what you are about to do/i.test(sys.content), false)
  assert.equal(spec.tools, undefined, "不得改 tools")
  assert.equal(spec.toolChoice, undefined)
  assert.equal(spec.temperature, undefined)
})

test("noSystem：完全没有 system 消息", () => {
  const spec = LEVERS.noSystem.build("x")
  assert.equal(spec.messages.length, 1)
  assert.equal(spec.messages[0].role, "user")
  assert.equal(spec.messages.some((m) => m.role === "system"), false)
})

test("对照档与基线的唯一差别在 system（tools 必须同源）", () => {
  for (const k of ["narrateOff", "noSystem"]) {
    assert.equal(LEVERS[k].build("x").tools, LEVERS.base.build("x").tools, k + " 档改了 tools")
  }
})
