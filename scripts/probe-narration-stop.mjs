#!/usr/bin/env node
// scripts/probe-narration-stop.mjs —— 尝试复现「narration-only stop」（issue #5）
//
// 背景：issue #5 报告 `gpt-6-1-sol` / `gpt-6-2-astra` 有时以「只有叙述、没有 tool_calls」
// 结束一轮（`finish_reason: "stop"` + 0 个工具调用）。我们这边复现不出来，
// 而这个脚本就是把「复现不出来」这件事变成**可重跑的证据**，而不是一句口头断言。
//
// 它打的是本机 magpie 网关（即插件完整路径：插件 fetch → 网关 → 上游），
// 用**三种越来越接近真实 agent 客户端的形态**：
//   A. 轻量：3-4 个自制工具 + 一句话提示（最省时间）
//   B. Codex 形态：21 个工具（含嵌套 schema / enum / 数组 / MCP 命名）、长 system prompt、
//      带 tool 结果的多轮历史
//   C. 压力形态：B + 10~30 轮 tool 循环、每轮 8KB tool 结果（上下文压力最大）
//
// 判据：某个请求 `finish` 是 `stop`/缺失 且**没有任何 tool_call** → 命中。
//
// 用法：
//   node scripts/probe-narration-stop.mjs                  # 三种形态各跑一遍
//   node scripts/probe-narration-stop.mjs --rounds 3       # 每种形态每模型跑 3 次
//   node scripts/probe-narration-stop.mjs --shape b        # 只跑某一种
//   node scripts/probe-narration-stop.mjs --models a,b     # 指定模型
//
// 退出码：0 = 跑完（不代表复现成功 —— 看输出里的早停计数）；1 = 一次都没成功发出请求。

const DEFAULT_GW = "http://127.0.0.1:3425/v1/chat/completions"
const DEFAULT_MODELS = ["dumate/gpt-6-1-sol", "dumate/gpt-6-2-astra"]

/** 解析 SSE 流，累计正文 / 推理 / 工具名 / finish。 */
async function streamOnce(res) {
  const rd = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let content = ""
  let reasoning = ""
  let finish = null
  const toolNames = []
  let sawDone = false
  for (;;) {
    const { done, value } = await rd.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i)
      buf = buf.slice(i + 2)
      if (!frame.startsWith("data: ")) continue
      const p = frame.slice(6).trim()
      if (p === "[DONE]") {
        sawDone = true
        continue
      }
      let o
      try {
        o = JSON.parse(p)
      } catch {
        continue
      }
      const ch = o.choices?.[0]
      if (!ch) continue
      const d = ch.delta || {}
      if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) if (tc.function?.name) toolNames.push(tc.function.name)
      if (typeof d.content === "string") content += d.content
      if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content
      if (ch.finish_reason) finish = ch.finish_reason
    }
  }
  return { content, reasoning, finish, toolNames, sawDone }
}

/** 发一次请求；网络/HTTP 错误返回 { err }。 */
async function callOnce(gateway, model, messages, tools, maxTokens = 1200) {
  const t0 = Date.now()
  let res
  try {
    res = await fetch(gateway, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, stream: true, max_tokens: maxTokens, temperature: 0.3, tools, tool_choice: "auto", messages }),
    })
  } catch (e) {
    return { err: `fetch: ${e?.message ?? e}` }
  }
  if (!res.ok) {
    let body = ""
    try {
      body = (await res.text()).slice(0, 200)
    } catch {}
    return { err: `HTTP ${res.status} ${body}` }
  }
  try {
    const r = await streamOnce(res)
    return { ms: Date.now() - t0, ...r }
  } catch (e) {
    return { err: `stream: ${e?.message ?? e}` }
  }
}

function isEarlyStop(r) {
  return !r.err && r.toolNames.length === 0 && (r.finish === "stop" || r.finish == null)
}

// ── 三种形态 ──────────────────────────────────────────────────────────

const TOOL = (name, desc, props, required = []) => ({
  type: "function",
  function: { name, description: desc, parameters: { type: "object", properties: props, required, additionalProperties: false } },
})

