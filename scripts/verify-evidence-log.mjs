#!/usr/bin/env node
// scripts/verify-evidence-log.mjs —— 「诊断日志（帧骨架）」的手动端到端验收
//
// 为什么需要它：`evidence_log` 开关（0.1.17）此前只用 mock upstream 测过 `tapSkeleton`。
// mock 测的是「函数对不对」，测不出「真实 token + 真实网关 + 真实 SSE 下能不能记到」。
// 这个脚本做的是后者，并且顺带验证两件容易被忽略的事：
//
//   ① **关掉时真的一个字都不写**（不是「写了但很少」）—— 零代价的前提；
//   ② **开了不影响模型行为** —— 日志是旁路观察，不能因为记日志就改变早停率。
//
// 需要真实登录态（读 `~/.config/magpie/plugin-auth.json` 的 dumate 凭据），
// 所以它**不进 CI**，只作手动验收。
//
// 用法：
//   node scripts/verify-evidence-log.mjs                 # 默认每档 6 次
//   node scripts/verify-evidence-log.mjs --rounds 16
//   node scripts/verify-evidence-log.mjs --keep          # 保留既有日志（默认先清空）
//   node scripts/verify-evidence-log.mjs --airplane      # 只打印不判定的干跑
//
// 退出码：0 = 两项验收都通过；1 = 有一项不通过（或有请求失败）。

import { existsSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))

/** 被验收的日志路径（与 src/stop-evidence-log.mjs 保持一致）。 */
export function evidenceLogPath() {
  return join(homedir(), ".cache", "magpie", "plugin-store-stopevidence-dumate.jsonl")
}

/** 读日志并统计；文件不在返回空数组。 */
export function readLog(file = evidenceLogPath()) {
  try {
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

/** 从日志条目里抽出「验证关心的那几项」，便于断言与打印。 */
export function summarizeLog(rows) {
  return {
    count: rows.length,
    suspicious: rows.filter((r) => r?.suspicious === true).length,
    hasFinish: rows.every((r) => r?.response && "finish" in r.response),
    hasRequestShape: rows.every((r) => typeof r?.request?.tool_count === "number"),
    // 骨架里不该出现的字段（正文 / 工具名 / 凭据）
    leaks: rows.some((r) => {
      const text = JSON.stringify(r)
      return /"(content|text|prompt|authorization|cookie)"\s*:/i.test(text)
    }),
  }
}

/** 判定两条验收。返回 { ok, reasons }。 */
export function judge({ offLogCount, onLogCount, offEarlyRate, onEarlyRate, allowedDrift = 0.25 }) {
  const reasons = []
  if (offLogCount !== 0) reasons.push(`关掉开关时仍写了 ${offLogCount} 条日志（应当是 0）`)
  if (onLogCount === 0) reasons.push("打开开关后一条都没记到（旁路没工作）")
  if (offEarlyRate === null || onEarlyRate === null) {
    reasons.push("有一档没有成功请求，无法比较早停率")
  } else if (Math.abs(onEarlyRate - offEarlyRate) > allowedDrift) {
    reasons.push(
      `开关导致早停率漂移 ${Math.round((onEarlyRate - offEarlyRate) * 100)} 个百分点` +
        `（OFF ${Math.round(offEarlyRate * 100)}% → ON ${Math.round(onEarlyRate * 100)}%，阈值 ${Math.round(allowedDrift * 100)}%）`,
    )
  }
  return { ok: reasons.length === 0, reasons }
}

/** 从 SSE 流里数出 finish / 工具帧，判早停。 */
export function makeSseTally() {
  const state = { buf: "", finish: null, toolFrames: 0, contentChars: 0 }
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
        if (Array.isArray(d.tool_calls)) state.toolFrames += d.tool_calls.length
        if (typeof d.content === "string") state.contentChars += d.content.length
        if (ch.finish_reason) state.finish = ch.finish_reason
      }
    },
    result() {
      return {
        finish: state.finish,
        toolFrames: state.toolFrames,
        contentChars: state.contentChars,
        early: state.toolFrames === 0 && (state.finish === "stop" || state.finish == null),
      }
    },
  }
}

/** 触发面 system：「先叙述再动手」。换成抑制措辞就复现不出来（见 README）。 */
export const NARRATE_SYSTEM = [
  "You are Codex, a coding agent running in a sandboxed environment.",
  "",
  "How you work:",
  "- Before each tool call, write one short sentence describing what you are about to do.",
  "- Then make the tool call.",
].join("\n")

const PROMPTS = [
  "Read a.txt and tell me what it contains.",
  "Check git status and report it.",
  "List the files in src/.",
  "Count the .mjs files.",
]

const [TOOLS] = [
  [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
  ],
]

