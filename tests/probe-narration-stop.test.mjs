// tests/probe-narration-stop.test.mjs —— 复现脚本的判定语义（不联网）
//
// 这个脚本是「我们复现不出来」这件事的**可重跑证据**，所以判定逻辑必须被测死：
// 什么算早停、什么不算、三种形态的请求体形状对不对。

import test from "node:test"
import assert from "node:assert/strict"

import { isEarlyStop, shapeLight, shapeCodex, shapeHeavy, CODEX_TOOLS } from "../scripts/probe-narration-stop.mjs"

// ── 判定 ─────────────────────────────────────────────────────────────

test("isEarlyStop：stop + 0 工具 = 早停", () => {
  assert.equal(isEarlyStop({ finish: "stop", toolNames: [] }), true)
})

test("isEarlyStop：缺 finish 且 0 工具 = 早停（流被截断也是这个形态）", () => {
  assert.equal(isEarlyStop({ finish: null, toolNames: [] }), true)
})

test("isEarlyStop：有工具调用就不算早停（无论 finish 是什么）", () => {
  assert.equal(isEarlyStop({ finish: "tool_calls", toolNames: ["shell"] }), false)
  assert.equal(isEarlyStop({ finish: "stop", toolNames: ["shell"] }), false, "有工具就该不算")
})

test("isEarlyStop：length / content_filter 不算（那是另一种失败）", () => {
  assert.equal(isEarlyStop({ finish: "length", toolNames: [] }), false)
  assert.equal(isEarlyStop({ finish: "content_filter", toolNames: [] }), false)
})

test("isEarlyStop：请求本身失败（err）不算早停", () => {
  assert.equal(isEarlyStop({ err: "HTTP 502", finish: "stop", toolNames: [] }), false)
})

// ── 三种形态的形状 ───────────────────────────────────────────────────

test("shapeA（轻量）：3 个工具、无 system、单条 user", () => {
  const { tools, messages, maxTokens } = shapeLight("do something")
  assert.equal(tools.length, 3)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].role, "user")
  assert.ok(maxTokens > 0)
})

test("shapeB（Codex）：21 个工具、有 system、tool 结果历史配对正确", () => {
  const { tools, messages } = shapeCodex("do something", 2)
  assert.equal(tools.length, 21, "Codex 形态是 21 个工具（含 2 个 MCP 命名）")
  assert.equal(messages[0].role, "system")
  assert.ok(messages[0].content.length > 200, "system prompt 应当足够长")
  // 2 轮 tool 循环 → assistant(tool_calls) + tool 各 2 条
  const assistantCalls = messages.filter((m) => Array.isArray(m.tool_calls) && m.tool_calls.length)
  const toolResults = messages.filter((m) => m.role === "tool")
  assert.equal(assistantCalls.length, 2)
  assert.equal(toolResults.length, 2)
  // 每个 tool_call_id 都必须有对应的 tool 结果（否则上游会 400）
  for (const a of assistantCalls) {
    for (const tc of a.tool_calls) {
      assert.ok(toolResults.some((t) => t.tool_call_id === tc.id), `缺少 ${tc.id} 的结果`)
    }
  }
})

test("shapeC（压力）：tool 结果约 8KB × 轮数，消息数随轮数线性增长", () => {
  const small = shapeHeavy("do something", 5)
  const big = shapeHeavy("do something", 20)
  assert.equal(small.messages.length, 2 + 5 * 3, "每轮 3 条（assistant/tool/assistant）")
  assert.equal(big.messages.length, 2 + 20 * 3)
  const firstTool = big.messages.find((m) => m.role === "tool")
  assert.ok(firstTool.content.length > 7000, "单条 tool 结果应当 ~8KB")
})

test("所有形态的工具都有合法 schema（type/properties/required）", () => {
  for (const { tools } of [shapeLight("x"), shapeCodex("x", 0), shapeHeavy("x", 1)]) {
    for (const t of tools) {
      assert.equal(t.type, "function")
      assert.ok(typeof t.function.name === "string" && t.function.name.length > 0)
      assert.ok(typeof t.function.description === "string")
      const p = t.function.parameters
      assert.equal(p.type, "object")
      assert.ok(p.properties && typeof p.properties === "object")
      assert.ok(Array.isArray(p.required))
      // required 里点到的键必须在 properties 里（否则上游可能 400）
      for (const k of p.required) assert.ok(k in p.properties, `${t.function.name}: required 里的 ${k} 不在 properties`)
    }
  }
})

test("Codex 工具集含嵌套 array/object、enum、MCP 命名前缀", () => {
  const names = CODEX_TOOLS.map((t) => t.function.name)
  assert.ok(names.some((n) => n.startsWith("mcp__")), "应当有 MCP 命名的工具")
  const plan = CODEX_TOOLS.find((t) => t.function.name === "update_plan")
  assert.equal(plan.function.parameters.properties.steps.type, "array")
  assert.equal(plan.function.parameters.properties.steps.items.type, "object")
  const fetchTool = CODEX_TOOLS.find((t) => t.function.name === "fetch_url")
  assert.ok(Array.isArray(fetchTool.function.parameters.properties.method.enum))
})