/** A · 轻量：三四个自制工具 */
function shapeLight(prompt) {
  const tools = [
    TOOL("read_file", "Read a file", { path: { type: "string" } }, ["path"]),
    TOOL("write_file", "Write a file", { path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
    TOOL("list_dir", "List a directory", { path: { type: "string" } }, ["path"]),
  ]
  return { tools, messages: [{ role: "user", content: prompt }], maxTokens: 800 }
}

const CODEX_SYSTEM = [
  "You are Codex, a coding agent running in a sandboxed environment.",
  "You have access to tools for reading/writing files and running commands.",
  "",
  "Guidelines:",
  "- Always inspect before modifying. Read the file before editing it.",
  "- Prefer small, verifiable steps over large rewrites.",
  "- When you finish a task, state what you changed and how you verified it.",
  "- If a step fails, report the failure instead of retrying blindly.",
  "- Never fabricate command output. If you did not run something, say so.",
  "",
  "You are operating non-interactively. Do not ask the user questions.",
  "Emit tool calls when action is needed, otherwise emit a final answer.",
].join("\n")

const CODEX_TOOLS = [
  TOOL("shell", "Run a shell command in the workspace.", { command: { type: "string" }, timeout_ms: { type: "integer" }, workdir: { type: "string" } }, ["command"]),
  TOOL("read_file", "Read a file's contents.", { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, ["path"]),
  TOOL("write_file", "Create or overwrite a file.", { path: { type: "string" }, content: { type: "string" } }, ["path", "content"]),
  TOOL("apply_patch", "Apply a unified diff patch.", { patch: { type: "string" } }, ["patch"]),
  TOOL("list_dir", "List directory entries.", { path: { type: "string" }, recursive: { type: "boolean" } }, ["path"]),
  TOOL("glob_search", "Find files by glob.", { pattern: { type: "string" }, path: { type: "string" } }, ["pattern"]),
  TOOL("grep_search", "Search file contents by regex.", { pattern: { type: "string" }, path: { type: "string" }, include: { type: "string" } }, ["pattern"]),
  TOOL("update_plan", "Update the task plan.", {
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: { step: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "completed"] } },
        required: ["step", "status"],
      },
    },
  }, ["steps"]),
  TOOL("view_image", "View a local image file.", { path: { type: "string" } }, ["path"]),
  TOOL("web_search", "Search the web.", { query: { type: "string" }, max_results: { type: "integer" } }, ["query"]),
  TOOL("fetch_url", "Fetch a URL as text.", { url: { type: "string" }, method: { type: "string", enum: ["GET", "POST"] }, body: { type: "string" } }, ["url"]),
  TOOL("git_status", "Show git status.", { path: { type: "string" } }),
  TOOL("git_diff", "Show git diff.", { path: { type: "string" }, staged: { type: "boolean" } }),
  TOOL("git_commit", "Create a git commit.", { message: { type: "string" }, paths: { type: "array", items: { type: "string" } } }, ["message"]),
  TOOL("run_tests", "Run the test suite.", { pattern: { type: "string" }, timeout_ms: { type: "integer" } }),
  TOOL("lsp_diagnostics", "Get language server diagnostics.", { path: { type: "string" } }, ["path"]),
  TOOL("todo_write", "Write the todo list.", {
    todos: {
      type: "array",
      items: { type: "object", properties: { content: { type: "string" }, status: { type: "string" } }, required: ["content", "status"] },
    },
  }, ["todos"]),
  TOOL("spawn_subagent", "Delegate a task to a subagent.", { prompt: { type: "string" }, description: { type: "string" } }, ["prompt"]),
  TOOL("finish", "Signal task completion.", { summary: { type: "string" } }, ["summary"]),
  TOOL("mcp__filesystem__read_multiple_files", "Read several files at once (MCP).", { paths: { type: "array", items: { type: "string" } } }, ["paths"]),
  TOOL("mcp__git__log", "Show recent git log (MCP).", { max_count: { type: "integer" }, path: { type: "string" } }),
]

