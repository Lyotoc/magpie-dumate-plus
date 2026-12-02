// tests/probe-narration-stop.test.mjs —— 复现脚本的判定语义（不联网）
//
// 这个脚本是「我们复现不出来」这件事的**可重跑证据**，所以判定逻辑必须被测死：
// 什么算早停、什么不算、三种形态的请求体形状对不对。

import test from "node:test"
import assert from "node:assert/strict"

import {
  isEarlyStop,
  shapeLight,
  shapeCodex,
  shapeHeavy,
  shapeNarrateFirst,
  shapeNarrateFirstImage,
  CODEX_TOOLS,
} from "../scripts/probe-narration-stop.mjs"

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

// ── D/E 形态（0.1.20）：来自 issue #5 报者的触发条件 ─────────────────────
// 对方实测：「先写一句进度再动手」是唯一稳定触发信号，措辞相反则 5/5 调工具。
// 我们的 B/C 恰好写的是"Emit tool calls when action is needed"（抑制旁白），
// 所以一直在绕开触发面 —— 这个教训要焊进测试。

test("shapeD：system 必须要求「先写进度再动手」（与 B 相反）", () => {
  const d = shapeNarrateFirst("do something", 0)
  const sys = d.messages[0]
  assert.equal(sys.role, "system")
  assert.match(sys.content, /Before each tool call, write one short sentence/i, "必须要求先叙述")
  assert.equal(/Emit tool calls when action is needed/.test(sys.content), false, "D 不许带抑制旁白的措辞")

  const b = shapeCodex("do something", 0)
  assert.match(b.messages[0].content, /Emit tool calls when action is needed/i, "B 保持原样（对照组）")
})

test("shapeD：assistant 历史消息里带正文旁白（不是 content: null）", () => {
  const d = shapeNarrateFirst("do something", 2)
  const assistants = d.messages.filter((m) => m.role === "assistant" && Array.isArray(m.tool_calls))
  assert.equal(assistants.length, 2)
  for (const a of assistants) {
    assert.equal(typeof a.content, "string")
    assert.ok(a.content.length > 0, "D 形态的 assistant 应当先有一句旁白，再带 tool_calls")
  }
})

test("shapeE：user 消息是多模态 part 数组，含 image_url data URI", () => {
  const e = shapeNarrateFirstImage("do something", 1)
  const user = e.messages.find((m) => m.role === "user")
  assert.ok(Array.isArray(user.content), "E 的 user.content 应当是 part 数组")
  const textPart = user.content.find((p) => p.type === "text")
  const imgPart = user.content.find((p) => p.type === "image_url")
  assert.ok(textPart && imgPart)
  assert.match(imgPart.image_url.url, /^data:image\/png;base64,/)
  // E 与 D 的 tools / system 必须完全一致，唯一变量是那张图
  const d = shapeNarrateFirst("do something", 1)
  assert.deepEqual(e.tools, d.tools)
  assert.equal(e.messages[0].content, d.messages[0].content)
})
