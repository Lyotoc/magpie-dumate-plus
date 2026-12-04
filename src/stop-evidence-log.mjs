// src/stop-evidence-log.mjs —— opt-in 的「帧骨架」日志（默认关）
//
// 为什么要有它：issue #5 的「narration-only stop」（`finish=stop` + 0 tool_calls）
// 我们这边复现不出来（49 次真实请求 + 1826 个归档 0 命中），而对方机器没开
// magpie 的请求归档，于是拿不到任何能对照的样本。这个开关让**失败的那一刻**就被记下来，
// 而且记的内容足以复现、不足以泄露。
//
// 三条硬约束（写错了就是坑 8 / 坑 43 的复发）：
//   ① **不读流**。这里做的是**逐块透传**：每块原样 `enqueue` 后立刻转发，不缓冲整个响应、
//      不 `getReader()` 读完再回放。所以 TTFB 不变（有测试锁）。
//   ② **默认关**。关着的时候**完全不包流**，连函数调用都不发生 —— 零代价。
//   ③ **只记结构，不记正文**。字段口径与 `scripts/collect-stop-evidence.mjs` 一致：
//      帧的键名/顺序/`finish_reason`/`tool_calls` 数/`usage` 键/`[DONE]` 位置，
//      正文与推理只记**字数**。
//
// 产物：`~/.cache/magpie/plugin-store-stopevidence-dumate.jsonl`，每行一条，
// 超过上限就截断重来（永不无限增长）。

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"

import { summarizeRequest } from "../scripts/collect-stop-evidence.mjs"

/** 单文件上限；超了直接删掉重来（这是诊断日志，不是账本）。 */
export const MAX_LOG_BYTES = 512 * 1024
/** 最多保留多少条；到顶上就丢掉最旧的（整体重写，不做行内拼接）。 */
export const MAX_ENTRIES = 40

/** 日志文件路径（只在 `~/.cache/magpie` 下 —— 规矩 ①）。 */
export function evidenceLogPath() {
  return join(homedir(), ".cache", "magpie", "plugin-store-stopevidence-dumate.jsonl")
}

/**
 * 逐块透传同时在旁路累积帧骨架。
 *
 * **透传语义**：返回的流吐出的字节与入流**完全一致**（有测试逐字节比对）；
 * 解析失败一律吞掉，绝不影响主流程。
 *
 * @param {ReadableStream<Uint8Array>} stream 上游 body
 * @param {{ onDone?: (skeleton: object) => void }} [o]
 * @returns {ReadableStream<Uint8Array>}
 */
