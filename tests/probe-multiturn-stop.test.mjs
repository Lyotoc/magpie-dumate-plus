// tests/probe-multiturn-stop.test.mjs —— 多轮早停测量的判据（不联网）
//
// 这个文件存在的理由就一条：**早停判据必须用 toolFrames==0 + finish=stop，
// 不许用「正文像不像计划」来猜。** 2026-12-03 我用 looksLikePlan 正则测出
// 「0 次早停、6/6 全走完」，换硬判据后同一批任务变成 60~67% 早停、0/6 走完 ——
// 结论完全反方向。这是坑 45 的第三种形态（判据写错）。

import test from "node:test"
import assert from "node:assert/strict"

import { isEarlyStop, makeTurnTally, shouldBreakTask } from "../scripts/probe-multiturn-stop.mjs"

// ── 早停判据 ─────────────────────────────────────────────────────────

test("isEarlyStop：0 工具 + stop 就是早停，不管正文写了什么", () => {
  // 正文是「计划」→ 早停
  assert.equal(isEarlyStop({ toolFrames: 0, finish: "stop", content: "I'll read it." }), true)
  // 正文是「完成报告」→ **仍然算早停**（这正是旧版判据的漏洞）
  assert.equal(isEarlyStop({ toolFrames: 0, finish: "stop", content: "Done, all files listed." }), true)
  // 正文为空 → 早停
  assert.equal(isEarlyStop({ toolFrames: 0, finish: "stop", content: "" }), true)
})

test("isEarlyStop：finish 缺失也算（有的上游末尾不给 finish_reason）", () => {
  assert.equal(isEarlyStop({ toolFrames: 0, finish: null, content: "x" }), true)
})

test("isEarlyStop：有工具调用就不是早停", () => {
  assert.equal(isEarlyStop({ toolFrames: 1, finish: "tool_calls", content: "" }), false)
  assert.equal(isEarlyStop({ toolFrames: 3, finish: "tool_calls", content: "I'll read it." }), false)
})

test("isEarlyStop：finish=length 不算早停（那是预算不足，另一个问题）", () => {
  assert.equal(isEarlyStop({ toolFrames: 0, finish: "length", content: "" }), false)
})

test("isEarlyStop：错误响应不算早停", () => {
  assert.equal(isEarlyStop({ err: "HTTP 502", toolFrames: 0, finish: "stop" }), false)
})

// ── 帧解析 ───────────────────────────────────────────────────────────

test("makeTurnTally：累积 tool_calls 分片，按 index 合并", () => {
  const t = makeTurnTally()
  t.push('data: {"choices":[{"delta":{"content":"I will check."},"finish_reason":null}]}\n\n')
  t.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read_file","arguments":"{\\"pa"}}]},"finish_reason":null}]}\n\n')
  t.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.txt\\"}"}}]},"finish_reason":null}]}\n\n')
  t.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
  const r = t.result()
  assert.equal(r.content, "I will check.")
  assert.equal(r.calls.length, 1, "同一 index 的两片必须合并成 1 个调用")
  assert.equal(r.calls[0].name, "read_file")
  assert.equal(r.calls[0].args, '{"path":"a.txt"}')
  assert.equal(r.isEarlyStop, false)
})

test("makeTurnTally：多工具并行调用按 index 分开", () => {
  const t = makeTurnTally()
  t.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"shell","arguments":"{}"}},{"index":1,"id":"b","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n')
  const r = t.result()
  assert.equal(r.calls.length, 2)
  assert.deepEqual(r.calls.map((c) => c.name), ["shell", "read_file"])
})

test("makeTurnTally：跨块切分的帧能拼回", () => {
  const t = makeTurnTally()
  const frame = 'data: {"choices":[{"delta":{"content":"跨块"},"finish_reason":"stop"}]}\n\n'
  t.push(frame.slice(0, 25))
  t.push(frame.slice(25))
  const r = t.result()
  assert.equal(r.content, "跨块")
  assert.equal(r.finish, "stop")
})

test("makeTurnTally：坏 JSON 不影响后续帧", () => {
  const t = makeTurnTally()
  t.push("data: {broken\n\n")
  t.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
  assert.equal(t.result().finish, "tool_calls")
})

// ── 循环控制 ─────────────────────────────────────────────────────────

test("shouldBreakTask：早停要中断任务（不是当成功）", () => {
  assert.equal(shouldBreakTask({ isEarlyStop: true, calls: [] }), true)
})

test("shouldBreakTask：无工具且非早停 = 正常收尾，也中断循环", () => {
  assert.equal(shouldBreakTask({ isEarlyStop: false, calls: [] }), true)
})

test("shouldBreakTask：有工具调用要继续循环", () => {
  assert.equal(shouldBreakTask({ isEarlyStop: false, calls: [{ name: "shell" }] }), false)
})
