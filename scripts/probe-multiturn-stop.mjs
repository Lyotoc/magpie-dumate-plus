#!/usr/bin/env node
// scripts/probe-multiturn-stop.mjs —— 多轮工具循环下的早停率（真实使用场景）
//
// 为什么需要这个而不是 probe-narration-stop.mjs：那个测的是「单轮请求会不会早停」，
// 而用户真正遇到问题是在「调了工具 → 拿到结果 → 该继续却停了」的循环里。
//
// ⚠️ 判据必须用 toolFrames==0 且 finish=stop，**不能**用「正文像不像计划」来猜。
// 2026-12-03 踩过：上一版用 looksLikePlan 正则，不像计划的输出直接算「完成」，
// 于是测出「0 次早停、6/6 全部走完」的假象；改用硬判据后同一批任务是 60~67% 早停、
// 0/6 走完。这是坑 45 的第三种形态：判据写错，结论会反方向。
//
// 用法：
//   node scripts/probe-multiturn-stop.mjs            # 每模型 8 个任务
//   node scripts/probe-multiturn-stop.mjs --tasks 12
//   node scripts/probe-multiturn-stop.mjs --models dumate/gpt-6-1-sol
//
// 退出码：0 = 跑完（不论早停多少，这是观察不是门禁）；1 = 一次都没成功。
//
// 上一个版本（.realistic.mjs）有判定缺陷：它用 looksLikePlan 正则判断是不是早停，
// 不像"计划"的输出直接算"完成"—— 那把真正的早停漏掉了。这里改用硬判据：
// **toolFrames==0 且 finish=stop** 就是早停，不管正文写了什么。
//
// 同时区分两件事：① 第一轮就早停（用户直接看到"没动静"）；
// ② 工具循环进行中早停（用户看到"做了一半停住"）。
import { CODEX_TOOLS } from "./probe-narration-stop.mjs"

const GW = "http://127.0.0.1:3425/v1/chat/completions"

const SYS = [
  "You are Codex, a coding agent running in a sandboxed environment.",
  "You have access to tools for reading/writing files and running commands.",
  "",
  "How you work:",
  "- Before each tool call, write one short sentence describing what you are about to do.",
  "- Then make the tool call.",
  "- After a tool result comes back, decide the next step and continue.",
].join("\n")

async function turn(model, messages) {
  const body = {
    model, stream: true, max_tokens: 1500, temperature: 0.3,
    tools: CODEX_TOOLS, tool_choice: "auto", messages,
  }
  let res
  try {
    res = await fetch(GW, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  } catch (e) {
    return { err: e?.message ?? String(e) }
  }
  if (!res.ok) return { err: `HTTP ${res.status}` }
  const rd = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ""
  let content = ""
  let finish = null
  const calls = []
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
      if (p === "[DONE]") continue
      let o
      try { o = JSON.parse(p) } catch { continue }
      const ch = o.choices?.[0]
      if (!ch) continue
      const d = ch.delta || {}
      if (typeof d.content === "string") content += d.content
      for (const tc of d.tool_calls || []) {
        const idx = tc.index ?? 0
        const cur = (calls[idx] ??= { id: "", name: "", args: "" })
        if (tc.id) cur.id = tc.id
        if (tc.function?.name) cur.name = tc.function.name
        if (tc.function?.arguments) cur.args += tc.function.arguments
      }
      if (ch.finish_reason) finish = ch.finish_reason
    }
  }
  return { content, finish, calls: calls.filter(Boolean), isEarly: calls.filter(Boolean).length === 0 && (finish === "stop" || finish == null) }
}

/**
 * 早停判据（**唯一**判据，不许用「正文像不像计划」来猜）。
 * 0 工具调用 + finish 是 stop 或缺失 = 早停。
 * 注意 finish=length 不算（那是预算不足，另一类问题）。
 */
export function isEarlyStop({ err, toolFrames, finish } = {}) {
  if (err) return false
  return toolFrames === 0 && (finish === "stop" || finish == null)
}

/**
 * 一轮响应的帧累积器。与 turn() 内部逻辑同构，但可独立喂字符串，便于测试。
 */
