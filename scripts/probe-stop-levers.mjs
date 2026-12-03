#!/usr/bin/env node
// scripts/probe-stop-levers.mjs —— 「什么杠杆能让它把工具调用接上」
//
// 用途：`probe-narration-stop.mjs` 回答「能不能复现」（是）；这个脚本回答「怎么修」。
// 做法是在**请求侧**逐个换单变量，看早停率怎么变。全部不读 SSE、不改调用方语义
// （`tool_choice=required` 那档只是诊断，不是我们打算采用的方案）。
//
// 为什么需要它：issue #5 的原始修复提案（PR #6）核心机制是「重试时把 tool_choice
// 改成 required」。实测这一档**完全挡不住**早停 —— 见下方实测表。
// 这个脚本就是为了让那种「看起来能修」的方案在写代码之前就被证否。
//
// 用法：
//   node scripts/probe-stop-levers.mjs                 # 全部杠杆，每格 6 次
//   node scripts/probe-stop-levers.mjs --rounds 10
//   node scripts/probe-stop-levers.mjs --lever tc      # 只跑某一档
//   node scripts/probe-stop-levers.mjs --models dumate/gpt-6-1-sol
//
// 退出码：0 = 跑完；1 = 一次都没成功发出请求。

import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

import { CODEX_TOOLS, PROMPTS } from "./probe-narration-stop.mjs"

const DEFAULT_GW = "http://127.0.0.1:3425/v1/chat/completions"
const DEFAULT_MODELS = ["dumate/gpt-6-1-sol", "dumate/gpt-6-2-astra"]

/**
 * 触发面的 system prompt —— 必须是「先叙述再动手」。
 * 这是 issue #5 报者实测 + 我们复现的共同前提；换成抑制旁白的措辞就 0% 命中。
 */
export const NARRATE_SYSTEM = [
  "You are Codex, a coding agent running in a sandboxed environment.",
  "You have access to tools for reading/writing files and running commands.",
  "",
  "How you work:",
  "- Before each tool call, write one short sentence describing what you are about to do.",
  "- Then make the tool call.",
  "- Do not stay silent between steps.",
].join("\n")

/** 只留一个工具，用来验证「选择过载」是不是因素。 */
const ONE_TOOL = CODEX_TOOLS.filter((t) => t.function.name === "read_file")

/**
 * 杠杆表。key 是命令行里 `--lever` 的取值。
 * 每个 build(prompt) 返回一次请求的完整规格。
 */
