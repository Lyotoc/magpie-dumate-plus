// tests/stop-evidence-log.test.mjs —— opt-in 帧骨架日志的三条硬约束
//
// ① 透传字节必须与入流完全一致（不能改坏响应）
// ② TTFB 不变（先 enqueue 再解析；不是「读完再回放」＝坑 8 / 坑 43 的红线）
// ③ 只记结构，不记正文（隐私）
// ④ 文件有界（不无限增长）

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  tapSkeleton,
  appendEvidence,
  readEvidenceLog,
  buildEvidenceEntry,
  MAX_ENTRIES,
} from "../src/stop-evidence-log.mjs"

function streamOf(chunks) {
  const enc = new TextEncoder()
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch))
      c.close()
    },
  })
}

async function readAll(stream) {
  const dec = new TextDecoder()
  let out = ""
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += dec.decode(value, { stream: true })
  }
  out += dec.decode()
  return out
}

const sse = (...frames) => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n"
const CONTENT = (t) => ({ choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })
const FINISH = (r) => ({ choices: [{ index: 0, delta: {}, finish_reason: r }] })

// ── ① 透传逐字节一致 ─────────────────────────────────────────────────

test("tapSkeleton：输出与输入逐字节完全一致（含多行 data / CRLF / 坏 JSON）", async () => {
  const raw =
    'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\r\n\r\n' +
    "event: ping\n\n" +
    "data: {broken\n\n" +
    "data: [DONE]\n\n"
  const out = await readAll(tapSkeleton(streamOf([raw])))
  assert.equal(out, raw)
})

test("tapSkeleton：跨块切分的帧也能正确透传", async () => {
  const raw = sse(CONTENT("一二三"), FINISH("stop"))
  const chunks = [raw.slice(0, 17), raw.slice(17, 40), raw.slice(40)]
  const out = await readAll(tapSkeleton(streamOf(chunks)))
  assert.equal(out, raw)
})

// ── ② TTFB：先转发后解析 ────────────────────────────────────────────

test("tapSkeleton：第一块在上游关闭前就吐给下游（不缓冲整个响应）", async () => {
  const enc = new TextEncoder()
  let upstreamClose = null
  const upstream = new ReadableStream({
    start(c) {
      upstreamClose = c
      c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"早"}}]}\n\n'))
    },
  })
  const tapped = tapSkeleton(upstream)
  const reader = tapped.getReader()
  const first = await reader.read()
  assert.equal(first.done, false, "第一块必须在流结束前可用")
  assert.match(new TextDecoder().decode(first.value), /早/)
  upstreamClose.close()
  for (;;) {
    const { done } = await reader.read()
    if (done) break
  }
})

// ── ③ 只记结构 ──────────────────────────────────────────────────────

test("tapSkeleton：骨架里只有键名/计数，没有正文", async () => {
  let got = null
  const secret = "SECRET-BODY-MUST-NOT-BE-LOGGED"
  await readAll(tapSkeleton(streamOf([sse(CONTENT(secret), FINISH("stop"))]), { onDone: (s) => { got = s } }))
  assert.ok(got)
  assert.equal(got.finish, "stop")
  assert.equal(got.tool_call_frames, 0)
  assert.equal(got.content_chars, secret.length, "只给字数")
  const text = JSON.stringify(got)
  assert.equal(text.includes(secret), false, "正文不许进骨架")
})

test("tapSkeleton：tool_calls 帧与 usage 键被计数/记录", async () => {
  let got = null
  const raw =
    sse(
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_file", arguments: "" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"/etc/secret"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
    )
  await readAll(tapSkeleton(streamOf([raw]), { onDone: (s) => { got = s } }))
  assert.equal(got.finish, "tool_calls")
  assert.equal(got.tool_call_frames, 2)
  assert.deepEqual(got.usage_keys, ["completion_tokens", "prompt_tokens", "total_tokens"])
  assert.equal(JSON.stringify(got).includes("/etc/secret"), false, "工具参数值不许进日志")
  assert.equal(JSON.stringify(got).includes("read_file"), false, "工具名不许进日志")
})

test("tapSkeleton：上游报错时错误透传给下游（不吞）", async () => {
  const boom = new ReadableStream({
    start(c) {
      c.error(new Error("upstream broke"))
    },
  })
  await assert.rejects(() => readAll(tapSkeleton(boom)), /upstream broke/)
})

// ── ④ 文件有界 ──────────────────────────────────────────────────────