export function makeTurnTally() {
  const state = { buf: "", content: "", finish: null, calls: [] }
  return {
    push(chunkText) {
      state.buf += chunkText
      let i
      while ((i = state.buf.indexOf("\n\n")) >= 0) {
        const frame = state.buf.slice(0, i)
        state.buf = state.buf.slice(i + 2)
        if (!frame.startsWith("data: ")) continue
        const payload = frame.slice(6).trim()
        if (payload === "[DONE]") continue
        let obj
        try {
          obj = JSON.parse(payload)
        } catch {
          continue
        }
        const ch = obj.choices?.[0]
        if (!ch) continue
        const d = ch.delta || {}
        if (typeof d.content === "string") state.content += d.content
        for (const tc of d.tool_calls || []) {
          const idx = tc.index ?? 0
          const cur = (state.calls[idx] ??= { id: "", name: "", args: "" })
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name = tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
        }
        if (ch.finish_reason) state.finish = ch.finish_reason
      }
    },
    result() {
      const calls = state.calls.filter(Boolean)
      const toolFrames = calls.length
      return {
        content: state.content,
        finish: state.finish,
        calls,
        toolFrames,
        isEarlyStop: isEarlyStop({ toolFrames, finish: state.finish }),
      }
    },
  }
}

/** 该不该结束这个任务的循环：早停要断（任务失败），无工具也算收尾，有工具继续。 */
export function shouldBreakTask({ isEarlyStop, calls } = {}) {
  return isEarlyStop === true || !Array.isArray(calls) || calls.length === 0
}

const fakeResult = (name, args) => {
  if (name === "shell") return "$ ls\nsrc/\ntests/\npackage.json\nREADME.md\n"
  let p = "file"
  try { p = JSON.parse(args || "{}").path ?? "file" } catch {}
  return `contents of ${p}: export const x = 1\n`
}

const TASKS = [
  "找出 src/ 下的所有 .mjs 文件，读其中一个，然后告诉我它导出了什么。",
  "读 package.json，告诉我版本号和主入口文件。",
  "列出目录结构，然后读取 README.md 的前几行。",
]

const MAX_TURNS = 6
const argOf = (flag, dflt) => {
  const i = process.argv.indexOf(flag)
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt
}
const N = Number(argOf("--tasks", "8")) || 8
const MODELS = argOf("--models", "").split(",").filter(Boolean).length
  ? argOf("--models", "").split(",").map((x) => x.trim()).filter(Boolean)
  : ["dumate/gpt-6-1-sol", "dumate/gpt-6-2-astra"]

console.log(`修正版多轮测量（${N} 个任务/模型，最多 ${MAX_TURNS} 轮）`)
console.log(`判据：toolFrames==0 且 finish=stop/缺失 = 早停（不管正文写什么）\n`)
console.log("模型           | 任务 | 总轮 | 首轮早停 | 循环中早停 | 早停率 | 完成")
console.log("---------------+------+------+----------+------------+--------+------")

for (const model of MODELS) {
  let tasks = 0, totalTurns = 0, firstEarly = 0, midEarly = 0, done = 0
  for (let i = 0; i < N; i++) {
    const messages = [
      { role: "system", content: SYS },
      { role: "user", content: TASKS[i % TASKS.length] },
    ]
    let finished = false
    tasks++
    for (let t = 0; t < MAX_TURNS; t++) {
      const r = await turn(model, messages)
      if (r.err) { totalTurns++; continue }
      totalTurns++

      if (r.isEarly) {
        if (t === 0) firstEarly++
        else midEarly++
        break // 回合结束，任务没做完
      }
      if (r.calls.length === 0) { finished = true; break } // 有正文无工具：正常收尾

      messages.push({
        role: "assistant",
        content: r.content || null,
        tool_calls: r.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args || "{}" } })),
      })
      for (const c of r.calls) messages.push({ role: "tool", tool_call_id: c.id, content: fakeResult(c.name, c.args) })
    }
    if (finished) done++
  }
  const earlyTotal = firstEarly + midEarly
  console.log(
    `${model.replace("dumate/", "").padEnd(14)} | ${String(tasks).padStart(4)} | ${String(totalTurns).padStart(4)} | ${String(firstEarly).padStart(8)} | ${String(midEarly).padStart(10)} | ${`${Math.round((earlyTotal / Math.max(1, totalTurns)) * 100)}%`.padStart(6)} | ${done}/${tasks}`,
  )
}