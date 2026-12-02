// tests/collect-stop-evidence.test.mjs —— 证据采集脚本的语义与隐私边界
//
// 这个脚本的产出会直接贴到公开 issue 里，所以「不泄露正文 / 提示词 / 工具名」
// 是硬要求，必须有测试拦住 —— 不能靠读代码自觉。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { summarizeRequest, summarizeSse, isSuspicious, nameShape, pluginLogPath } from "../scripts/collect-stop-evidence.mjs"

function sse(frames, { done = true } = {}) {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")
  return body + (done ? "data: [DONE]\n\n" : "")
}

const CONTENT = (t) => ({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })
const FINISH = (r) => ({ choices: [{ index: 0, delta: {}, finish_reason: r }] })
const TOOL = (name = "read_file") => ({
  choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name, arguments: '{"p":1}' } }] }, finish_reason: null }],
})

const BODY = {
  model: "gpt-6-1-sol",
  stream: true,
  max_tokens: 900,
  reasoning_effort: "high",
  tool_choice: "auto",
  tools: [
    { type: "function", function: { name: "mcp__internal-pay-svc__refund_order", parameters: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"] } } },
    { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
  ],
  messages: [
    { role: "system", content: "SYSTEM-PROMPT-MUST-NOT-LEAK" },
    { role: "user", content: "USER-TEXT-MUST-NOT-LEAK" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"/etc/secret"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "TOOL-RESULT-MUST-NOT-LEAK" },
  ],
}

// ── 判定 ─────────────────────────────────────────────────────────────

test("isSuspicious：stop + 0 工具 = 可疑；tool_calls / length / 有工具帧 = 不可疑", () => {
  assert.equal(isSuspicious(summarizeSse(sse([CONTENT("我先读"), FINISH("stop")]))), true)
  assert.equal(isSuspicious(summarizeSse(sse([CONTENT("答"), FINISH("tool_calls")]))), false)
  assert.equal(isSuspicious(summarizeSse(sse([TOOL(), FINISH("tool_calls")]))), false)
  assert.equal(isSuspicious(summarizeSse(sse([CONTENT("x"), FINISH("length")]))), false)
})

test("isSuspicious：缺收尾帧（stop 为 null）也算可疑", () => {
  const s = summarizeSse(sse([CONTENT("我先读")], { done: false }))
  assert.equal(s.finish, null)
  assert.equal(s.sawDone, false)
  assert.equal(isSuspicious(s), true)
})

test("summarizeSse：帧骨架保留字段名与顺序，正文只计字数", () => {
  const s = summarizeSse(sse([CONTENT("一二三"), FINISH("stop")]))
  assert.equal(s.contentChars, 3, "只给字数，不给正文")
  assert.equal(s.finish, "stop")
  assert.equal(s.sawDone, true)
  assert.deepEqual(s.frames[0].delta_keys, ["content"])
  assert.equal(s.frames[0].finish_reason, null)
  assert.deepEqual(s.frames[1].delta_keys, [])
  assert.equal(s.frames[1].finish_reason, "stop")
  assert.equal(s.frames[2].kind, "done")
})

test("summarizeSse：坏 JSON / 非 data 行不抛，记成畸形帧", () => {
  const raw = "event: ping\ndata: {not json\n\n"
  const s = summarizeSse(raw)
  assert.equal(s.frames.some((f) => f.kind === "non-data-line"), true)
  assert.equal(s.frames.some((f) => f.kind === "bad-json"), true)
})

// ── 隐私边界（这几条是硬要求）─────────────────────────────────────────

test("summarizeRequest：任何正文 / 提示词 / 参数字面值都不出现", () => {
  const text = JSON.stringify(summarizeRequest(BODY))
  for (const secret of [
    "SYSTEM-PROMPT-MUST-NOT-LEAK",
    "USER-TEXT-MUST-NOT-LEAK",
    "TOOL-RESULT-MUST-NOT-LEAK",
    "/etc/secret",
    "orderId",
    "path",
  ]) {
    assert.equal(text.includes(secret), false, `不该出现：${secret}`)
  }
})

test("summarizeRequest：工具名默认只给形状，不给字面值", () => {
  const text = JSON.stringify(summarizeRequest(BODY))
  assert.equal(text.includes("internal-pay-svc"), false, "MCP 名里的内网服务名不许泄露")
  assert.equal(text.includes("refund_order"), false)
  assert.equal(text.includes("read_file"), false)
})

test("summarizeRequest：--tool-names 显式开启才带字面值", () => {
  const s = summarizeRequest(BODY, { includeToolNames: true })
  assert.equal(s.tool_names[0].name, "mcp__internal-pay-svc__refund_order")
  assert.equal(s.tool_names[0].len, "mcp__internal-pay-svc__refund_order".length)
})

test("summarizeRequest：结构信息齐全（复现需要的都在）", () => {
  const s = summarizeRequest(BODY)
  assert.equal(s.model, "gpt-6-1-sol", "provider 前缀应被剥掉")
  assert.equal(s.stream, true)
  assert.equal(s.tool_count, 2)
  assert.equal(s.tool_choice, "auto")
  assert.equal(s.max_tokens, 900)
  assert.equal(s.reasoning_effort, "high")
  assert.equal(s.message_count, 4)
  assert.deepEqual(s.message_roles, { system: 1, user: 1, assistant: 1, tool: 1 })
  assert.equal(s.has_system, true)
  assert.equal(s.tool_call_history_count, 1)
  assert.deepEqual(s.tool_schema_top_keys[0].top_keys, ["properties", "required", "type"])
  assert.equal(s.tool_schema_top_keys[0].properties, 1)
  assert.equal(s.tool_schema_top_keys[0].required, 1)
})

test("nameShape：长度 / 段数 / 字符类，不含原值", () => {
  assert.deepEqual(nameShape("mcp__srv__tool"), { len: 14, segments: 3, has: ["lower", "underscore"] })
  assert.deepEqual(nameShape("Read-File_2"), { len: 11, segments: 2, has: ["lower", "upper", "digit", "underscore", "dash"] })
  assert.deepEqual(nameShape(""), { len: 0, segments: 0, has: [] })
  assert.deepEqual(nameShape(null), { len: 0, segments: 0, has: [] })
})

test("summarizeRequest：畸形入参不抛", () => {
  for (const bad of [null, undefined, {}, [], 42, "x"]) {
    const s = summarizeRequest(bad)
    assert.equal(typeof s, "object")
    assert.equal(s.tool_count, 0)
    assert.equal(s.message_count, 0)
  }
})
// ── 插件骨架日志来源（0.1.18）：不依赖 magpie 是否开归档 ────────────────

test("pluginLogPath：指向插件的骨架日志（不是 magpie 的归档）", () => {
  const p = pluginLogPath()
  assert.match(p, /plugin-store-stopevidence-dumate\.jsonl$/)
  assert.ok(p.includes(join(".cache", "magpie")), "必须落在 ~/.cache/magpie（规矩 ①）")
})

test("readPluginLog 的等价逻辑：坏行跳过、只保留 suspicious:true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pluglog-"))
  const file = join(dir, "log.jsonl")
  try {
    writeFileSync(
      file,
      [
        JSON.stringify({ at: "t1", suspicious: true, model: "gpt-6-1-sol", request: { tool_count: 3 }, response: { finish: "stop", tool_call_frames: 0 } }),
        "NOT-JSON",
        JSON.stringify({ at: "t2", suspicious: false, model: "gpt-6-2-astra", response: { finish: "tool_calls", tool_call_frames: 1 } }),
      ].join("\n") + "\n",
    )
    // 脚本内部的 readPluginLog 未导出，这里验证同口径：坏行跳过 + 只挑 suspicious
    const rows = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)]
      } catch {
        return []
      }
    })
    assert.equal(rows.length, 2, "坏行应被跳过")
    const hit = rows.filter((e) => e?.suspicious === true)
    assert.equal(hit.length, 1)
    assert.equal(hit[0].model, "gpt-6-1-sol")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("插件骨架日志里的记录本身就是脱敏的：不含正文/工具名", async () => {
  const { buildEvidenceEntry } = await import("../src/stop-evidence-log.mjs")
  const e = buildEvidenceEntry({
    requestBody: JSON.stringify({
      model: "gpt-6-1-sol",
      tools: [{ type: "function", function: { name: "mcp__srv__refund" } }],
      messages: [{ role: "user", content: "SECRET" }],
    }),
    skeleton: { finish: "stop", tool_call_frames: 0, content_chars: 6 },
  })
  const text = JSON.stringify(e)
  assert.equal(text.includes("SECRET"), false)
  assert.equal(text.includes("mcp__srv__refund"), false)
  assert.equal(e.suspicious, true)
})
