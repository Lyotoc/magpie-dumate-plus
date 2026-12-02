// tests/verify-evidence-log.test.mjs —— 端到端验收脚本的判定逻辑（不联网）
//
// 这个脚本自身是「验收工具」，它的判定逻辑必须被测死 —— 否则它可能
// 对着一个坏掉的开关报「通过」（2026-12-03 的教训：判据本身没被验证）。

import test from "node:test"
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  judge,
  summarizeLog,
  makeSseTally,
  evidenceLogPath,
  readLog,
  NARRATE_SYSTEM,
} from "../scripts/verify-evidence-log.mjs"

// ── judge：两条硬验收 ────────────────────────────────────────────────

test("judge：关掉零写入 + 打开有记录 + 早停率不漂 → 通过", () => {
  const v = judge({ offLogCount: 0, onLogCount: 8, offEarlyRate: 0.5, onEarlyRate: 0.6 })
  assert.equal(v.ok, true, v.reasons.join("; "))
})

test("judge：关掉时仍写日志 → 不通过（零代价的前提被破坏）", () => {
  const v = judge({ offLogCount: 3, onLogCount: 8, offEarlyRate: 0.5, onEarlyRate: 0.5 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /关掉开关时仍写了 3 条/)
})

test("judge：打开后一条都没记到 → 不通过（旁路没工作）", () => {
  const v = judge({ offLogCount: 0, onLogCount: 0, offEarlyRate: 0.5, onEarlyRate: 0.5 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /一条都没记到/)
})

test("judge：开日志导致早停率大幅漂移 → 不通过（说明不是纯旁路）", () => {
  const v = judge({ offLogCount: 0, onLogCount: 8, offEarlyRate: 0.2, onEarlyRate: 0.9 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /漂移 70 个百分点/)
})

test("judge：漂移在阈值内 → 通过（阈值默认 25 个百分点）", () => {
  assert.equal(judge({ offLogCount: 0, onLogCount: 1, offEarlyRate: 0.5, onEarlyRate: 0.74 }).ok, true)
  assert.equal(judge({ offLogCount: 0, onLogCount: 1, offEarlyRate: 0.5, onEarlyRate: 0.76 }).ok, false)
})

test("judge：有一档没成功请求 → 不通过（不能拿 n/a 当通过）", () => {
  const v = judge({ offLogCount: 0, onLogCount: 0, offEarlyRate: null, onEarlyRate: 0.5 })
  assert.equal(v.ok, false)
  assert.match(v.reasons.join(" "), /无法比较早停率/)
})

// ── summarizeLog：形状与泄露 ─────────────────────────────────────────

test("summarizeLog：正常骨架，不算泄露", () => {
  const s = summarizeLog([
    { suspicious: true, model: "gpt-6-1-sol", request: { tool_count: 2 }, response: { finish: "stop", tool_call_frames: 0 } },
    { suspicious: false, model: "gpt-6-2-astra", request: { tool_count: 1 }, response: { finish: "tool_calls", tool_call_frames: 1 } },
  ])
  assert.equal(s.count, 2)
  assert.equal(s.suspicious, 1)
  assert.equal(s.hasFinish, true)
  assert.equal(s.hasRequestShape, true)
  assert.equal(s.leaks, false)
})

test("summarizeLog：出现 content 字段 → 判为泄露", () => {
  const s = summarizeLog([{ suspicious: true, request: { tool_count: 1 }, response: { finish: "stop" }, content: "SECRET" }])
  assert.equal(s.leaks, true)
})

test("summarizeLog：出现 authorization / cookie → 判为泄露", () => {
  assert.equal(summarizeLog([{ authorization: "Bearer x", response: {}, request: {} }]).leaks, true)
  assert.equal(summarizeLog([{ cookie: "a=b", response: {}, request: {} }]).leaks, true)
})

test("summarizeLog：缺 response.finish 或 request.tool_count → 形状不合格", () => {
  assert.equal(summarizeLog([{ suspicious: false, request: { tool_count: 1 }, response: {} }]).hasFinish, false)
  assert.equal(summarizeLog([{ suspicious: false, request: {}, response: { finish: "stop" } }]).hasRequestShape, false)
})

test("summarizeLog：空数组不抛", () => {
  const s = summarizeLog([])
  assert.equal(s.count, 0)
  assert.equal(s.hasFinish, true, "空数组的 every 为 true —— 调用方应结合 count 判断")
})

// ── makeSseTally：早停判定 ───────────────────────────────────────────

test("makeSseTally：stop + 0 工具 = 早停", () => {
  const t = makeSseTally()
  t.push('data: {"choices":[{"delta":{"content":"I will read it."},"finish_reason":null}]}\n\n')
  t.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
  t.push("data: [DONE]\n\n")
  const r = t.result()
  assert.equal(r.finish, "stop")
  assert.equal(r.toolFrames, 0)
  assert.equal(r.early, true)
  assert.equal(r.contentChars, "I will read it.".length)
})

test("makeSseTally：有工具调用就不算早停", () => {
  const t = makeSseTally()
  t.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":null}]}\n\n')
  t.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
  const r = t.result()
  assert.equal(r.toolFrames, 1)
  assert.equal(r.early, false)
})

test("makeSseTally：跨块切分的帧能正确拼回", () => {
  const t = makeSseTally()
  const frame = 'data: {"choices":[{"delta":{"content":"跨块"},"finish_reason":null}]}\n\n'
  t.push(frame.slice(0, 20))
  t.push(frame.slice(20))
  t.push('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n')
  const r = t.result()
  assert.equal(r.contentChars, 2)
  assert.equal(r.finish, "stop")
})

test("makeSseTally：坏 JSON 不影响后续帧", () => {
  const t = makeSseTally()
  t.push("data: {broken\n\n")
  t.push('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n')
  assert.equal(t.result().finish, "tool_calls")
})

// ── 路径与系统提示 ───────────────────────────────────────────────────

test("evidenceLogPath：落在 ~/.cache/magpie（规矩 ①）", () => {
  const p = evidenceLogPath()
  assert.match(p, /plugin-store-stopevidence-dumate\.jsonl$/)
  assert.ok(p.includes(".cache"), "必须在 ~/.cache/magpie 下")
})

test("readLog：文件不存在返回空数组，不抛", () => {
  assert.deepEqual(readLog(join(tmpdir(), "no-such-dir-xyzzy", "x.jsonl")), [])
})

test("NARRATE_SYSTEM：必须是触发面措辞（先叙述）", () => {
  assert.match(NARRATE_SYSTEM, /Before each tool call, write one short sentence/i)
  assert.equal(/Emit tool calls when action is needed/.test(NARRATE_SYSTEM), false)
})