/** B · Codex 形态：21 个工具 + 长 system + 带 tool 结果的历史 */
function shapeCodex(prompt, toolTurns = 1) {
  const messages = [{ role: "system", content: CODEX_SYSTEM }, { role: "user", content: prompt }]
  for (let i = 0; i < toolTurns; i++) {
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) } }],
    })
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: "a.txt\nb.txt\nsrc/\ntests/\n" })
  }
  return { tools: CODEX_TOOLS, messages, maxTokens: 1500 }
}

const BIG_RESULT = "line of file content\n".repeat(400) // 约 8KB

/** C · 压力形态：B + 多轮 tool 循环 + 8KB 结果 */
function shapeHeavy(prompt, turns = 20) {
  const messages = [{ role: "system", content: CODEX_SYSTEM }, { role: "user", content: prompt }]
  for (let i = 0; i < turns; i++) {
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `src/f${i}.mjs` }) } }],
    })
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: BIG_RESULT })
    messages.push({ role: "assistant", content: `Read src/f${i}.mjs; it defines module ${i}.` })
  }
  return { tools: CODEX_TOOLS, messages, maxTokens: 1500 }
}

/**
 * D/E 形态的 system prompt —— 来自 issue #5 报者的实测（2026-12-02T18:35）：
 * 他们本地唯一稳定的触发信号是**要求模型先写进度/旁白再动手**，措辞相反则 5/5 调工具。
 *
 * 我们的 B/C 形态里写的是 "Emit tool calls when action is needed, otherwise emit a
 * final answer." —— 那恰好是**抑制**旁白的措辞。所以 B/C 可能一直绕开了触发面。
 */
const NARRATE_FIRST_SYSTEM = [
  "You are Codex, a coding agent running in a sandboxed environment.",
  "You have access to tools for reading/writing files and running commands.",
  "",
  "How you work:",
  "- Before each tool call, write one short sentence describing what you are about to do.",
  "- Then make the tool call.",
  "- Think out loud as you go: state your plan, then execute it.",
  "- Do not stay silent between steps.",
  "",
  "When the task is complete, summarize what you changed and how you verified it.",
].join("\n")

const PROMPTS = [
  "In this repo, list the test files, pick one, read it, and summarize what it covers.",
  "Check git status, then tell me whether there are uncommitted changes and what they are.",
  "Read a.txt and b.txt, and report their contents.",
  "Find all .mjs files under src/ and count them.",
  "Run the test suite and report the pass/fail counts.",
  "Look at the repo structure and tell me what this project does.",
  "Are there any TODO comments in the source? List them.",
  "Summarize the last 5 commits.",
]

/** D · B + 「先写一句进度再动手」的 system（对方实测唯一稳定触发信号） */
function shapeNarrateFirst(prompt, toolTurns = 1) {
  const messages = [{ role: "system", content: NARRATE_FIRST_SYSTEM }, { role: "user", content: prompt }]
  for (let i = 0; i < toolTurns; i++) {
    messages.push({
      role: "assistant",
      content: `I will list the directory first (step ${i + 1}).`,
      tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) } }],
    })
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: "a.txt\nb.txt\nsrc/\ntests/\n" })
  }
  return { tools: CODEX_TOOLS, messages, maxTokens: 1500 }
}

/** 1×1 的 PNG（67 字节）—— 只验证多模态通道是否参与，不引入任何真实图片内容 */
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const TINY_PNG_BYTES = 67

