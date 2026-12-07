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

/**
 * 旁路解析缓冲的硬上限（字符数）。
 *
 * 正常 SSE 每帧几 KB，`

` 一出现就切走，缓冲常态是个位数 KB。
 * 4 MiB 是「明显不正常」的阈值：真到这个量级说明这段流根本没有分隔符
 * （或单帧大得离谱），继续攒只会把内存吃光，而攒下来的东西也解析不出帧。
 *
 * 取值依据：实测 16 MB 无分隔符输入会让 heap 峰值涨到 194 MB；
 * 4 MiB 上限把这部分钉在常数级，且远高于任何真实单帧（最大的 tool 参数帧也只是几十 KB）。
 */
export const MAX_PARSE_BUFFER_CHARS = 4 * 1024 * 1024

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
/** 非负整数才算数；其它一律 null（区分「上游没给」与「上游给了 0」）。 */
const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null)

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
    // usage 的**数值**（issue #27 的建议，2026-12-06）：
    // 报者的样本里，叙述式 stop 的 completion_tokens 是 218~287，而可见正文只有 30~50 字；
    // 正常短答则是 13~29。也就是说「模型想了很久却没输出动作」这个特征，
    // 用 completion/可见正文 的比值比「正文 ≤ N 字」更能区分「想了想就停」和「答得简短」。
    //
    // 只记这三个计数 —— 它们是纯数字，不含任何正文/提示词/工具名，隐私口径不变。
    // 攒够样本就能给出真实分布，而不是继续猜长度阈值（PR #6 就栽在猜上）。
    usagePromptTokens: null,
    usageCompletionTokens: null,
    usageTotalTokens: null,
    badJson: 0,
    nonDataLines: 0,
    // 解析缓冲溢出过：说明这段流不是正常的 SSE（没有 `\n\n` 分隔符），
    // 后续帧不再计入，但**透传始终继续**。记下来是为了让读到证据的人知道
    // 「这份骨架不完整」，而不是把残缺当完整。
    bufferOverflow: false,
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
      // usage 的数值：只取三个整数计数。非整数/缺失一律留 null（不猜、不补 0 ——
      // 补 0 会让「上游没给」和「上游给了 0」混在一起，样本就没法用了）。
      if (obj?.usage) {
        if (sk.usagePromptTokens == null) sk.usagePromptTokens = nonNegInt(obj.usage.prompt_tokens)
        if (sk.usageCompletionTokens == null) sk.usageCompletionTokens = nonNegInt(obj.usage.completion_tokens)
        if (sk.usageTotalTokens == null) sk.usageTotalTokens = nonNegInt(obj.usage.total_tokens)
      }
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
    // ── 解析缓冲的硬上限（issue #7 finding 2 的验收要求）──
    //
    // 报者在 #7 里给未来任何响应侧观察器提的验收条件是「必须有界状态」。
    // 这条对**本模块自己的解析缓冲**同样成立：原来 `drain` 只按 `\n\n` 切帧，
    // 一段不含分隔符的流会让 buffer 随输入线性增长（实测 16 MB 输入 → heap 峰值 194 MB）。
    // 那不是 PR #6 独有的问题，是这一段自己的问题，所以在这里补上。
    //
    // 处理方式：超上限就**丢掉缓冲并停止计数**，把标志位留在骨架里。
    // 不做「保留尾部若干字节」——那会让后续帧被切在中间、解析出半条脏帧，
    // 比直接承认「这段没记全」更糟。**透传不受影响**：字节已经先 enqueue 出去了。
    if (!sk.bufferOverflow && buffer.length > MAX_PARSE_BUFFER_CHARS) {
      buffer = ""
      sk.bufferOverflow = true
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
            // 溢出后不再累积 —— 继续 append 就等于没有上限
            if (!sk.bufferOverflow) buffer += decoder.decode(value, { stream: true })
            drain(false)
          } catch {
            // 解析失败不影响透传
          }
        }
        try {
          if (!sk.bufferOverflow) buffer += decoder.decode()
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
            usage_prompt_tokens: sk.usagePromptTokens,
            usage_completion_tokens: sk.usageCompletionTokens,
            usage_total_tokens: sk.usageTotalTokens,
            bad_json_frames: sk.badJson,
            non_data_lines: sk.nonDataLines,
            buffer_overflow: sk.bufferOverflow,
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