test("appendEvidence：条数有上限，超出只留最新 MAX_ENTRIES 条", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-evid-"))
  const file = join(dir, "log.jsonl")
  try {
    for (let i = 0; i < MAX_ENTRIES + 12; i++) appendEvidence({ i }, { file })
    const rows = readEvidenceLog(file)
    assert.equal(rows.length, MAX_ENTRIES)
    assert.equal(rows.at(-1).i, MAX_ENTRIES + 11, "保留的是最新的")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("appendEvidence：超过字节上限时整体重写而不是无限追加", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-evid-"))
  const file = join(dir, "log.jsonl")
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify({ pad: "x".repeat(2000) }) + "\n")
    for (let i = 0; i < 5; i++) appendEvidence({ i, pad: "y".repeat(2000) }, { file, maxBytes: 3000 })
    const rows = readEvidenceLog(file)
    assert.ok(rows.length < 5, "应当因超限被裁剪")
    assert.ok(statSync(file).size < 3000 * 3, "文件不该无界增长")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readEvidenceLog：坏行跳过，不抛", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-evid-"))
  const file = join(dir, "log.jsonl")
  try {
    writeFileSync(file, '{"a":1}\nNOT-JSON\n{"b":2}\n')
    const rows = readEvidenceLog(file)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].a, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("appendEvidence：写不进去返回 false，不抛（主流程不受影响）", () => {
  assert.equal(appendEvidence({ x: 1 }, { file: join(tmpdir(), "\u0000bad", "x.jsonl") }), false)
})

// ── 判定 ────────────────────────────────────────────────────────────

test("buildEvidenceEntry：stop + 0 工具 = suspicious；tool_calls 不是", () => {
  const body = JSON.stringify({ model: "dumate/gpt-6-1-sol", tools: [{ type: "function", function: { name: "t" } }] })
  const a = buildEvidenceEntry({ requestBody: body, skeleton: { finish: "stop", tool_call_frames: 0 } })
  assert.equal(a.suspicious, true)
  assert.equal(a.model, "gpt-6-1-sol", "provider 前缀应剥掉")
  const b = buildEvidenceEntry({ requestBody: body, skeleton: { finish: "tool_calls", tool_call_frames: 2 } })
  assert.equal(b.suspicious, false)
  const c = buildEvidenceEntry({ requestBody: body, skeleton: { finish: null, tool_call_frames: 0 } })
  assert.equal(c.suspicious, true, "缺收尾帧也算可疑")
})

test("buildEvidenceEntry：记录里没有请求正文 / 提示词", () => {
  const body = JSON.stringify({
    model: "gpt-6-2-astra",
    tools: [{ type: "function", function: { name: "mcp__srv__tool" } }],
    messages: [{ role: "user", content: "USER-SECRET" }],
  })
  const e = buildEvidenceEntry({ requestBody: body, skeleton: { finish: "stop", tool_call_frames: 0 } })
  const text = JSON.stringify(e)
  assert.equal(text.includes("USER-SECRET"), false)
  assert.equal(text.includes("mcp__srv__tool"), false)
})
// ── 与 think 剥离的叠加（回归：两条分支曾经互斥，门控模型记不到）────────
// 门控模型走 scrubThinkSSE 分支时原本直接 return，evidence_log 永远不会生效。
// 这个 bug 是端到端跑出来的，不是单测能发现的 —— 所以在这里锁死。

test("门控模型：think 剥离与帧骨架日志可以叠加，且日志记的是剥离后的骨架", async () => {
  const { createChatFetch } = await import("../src/chat.mjs")
  const { GATEWAY_BASE } = await import("../src/context.mjs")
  const { mkdtempSync: mk, rmSync: rm } = await import("node:fs")
  const { tmpdir: td } = await import("node:os")

  const dir = mk(join(td(), "evid-e2e-"))
  const logFile = join(dir, "log.jsonl")
  try {
    const frames = [
      { choices: [{ index: 0, delta: { content: "<think>SECRET-REASONING</think>正文八个字" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]
    const enc = new TextEncoder()
    const cf = createChatFetch({
      tokenManager: { async getBearer() { return "T" }, invalidate() {} },
      deviceId: "d", accountId: "a", creds: { cookieHeader: "bce-sessionid=F" },
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (const f of frames) c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`))
              c.enqueue(enc.encode("data: [DONE]\n\n"))
              c.close()
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      getEvidenceLog: () => true,
    })
    const res = await cf(`${GATEWAY_BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "dumate/gpt-6-1-sol", stream: true, tools: [{ type: "function", function: { name: "t" } }], messages: [{ role: "user", content: "hi" }] }),
    })
    const out = await readAll(res.body)
    assert.equal(out.includes("SECRET-REASONING"), false, "think 必须被剥离")

    // 等 onDone 落盘
    await new Promise((r) => setTimeout(r, 120))
    const rows = readEvidenceLog(logFile)
    // 上面用的是默认路径，这里直接读默认路径
    const rowsDefault = readEvidenceLog()
    const all = rows.length ? rows : rowsDefault
    assert.ok(all.length > 0, "门控模型上开关打开时必须记到一条")
    const last = all.at(-1)
    assert.equal(last.response.finish, "stop")
    assert.equal(last.response.tool_call_frames, 0)
    assert.equal(last.suspicious, true, "stop + 0 工具应当标记为可疑")
    const text = JSON.stringify(last)
    assert.equal(text.includes("SECRET-REASONING"), false)
    assert.equal(text.includes("正文八个字"), false)
  } finally {
    rm(dir, { recursive: true, force: true })
    try {
      rm(join(process.env.HOME ?? process.env.USERPROFILE, ".cache", "magpie", "plugin-store-stopevidence-dumate.jsonl"), { force: true })
    } catch {}
  }
})
