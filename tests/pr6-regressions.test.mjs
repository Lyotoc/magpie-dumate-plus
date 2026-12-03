// tests/pr6-regressions.test.mjs —— 锁住 issue #7 记的三条 PR #6 缺陷，确保不被重新引入
//
// 背景：PR #6 被拒绝且未合并。它的三个实现问题由报者在 #7 记录。
// main 本来就没有这些代码，但「现在没有」不等于「以后不会有人加回来」——
// 这三条都是用测试表达最省事的那类契约：
//
//   finding 1：诊断日志不许含 assistant 正文（PR 版有 snippet: content.slice(0,160)）
//   finding 2：缓冲上限不许因为「见过 finish 标记」就跳过（PR 版 sawFinish 后 continue）
//   finding 3：不许把调用方的 tool_choice 改写成 "required"（PR 版无条件改）
//
// 这些测试跑在 main 上，测的是**当前实现的行为**，不依赖 PR #6 的代码。

import test from "node:test"
import assert from "node:assert/strict"

import { buildEvidenceEntry } from "../src/stop-evidence-log.mjs"
import { rewriteChatBody } from "../src/chat.mjs"

// ── finding 1：诊断日志只记结构，不记正文 ────────────────────────────

test("finding 1：帧骨架里不含正文，只有字数", () => {
  const SENTINEL = "SENTINEL_DO_NOT_LOG_9f3a"
  const entry = buildEvidenceEntry({
    requestBody: JSON.stringify({ model: "gpt-6-1-sol", messages: [{ role: "user", content: SENTINEL }] }),
    skeleton: { finish: "stop", tool_call_frames: 0, content_chars: SENTINEL.length, saw_done: true },
  })
  const text = JSON.stringify(entry)
  assert.equal(text.includes(SENTINEL), false, "请求/响应正文都不许出现在日志事件里")
  assert.equal(entry.response.content_chars, SENTINEL.length, "只许记字数")
  assert.equal(entry.suspicious, true, "0 工具 + stop 应判为可疑")
})

test("finding 1：事件里不许出现 content/text/prompt/snippet/authorization/cookie 字段", () => {
  const SENTINEL = "SYNTHETIC_RESPONSE_TEXT_abc123"
  const entry = buildEvidenceEntry({
    requestBody: JSON.stringify({
      model: "gpt-6-1-sol",
      messages: [
        { role: "system", content: SENTINEL },
        { role: "user", content: SENTINEL },
      ],
      tools: [{ type: "function", function: { name: "example", parameters: { type: "object", properties: {} } } }],
    }),
    skeleton: { finish: "stop", tool_call_frames: 0, content_chars: SENTINEL.length, saw_done: true },
  })
  const text = JSON.stringify(entry)
  assert.equal(text.includes(SENTINEL), false, "哨兵不许出现")
  for (const key of ["content", "text", "prompt", "snippet", "authorization", "cookie"]) {
    assert.equal(new RegExp('"' + key + '"\\s*:').test(text), false, "事件里不许有 " + key + " 字段")
  }
})

// ── finding 3：不许改写 tool_choice ───────────────────────────────────

const chatBody = (extra = {}) =>
  JSON.stringify({
    model: "gpt-6-1-sol",
    messages: [{ role: "user", content: "Answer only; do not use tools." }],
    tools: [{ type: "function", function: { name: "example", parameters: { type: "object", properties: {} } } }],
    ...extra,
  })

test("finding 3：tool_choice=none 原样透传，绝不被改成 required", async () => {
  const { text } = await rewriteChatBody(chatBody({ tool_choice: "none" }))
  assert.equal(JSON.parse(text).tool_choice, "none", "显式 none 被改写了")
})

test("finding 3：指名某个工具的 tool_choice 原样保留", async () => {
  const named = { type: "function", function: { name: "example" } }
  const { text } = await rewriteChatBody(chatBody({ tool_choice: named }))
  assert.deepEqual(JSON.parse(text).tool_choice, named)
})

test("finding 3：tool_choice=auto 不会被改成 required", async () => {
  const { text } = await rewriteChatBody(chatBody({ tool_choice: "auto" }))
  assert.equal(JSON.parse(text).tool_choice, "auto")
})

test("finding 3：完全没有 tool_choice 时不许凭空加一个", async () => {
  const { text } = await rewriteChatBody(chatBody())
  assert.equal("tool_choice" in JSON.parse(text), false, "调用方没给就不许加")
})

// ── finding 2：缓冲上限契约（当前实现不缓冲，用行为断言表达）─────────

test("finding 2：main 不在 fetch 里读流 —— 请求改写是纯同步的，不产生缓冲状态", async () => {
  // PR #6 的问题来自「在 fetch 里读完流再判断」。main 的 rewriteChatBody 只改 body 文本，
  // 返回 { text, changed }，没有任何 reader/缓冲字段 —— 这是结构上的保证。
  const out = await rewriteChatBody(chatBody({ max_tokens: 100 }))
  assert.equal(typeof out.text, "string")
  assert.equal(typeof out.changed, "boolean")
  for (const forbidden of ["buffer", "reader", "truncated", "sawFinish", "capBytes"]) {
    assert.equal(forbidden in out, false, `返回值里不许有 ${forbidden}（那是响应侧缓冲的标志）`)
  }
})

test("finding 2：源码里不存在「见过 finish 就跳过上限检查」的模式", async () => {
  const { readFileSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const root = fileURLToPath(new URL("..", import.meta.url))
  for (const rel of ["src/chat.mjs", "src/stop-evidence-log.mjs"]) {
    const src = readFileSync(root + rel, "utf8")
    // PR #6 的写法：先设 sawFinish，然后 if (sawFinish) continue 跳过大小检查
    assert.equal(
      /if\s*\(\s*sawFinish\s*\)\s*continue/.test(src),
      false,
      `${rel} 出现了「见过 finish 就 continue」的写法（PR #6 的 finding 2）`,
    )
  }
})