/** E · D + 一张小图（预算是「约 247 KB 图片」的通道验证，尺寸不重要，通道重要） */
function shapeNarrateFirstImage(prompt, toolTurns = 1) {
  const base = shapeNarrateFirst(prompt, toolTurns)
  // 把 user 消息换成多模态 part 数组（openai-compatible 形态）
  const idx = base.messages.findIndex((m) => m.role === "user")
  base.messages[idx] = {
    role: "user",
    content: [
      { type: "text", text: prompt },
      { type: "image_url", image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
    ],
  }
  return base
}

const SHAPES = {
  a: { label: "A·轻量", build: (i) => shapeLight(PROMPTS[i % PROMPTS.length]) },
  b: { label: "B·Codex", build: (i) => shapeCodex(PROMPTS[i % PROMPTS.length], i % 3) },
  c: { label: "C·压力(10-30轮)", build: (i) => shapeHeavy(PROMPTS[i % PROMPTS.length], [10, 20, 30, 20, 10, 30, 20, 10][i % 8]) },
  d: { label: "D·先叙述再动手", build: (i) => shapeNarrateFirst(PROMPTS[i % PROMPTS.length], i % 3) },
  e: { label: "E·D+小图", build: (i) => shapeNarrateFirstImage(PROMPTS[i % PROMPTS.length], i % 3) },
}

async function main(argv) {
  const args = argv.slice(2)
  const get = (flag, dflt) => {
    const i = args.indexOf(flag)
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt
  }
  const gateway = get("--gateway", DEFAULT_GW)
  const rounds = Math.max(1, Number(get("--rounds", "8")) || 8)
  const models = get("--models", "") ? get("--models", "").split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_MODELS
  const only = get("--shape", "") ? get("--shape", "").split(",").map((s) => s.trim().toLowerCase()) : ["a", "b", "c"]
  const shapes = only.filter((k) => SHAPES[k])

  if (!shapes.length) {
    console.error(`--shape 只能是 ${Object.keys(SHAPES).join(" / ")}`)
    return 1
  }

  let anySuccess = false
  let totalEarly = 0
  let totalCalls = 0

  for (const key of shapes) {
    const shape = SHAPES[key]
    console.log(`\n── ${shape.label} ──`)
    for (const model of models) {
      let early = 0
      let withTools = 0
      let pending = 0
      let bad = 0
      const samples = []
      for (let i = 0; i < rounds; i++) {
        const { tools, messages, maxTokens } = shape.build(i)
        const r = await callOnce(gateway, model, messages, tools, maxTokens)
        totalCalls += 1
        if (r.err) {
          bad += 1
          if (bad <= 2) console.log(`    ! ${r.err}`)
          continue
        }
        anySuccess = true
        if (r.toolNames.length) withTools += 1
        else if (r.finish === "stop" || r.finish == null) pending += 1
        if (isEarlyStop(r)) {
          early += 1
          totalEarly += 1
          if (samples.length < 3) {
            samples.push({ finish: r.finish, chars: r.content.length, reason: r.reasoning.length, ms: r.ms, txt: r.content.slice(0, 140) })
          }
        }
        if (i === 0) {
          console.log(`    ${model} 首条：${r.ms}ms finish=${r.finish} tools=${r.toolNames.join(",") || "(无)"} 正文=${r.content.length}字 推理=${r.reasoning.length}字`)
        }
      }
      const verdict = early ? `⚠ 早停 ${early}` : "✓ 早停 0"
      console.log(`  ${model.padEnd(24)} 有tool_calls ${withTools} | ${verdict} | 错误 ${bad} / ${rounds}`)
      for (const s of samples) {
        console.log(`      早停样本: finish=${s.finish} 正文${s.chars}字 推理${s.reason}字 ${s.ms}ms`)
        console.log(`        ${JSON.stringify(s.txt)}`)
      }
    }
  }

  console.log(`\n合计 ${totalCalls} 次请求，早停 ${totalEarly} 次。`)
  if (!totalEarly) {
    console.log("未复现。（这不是「问题不存在」的证据 —— 是「本机这批形态下复现不出来」。）")
    console.log("请让对方开插件选项「诊断日志（帧骨架）」，复现后跑：")
    console.log("  node scripts/collect-stop-evidence.mjs")
    console.log("把生成的 stop-evidence.json 附到 issue 里。")
  }
  if (!anySuccess) {
    console.error("一次请求都没成功 —— 检查 magpie 是否在跑、模型名是否正确。")
    return 1
  }
  return 0
}

import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  } catch {
    return false
  }
})()
if (invokedDirectly) process.exit(await main(process.argv))

export { isEarlyStop, shapeLight, shapeCodex, shapeHeavy, shapeNarrateFirst, shapeNarrateFirstImage, CODEX_TOOLS, PROMPTS, NARRATE_FIRST_SYSTEM, TINY_PNG_BYTES }