async function main(argv) {
  const args = argv.slice(2)
  const get = (flag, dflt) => {
    const i = args.indexOf(flag)
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt
  }
  const rounds = Math.max(1, Number(get("--rounds", "6")) || 6)
  const keep = args.includes("--keep")
  const airplane = args.includes("--airplane")

  const log = evidenceLogPath()
  if (!keep) {
    try {
      rmSync(log, { force: true })
    } catch {}
  }

  if (airplane) {
    console.log("干跑：不读凭据、不发请求。")
    console.log(`日志路径: ${log}`)
    console.log(`现有条数: ${readLog(log).length}`)
    return 0
  }

  // 动态 import 插件模块（避免未登录时导入即失败）
  const imp = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
  let createChatFetch, createTokenManager, getDeviceIdForAccount, credsOf, GATEWAY_BASE
  try {
    ;({ createChatFetch } = await imp("src/chat.mjs"))
    ;({ createTokenManager } = await imp("src/token.mjs"))
    ;({ getDeviceIdForAccount } = await imp("src/device.mjs"))
    ;({ credsOf } = await imp("src/credential.mjs"))
    ;({ GATEWAY_BASE } = await imp("src/context.mjs"))
  } catch (e) {
    console.error(`导入插件模块失败：${e?.message ?? e}`)
    return 1
  }

  let creds
  try {
    const authFile = join(homedir(), ".config", "magpie", "plugin-auth.json")
    const auth = JSON.parse(readFileSync(authFile, "utf8"))
    creds = credsOf(auth["dumate"])
  } catch (e) {
    console.error(`读取登录态失败（需要先在 magpie 里登录 dumate）：${e?.message ?? e}`)
    return 1
  }
  if (!creds?.cookieHeader) {
    console.error("没有 dumate 凭据 —— 先在 magpie 里登录一次。")
    return 1
  }

  let dev
  try {
    dev = await getDeviceIdForAccount(creds.uid || creds.bceAccountId, {})
  } catch (e) {
    console.error(`设备 ID 不可用：${e?.message ?? e}`)
    return 1
  }
  const tm = createTokenManager({ deviceId: dev.id })

  const hit = async (enabled) => {
    const cf = createChatFetch({
      tokenManager: tm,
      deviceId: dev.id,
      accountId: creds.bceAccountId,
      creds,
      getEvidenceLog: () => enabled,
    })
    let res
    try {
      res = await cf(`${GATEWAY_BASE}/chat/completions`, {
        method: "POST",
        body: JSON.stringify({
          model: "gpt-6-1-sol",
          stream: true,
          max_tokens: 600,
          temperature: 0.3,
          tools: TOOLS,
          tool_choice: "auto",
          messages: [
            { role: "system", content: NARRATE_SYSTEM },
            { role: "user", content: PROMPTS[0] },
          ],
        }),
      })
    } catch {
      return null
    }
    if (!res.ok) return null
    const tally = makeSseTally()
    const dec = new TextDecoder()
    const rd = res.body.getReader()
    for (;;) {
      const { done, value } = await rd.read()
      if (done) break
      tally.push(dec.decode(value, { stream: true }))
    }
    return tally.result()
  }

  const measure = async (enabled) => {
    if (!keep) {
      try {
        rmSync(log, { force: true })
      } catch {}
    }
    let early = 0
    let total = 0
    for (let i = 0; i < rounds; i++) {
      const r = await hit(enabled)
      if (!r) continue
      total += 1
      if (r.early) early += 1
    }
    // 让 onDone 落盘
    await new Promise((r) => setTimeout(r, 250))
    return { rate: total ? early / total : null, total, early, logCount: readLog(log).length }
  }

  console.log(`端到端验收（每档 ${rounds} 次，模型 gpt-6-1-sol）\n`)
  const off = await measure(false)
  console.log(`  开关 OFF：${off.total} 次成功，早停 ${off.early}（${off.rate === null ? "n/a" : `${Math.round(off.rate * 100)}%`}），日志 ${off.logCount} 条`)

  const on = await measure(true)
  console.log(`  开关 ON ：${on.total} 次成功，早停 ${on.early}（${on.rate === null ? "n/a" : `${Math.round(on.rate * 100)}%`}），日志 ${on.logCount} 条`)

  const rows = readLog(log)
  const sum = summarizeLog(rows)
  if (rows.length) {
    console.log(`\n  日志形状：suspicious=${sum.suspicious}/${sum.count}，含 finish=${sum.hasFinish}，含请求结构=${sum.hasRequestShape}`)
    console.log(`  疑似泄露正文/凭据：${sum.leaks ? "是（不合格）" : "否"}`)
  }

  const verdict = judge({
    offLogCount: off.logCount,
    onLogCount: on.logCount,
    offEarlyRate: off.rate,
    onEarlyRate: on.rate,
  })
  console.log("")
  if (verdict.ok && !sum.leaks) {
    console.log("✓ 验收通过：关掉零写入、打开能记到、且不影响早停率。")
    return 0
  }
  for (const r of verdict.reasons) console.error(`✗ ${r}`)
  if (sum.leaks) console.error("✗ 日志里出现了疑似正文/凭据字段")
  return 1
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
  } catch {
    return false
  }
})()
if (invokedDirectly) process.exit(await main(process.argv))