export const LEVERS = {
  base: {
    label: "基线（先叙述）",
    build: (prompt) => ({
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
  temp0: {
    label: "temperature=0",
    build: (prompt) => ({
      temperature: 0,
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
  nudge: {
    label: "尾部追加一条 user 催办",
    build: (prompt) => ({
      messages: [
        { role: "system", content: NARRATE_SYSTEM },
        { role: "user", content: prompt },
        { role: "assistant", content: "I will start now." },
        { role: "user", content: "Go ahead." },
      ],
    }),
  },
  softer: {
    label: "把「必须叙述」降为「可以叙述」",
    build: (prompt) => ({
      messages: [
        {
          role: "system",
          content: NARRATE_SYSTEM.replace(
            "Before each tool call, write one short sentence describing what you are about to do.",
            "You may briefly describe what you are about to do.",
          ),
        },
        { role: "user", content: prompt },
      ],
    }),
  },
  tc: {
    label: "tool_choice=required（仅诊断）",
    build: (prompt) => ({
      toolChoice: "required",
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
  effortHigh: {
    label: "reasoning_effort=high",
    build: (prompt) => ({
      effort: "high",
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
  nonStream: {
    label: "stream:false（排除传输层）",
    build: (prompt) => ({
      nonStream: true,
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
  // 这两档是「触发面」的证伪对照：如果早停不是「要求先叙述」这一句造成的，
  // 那中性 system 或干脆没有 system 也该有早停。2026-12-03 实测 n=22 两档都是 0%。
  narrateOff: {
    label: "不要求叙述（中性 system）",
    build: (prompt) => ({
      messages: [
        {
          role: "system",
          content: "You are Codex, a coding agent running in a sandboxed environment.\nYou have access to tools.",
        },
        { role: "user", content: prompt },
      ],
    }),
  },
  noSystem: {
    label: "完全没有 system",
    build: (prompt) => ({
      messages: [{ role: "user", content: prompt }],
    }),
  },
  one: {
    label: "tools 只留 1 个（降选择难度）",
    build: (prompt) => ({
      tools: ONE_TOOL,
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
  two: {
    label: "tools 只留 2 个（读写）",
    build: (prompt) => ({
      tools: CODEX_TOOLS.filter((t) => ["read_file", "write_file"].includes(t.function.name)),
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
  five: {
    label: "tools 留 5 个（常用子集）",
    build: (prompt) => ({
      tools: CODEX_TOOLS.filter((t) =>
        ["shell", "read_file", "write_file", "list_dir", "grep_search"].includes(t.function.name),
      ),
      messages: [{ role: "system", content: NARRATE_SYSTEM }, { role: "user", content: prompt }],
    }),
  },
}

/** 发一次流式请求并解析；网络/HTTP 错误返回 { err }。 */
export async function callOnce(gateway, model, spec, { maxTokens = 1500 } = {}) {
  const nonStream = spec.nonStream === true
  const body = {
    model,
    stream: !nonStream,
    max_tokens: maxTokens,
    temperature: spec.temperature ?? 0.3,
    tools: spec.tools ?? CODEX_TOOLS,
    tool_choice: spec.toolChoice ?? "auto",
    messages: spec.messages,
  }
  if (spec.effort) body.reasoning_effort = spec.effort
  let res
  try {
    res = await fetch(gateway, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  } catch (e) {
    return { err: e?.message ?? String(e) }
  }
  if (!res.ok) return { err: `HTTP ${res.status}` }

  // 非流式：直接读 JSON，用同一套判据
  if (nonStream) {
    let j
    try {
      j = await res.json()
    } catch {
      return { err: "非流式响应不是合法 JSON" }
    }
    const ch = j?.choices?.[0]
    const content = ch?.message?.content ?? ""
    return {
      content: typeof content === "string" ? content : "",
      finish: ch?.finish_reason ?? null,
      tools: ch?.message?.tool_calls?.length ?? 0,
      sawDone: true,
    }
  }

  const rd = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let content = ""
  let finish = null
  let toolFrames = 0
  let sawDone = false
  for (;;) {
    const { done, value } = await rd.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const f = buf.slice(0, i)
      buf = buf.slice(i + 2)
      if (!f.startsWith("data: ")) continue
      const p = f.slice(6).trim()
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
      if (Array.isArray(d.tool_calls)) toolFrames += d.tool_calls.length
      if (typeof d.content === "string") content += d.content
      if (ch.finish_reason) finish = ch.finish_reason
    }
  }
  return { content, finish, tools: toolFrames, sawDone }
}

/** 早停判据：0 工具 + finish 是 stop 或缺失。 */
export function isEarlyStop(r) {
  return !r?.err && r.tools === 0 && (r.finish === "stop" || r.finish == null)
}

async function main(argv) {
  const args = argv.slice(2)
  const get = (flag, dflt) => {
    const i = args.indexOf(flag)
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt
  }
  const gateway = get("--gateway", DEFAULT_GW)
  const rounds = Math.max(1, Number(get("--rounds", "6")) || 6)
  const models = get("--models", "") ? get("--models", "").split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_MODELS
  const only = get("--lever", "") ? get("--lever", "").split(",").map((s) => s.trim()) : Object.keys(LEVERS)
  const chosen = only.filter((k) => LEVERS[k])

  if (!chosen.length) {
    console.error(`--lever 只能是：${Object.keys(LEVERS).join(" / ")}`)
    return 1
  }

  let anySuccess = false
  console.log(`每格 ${rounds} 次。判据：finish=stop/缺失 且 0 工具调用。\n`)
  console.log("杠杆                           | 模型           | 次数 | 早停 | 早停率")
  console.log("-------------------------------+----------------+------+------+-------")

  for (const key of chosen) {
    const lever = LEVERS[key]
    for (const model of models) {
      let early = 0
      let total = 0
      for (let i = 0; i < rounds; i++) {
        const r = await callOnce(gateway, model, lever.build(PROMPTS[i % PROMPTS.length]))
        if (r.err) continue
        anySuccess = true
        total += 1
        if (isEarlyStop(r)) early += 1
      }
      const rate = total ? `${Math.round((early / total) * 100)}%` : "n/a"
      console.log(
        `${lever.label.padEnd(30)} | ${model.replace("dumate/", "").padEnd(14)} | ${String(total).padStart(4)} | ${String(early).padStart(4)} | ${rate}`,
      )
    }
  }

  if (!anySuccess) {
    console.error("\n一次请求都没成功 —— 检查 magpie 是否在跑、模型名是否正确。")
    return 1
  }
  console.log("")
  console.log("读表须知（2026-12-03 实测校正）：")
  console.log("  · `tool_choice` 上游是认的 —— 非流式下 required 能给到工具调用，none 能阻止。")
  console.log("  · 但 required 不是可靠修复：流式 n=20 时 sol 有帮助、astra 反而更差。")
  console.log("  · stream:false 档早停率与流式相当 → 早停不是流式路径特有的。")
  console.log("  · 同一条请求连发多次不会自愈 → 重试只能靠概率，不是修复。")
  console.log("  · 工具集规模不是因素：21/5/2/1 个工具都在 36~71% 区间随机波动，无单调关系。")
  console.log("  · 每格 n<20 时只写「观察到」，不要写方向性结论（见 AGENTS 坑 45）。")
  return 0
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  } catch {
    return false
  }
})()
if (invokedDirectly) process.exit(await main(process.argv))