export function tapSkeleton(stream, { onDone } = {}) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const sk = {
    frames: 0,
    finish: null,
    toolCallFrames: 0,
    contentChars: 0,
    reasoningChars: 0,
    sawDone: false,
    deltaKeyOrder: [],
    usageKeys: null,
    badJson: 0,
    nonDataLines: 0,
  }
  let buffer = ""

  const parseFrame = (frame) => {
    const lines = frame.split(/\r?\n/)
    for (const line of lines) {
      if (!line.startsWith("data:")) {
        if (line.trim() !== "") sk.nonDataLines += 1
        continue
      }
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") {
        sk.sawDone = true
        continue
      }
      let obj
      try {
        obj = JSON.parse(payload)
      } catch {
        sk.badJson += 1
        continue
      }
      sk.frames += 1
      const choice = obj?.choices?.[0]
      const delta = choice?.delta ?? choice?.message ?? {}
      const keys = Object.keys(delta).sort()
      if (keys.length && sk.deltaKeyOrder.length < 60) sk.deltaKeyOrder.push(keys.join("+"))
      if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length) {
        sk.toolCallFrames += Math.max(1, delta.tool_calls.length)
      }
      if (typeof delta?.content === "string") sk.contentChars += delta.content.length
      if (typeof delta?.reasoning_content === "string") sk.reasoningChars += delta.reasoning_content.length
      if (choice?.finish_reason) sk.finish = choice.finish_reason
      if (obj?.usage && !sk.usageKeys) sk.usageKeys = Object.keys(obj.usage).sort()
    }
  }

  const drain = (final) => {
    for (;;) {
      const m = /\r?\n\r?\n/.exec(buffer)
      if (!m) break
      const frame = buffer.slice(0, m.index)
      buffer = buffer.slice(m.index + m[0].length)
      parseFrame(frame)
    }
    if (final && buffer) {
      parseFrame(buffer)
      buffer = ""
    }
  }

  return new ReadableStream({
    async start(controller) {
      const reader = stream.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          // ① 先透传（这一步决定 TTFB，必须先做）
          controller.enqueue(value)
          // ② 再旁路解析；任何异常都不许影响已经转发出去的字节
          try {
            buffer += decoder.decode(value, { stream: true })
            drain(false)
          } catch {
            // 解析失败不影响透传
          }
        }
        try {
          buffer += decoder.decode()
          drain(true)
        } catch {
          // 同上
        }
        try {
          onDone?.({
            frames: sk.frames,
            finish: sk.finish,
            tool_call_frames: sk.toolCallFrames,
            content_chars: sk.contentChars,
            reasoning_chars: sk.reasoningChars,
            saw_done: sk.sawDone,
            delta_key_order: sk.deltaKeyOrder,
            usage_keys: sk.usageKeys,
            bad_json_frames: sk.badJson,
            non_data_lines: sk.nonDataLines,
          })
        } catch {
          // 记录失败不许影响响应
        }
        controller.close()
      } catch (e) {
        controller.error(e)
      } finally {
        reader.releaseLock?.()
      }
    },
  })
}

/** 读现有日志（坏行跳过）。 */
export function readEvidenceLog(file = evidenceLogPath()) {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

/**
 * 落一条记录。超上限就整体重写成「保留最后 MAX_ENTRIES-1 条 + 新的这条」，
 * 这样文件永远有界，也不会出现半行。
 */
export function appendEvidence(entry, { file = evidenceLogPath(), maxBytes = MAX_LOG_BYTES } = {}) {
  try {
    let keep = readEvidenceLog(file)
    let size = 0
    try {
      size = existsSync(file) ? statSync(file).size : 0
    } catch {
      size = 0
    }
    // 超字节上限：丢掉最旧的，直到「留下的 + 新的一条」放得下（也永远不超过 MAX_ENTRIES 条）
    const lineBytes = (e) => Buffer.byteLength(JSON.stringify(e)) + 1
    const entryBytes = lineBytes(entry)
    while (keep.length && (size > maxBytes || keep.length >= MAX_ENTRIES)) {
      size -= lineBytes(keep[0])
      keep.shift()
    }
    keep.push(entry)
    if (keep.length > MAX_ENTRIES) keep = keep.slice(-MAX_ENTRIES)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    // 整体重写（不做行内追加）—— 文件小、条数少，简单比快更重要
    rmSync(file, { force: true })
    appendFileSync(file, keep.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 })
    return true
  } catch {
    return false // 诊断日志写不进去不该影响主流程
  }
}

/**
 * 组装一条记录：请求结构（来自 collect-stop-evidence 的同一口径）+ 响应骨架。
 * `suspicious` = 本次是否就是 issue #5 描述的那种收尾。
 */
export function buildEvidenceEntry({ requestBody, skeleton, model, now = new Date() }) {
  const finish = skeleton?.finish ?? null
  const toolCallFrames = skeleton?.tool_call_frames ?? 0
  // requestBody 通常是 JSON 字符串（chat.mjs 里是 finalBody）；也接受已解析对象。
  const body = typeof requestBody === "string" ? safeParse(requestBody) : requestBody
  const summary = summarizeRequest(body)
  return {
    at: now.toISOString(),
    suspicious: toolCallFrames === 0 && (finish === "stop" || finish == null),
    model: model ?? summary.model,
    request: summary,
    response: skeleton ?? null,
  }
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}