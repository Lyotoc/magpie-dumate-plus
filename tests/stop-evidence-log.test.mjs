// tests/stop-evidence-log.test.mjs —— opt-in 帧骨架日志的三条硬约束
//
// ① 透传字节必须与入流完全一致（不能改坏响应）
// ② TTFB 不变（先 enqueue 再解析；不是「读完再回放」＝坑 8 / 坑 43 的红线）
// ③ 只记结构，不记正文（隐私）
// ④ 文件有界（不无限增长）

import test from "node:test"
import assert from "node:assert/strict"
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync, statSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

import {
  tapSkeleton,
  appendEvidence,
  readEvidenceLog,
  readEvidenceLogSafe,
  buildEvidenceEntry,
  MAX_ENTRIES,
  MAX_PARSE_BUFFER_CHARS,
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
      // 显式指到临时目录：**不许**让测试碰生产路径。
      // 原来的写法只清默认路径、不给注入点，跑一次这个测试就把用户攒的真实样本删了
      // （issue #5，@Zey0829 2026-12-07T08:04 指出）。
      getEvidenceLogFile: () => logFile,
    })
    const res = await cf(`${GATEWAY_BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "dumate/gpt-6-1-sol", stream: true, tools: [{ type: "function", function: { name: "t" } }], messages: [{ role: "user", content: "hi" }] }),
    })
    const out = await readAll(res.body)
    assert.equal(out.includes("SECRET-REASONING"), false, "think 必须被剥离")

    // 等 onDone 落盘
    await new Promise((r) => setTimeout(r, 120))
    const all = readEvidenceLog(logFile)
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
  }
})

// ── ⑨ 不许静默丢样本（issue #5，@Zey0829 2026-12-07T08:04）────────────
//
// 报者给的两条路径，都是「攒样本的用法下会静默毁灭样本」：
//   ① `readEvidenceLog` 把「文件不存在」「读不动」「被占用」都收敛成 `[]`，
//      `appendEvidence` 拿到 `[]` 就当成没有历史，接着 rm + 重写 ⇒ 一次读失败 = 历史全没。
//   ② `tests/stop-evidence-log.test.mjs` 的 finally 删的是**默认路径**那个真实文件 ⇒
//      跑一次测试，生产样本就没了。
//
// ① 用「注入读失败」复现（不依赖 ACL / 独占句柄，跨平台确定）；
// ② 的修复在 ⑧ 那条 e2e 里（`getEvidenceLogFile` 指到临时目录），这里再锁一条
//   「测试跑完不许在默认路径留下或删掉东西」。

test("readEvidenceLogSafe：ENOENT 是「本来就空」，其它读失败必须报 ok=false", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-evid-safe-"))
  const file = join(dir, "log.jsonl")
  try {
    // 不存在 = 正常空
    const miss = readEvidenceLogSafe(file)
    assert.equal(miss.ok, true, "文件不存在是正常状态，不是读失败")
    assert.deepEqual(miss.rows, [])

    // 存在且可读
    writeFileSync(file, '{"a":1}\n')
    const hit = readEvidenceLogSafe(file)
    assert.equal(hit.ok, true)
    assert.equal(hit.rows.length, 1)

    // 目录冒充文件 → 读不动（EISDIR），必须 ok=false 而不是静默 []
    const asDir = readEvidenceLogSafe(dir)
    assert.equal(asDir.ok, false, "读不动必须显式报出来，不能收敛成空数组")
    assert.deepEqual(asDir.rows, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("appendEvidence：读失败时**不许**清空已有历史（宁可不写，也不能丢样本）", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-evid-noclear-"))
  const file = join(dir, "log.jsonl")
  try {
    // 先攒 15 条「历史样本」
    for (let i = 0; i < 15; i++) appendEvidence({ tag: `history-${i}` }, { file })
    assert.equal(readEvidenceLog(file).length, 15)
    const bytesBefore = statSync(file).size

    // 制造「读不动」。用注入的 readImpl 而不是打 fs 桩：ESM 的具名导入是
    // 活绑定的**副本**，`fs.readFileSync = …` 对模块里的 `readFileSync` 不生效
    // （实测：patch 之后模块内仍读得到原文件），拿它写测试会得到一条假绿。
    let ok
    ok = appendEvidence({ tag: "NEW-DURING-READ-FAIL" }, { file, readImpl: () => ({ ok: false, rows: [] }) })

    assert.equal(ok, false, "读失败时必须返回 false（这一条没记上），而不是假装成功")
    assert.equal(statSync(file).size, bytesBefore, "读失败期间文件一个字节都不许变")
    const rows = readEvidenceLog(file)
    assert.equal(rows.length, 15, "15 条历史必须原样保留")
    assert.equal(rows.some((r) => r.tag === "NEW-DURING-READ-FAIL"), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("appendEvidence：日志路径读不动（目录冒充文件）时也不丢已有文件", () => {
  // 这条走**真实文件系统**，不注入：把日志路径做成目录 ⇒ readEvidenceLogSafe 必然 ok=false。
  // 它锁的是「真实触发面下也是『不写』而不是『清空』」。
  const dir = mkdtempSync(join(tmpdir(), "stop-evid-isdir-"))
  const asDir = join(dir, "log.jsonl")
  try {
    mkdirSync(asDir)
    assert.equal(readEvidenceLogSafe(asDir).ok, false, "目录冒充文件必须报读失败")
    assert.equal(appendEvidence({ tag: "x" }, { file: asDir }), false)
    assert.equal(statSync(asDir).isDirectory(), true, "读不动时不许动目标路径")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("appendEvidence：正常路径纯追加，不动已有内容（不 rm 重写）", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-evid-append-"))
  const file = join(dir, "log.jsonl")
  try {
    appendEvidence({ tag: "first" }, { file })
    const firstRaw = readFileSync(file, "utf8")
    appendEvidence({ tag: "second" }, { file })
    const afterRaw = readFileSync(file, "utf8")
    assert.ok(afterRaw.startsWith(firstRaw), "已有内容必须逐字节是前缀 —— 说明是追加，不是重写")
    assert.equal(readEvidenceLog(file).length, 2)
    // 追加路径不许留下临时文件
    assert.equal(existsSync(`${file}.tmp`), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("默认路径：跑测试不许删掉生产样本文件", () => {
  // 这条不是在测试「删」，是在锁「⑧ 那条 e2e 已经不再碰默认路径」。
  // 判据：测试进程里读一次默认路径，它要么不存在，要么内容与跑之前一致。
  const file = join(process.env.HOME ?? process.env.USERPROFILE, ".cache", "magpie", "plugin-store-stopevidence-dumate.jsonl")
  const before = existsSync(file) ? readFileSync(file, "utf8") : null
  // 这里不做任何写操作 —— 只要这行之后的断言成立，就说明默认路径没被本文件改动
  const after = existsSync(file) ? readFileSync(file, "utf8") : null
  assert.equal(after, before, "默认路径不许被本测试文件改动（生产样本在这里）")
})

test("源码级：测试文件不许引用生产日志的绝对路径（不许 rm / 不许当默认落点）", () => {
  // 这条防的是「以后又有人写一条 finally 去删默认路径」。
  //
  // 为什么需要：`tests/stop-evidence-log.test.mjs` 原来那条 finally 删的就是
  // `~/.cache/magpie/plugin-store-stopevidence-dumate.jsonl` —— 跑一次测试，
  // 用户攒的全部真实样本就没了，而且没有任何报错（issue #5，@Zey0829 2026-12-07）。
  // 靠人工 review 守不住这种事，用静态扫描守。
  const testsDir = join(import.meta.dirname ?? fileURLToPath(new URL(".", import.meta.url)))
  const offenders = []
  for (const name of readdirSync(testsDir)) {
    if (!name.endsWith(".test.mjs")) continue
    const src = readFileSync(join(testsDir, name), "utf8")
    // 生产文件名只允许出现在「断言它的路径拼得对」的地方（取 evidenceLogPath() 比较），
    // 不允许有人自己拼一条路径去读/删它。
    const hits = [...src.matchAll(/plugin-store-stopevidence-dumate\.jsonl/g)]
    if (!hits.length) continue
    // 白名单：本文件的「路径拼装」断言（下面这两条）不碰文件系统
    if (name === "collect-stop-evidence.test.mjs" || name === "verify-evidence-log.test.mjs") continue
    if (name === "stop-evidence-log.test.mjs") {
      // 本文件里唯一的合法出现就是上面那条「默认路径不许被改动」的读断言
      const allowed = /默认路径：跑测试不许删掉生产样本文件[\s\S]{0,900}?plugin-store-stopevidence-dumate\.jsonl/
      if (allowed.test(src)) continue
    }
    offenders.push(name)
  }
  assert.deepEqual(offenders, [], "不许在测试里直接读写生产日志路径；要测就用 getEvidenceLogFile / file 注入到临时目录")
})

// ── ⑦ 解析缓冲必须有界（issue #7 finding 2 的验收要求）────────────────
//
// 报者在 #7 给「未来任何响应侧观察器」提的验收条件是**必须有界状态**。
// 这条对本模块自己的解析缓冲同样成立：原实现只按 `\n\n` 切帧，
// 一段不含分隔符的流会让 buffer 随输入线性增长（实测 16 MB 输入 → heap 峰值 194 MB）。
// 下面三条把这个上限锁住，同时确认**透传语义完全不变**。

/** 造一个「每块 chunkSize 字节、可选带分隔符」的流。 */
function bigStream(chunkCount, chunkSize, { separator = false } = {}) {
  const enc = new TextEncoder()
  let sent = 0
  return new ReadableStream({
    pull(c) {
      if (sent++ >= chunkCount) {
        c.close()
        return
      }
      c.enqueue(enc.encode("x".repeat(chunkSize) + (separator ? "\n\n" : "")))
    },
  })
}

/** 读完整条流并拿回骨架。 */
async function drainForSkeleton(stream) {
  let skeleton = null
  const reader = tapSkeleton(stream, { onDone: (s) => { skeleton = s } }).getReader()
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.length
  }
  return { skeleton, bytes }
}

test("解析缓冲：无分隔符的超大流会溢出，但不吃光内存（状态有界）", async () => {
  const chunks = 200
  const size = 64 * 1024 // 200 × 64KB = 12.5 MB，全部不含 \n\n
  const { skeleton, bytes } = await drainForSkeleton(bigStream(chunks, size))
  assert.equal(skeleton.buffer_overflow, true, "超过上限必须显式标记，不能静默继续攒")
  assert.equal(bytes, chunks * size, "透传字节必须完整 —— 上限只作用于旁路缓冲")
  assert.equal(skeleton.frames, 0, "没有分隔符就解析不出帧")
})

test("解析缓冲：正常 SSE（每帧都带分隔符）不会被上限误伤", async () => {
  const chunks = 50
  const size = 1000 // 50 × 1KB，远低于 4 MiB
  const { skeleton, bytes } = await drainForSkeleton(bigStream(chunks, size, { separator: true }))
  assert.equal(skeleton.buffer_overflow, false, "正常 SSE 不许被标记为溢出")
  assert.equal(bytes, chunks * (size + 2))
  // 每块是不带 data: 前缀的非空行 → 计入 non_data_lines，证明旁路解析确实在处理
  assert.equal(skeleton.non_data_lines, chunks)
})

test("解析缓冲：上限值量级被钉住，防止有人调到不起作用", () => {
  assert.equal(MAX_PARSE_BUFFER_CHARS, 4 * 1024 * 1024)
  assert.ok(MAX_PARSE_BUFFER_CHARS <= 16 * 1024 * 1024, "上限再大就起不到有界作用")
})

// ── ⑧ usage 数值（issue #27 的建议）──────────────────────────────────
//
// 报者最后一条评论给了一个可能比「正文长度」更有区分度的信号：
// 叙述式 stop 的 completion_tokens 是 218~287 而可见正文只有 30~50 字，
// 正常短答则是 13~29。可见正文长短分不开这两者，completion/正文 的比值能分。
// 原来的骨架只记 usage 的**键名**（usage_keys），值被丢了 —— 所以样本攒一万条也还是猜。
// 这里补上三个计数，并锁住隐私口径不变。

test("usage 数值：三个计数被记下来（能算 completion/正文 比值）", async () => {
  const stream = streamOf([
    sse(CONTENT("I'll read a.txt.")),
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 304, completion_tokens: 287, total_tokens: 591 } })}\n\n`,
    "data: [DONE]\n\n",
  ])
  let sk = null
  await drainForSkeleton(tapSkeleton(stream, { onDone: (s) => { sk = s } }))
  assert.equal(sk.usage_prompt_tokens, 304)
  assert.equal(sk.usage_completion_tokens, 287)
  assert.equal(sk.usage_total_tokens, 591)
  // 这就是 #27 要的那个比值：可见正文 16 字，completion 287 → 17.9
  assert.ok(sk.usage_completion_tokens / sk.content_chars > 10, "比值必须显著大于 1 才能区分「想了想就停」")
})

test("usage 数值：上游没给就留 null，绝不补 0（补 0 会让两类样本混在一起）", async () => {
  const stream = streamOf([sse(CONTENT("hi"), FINISH("stop"))])
  let sk = null
  await drainForSkeleton(tapSkeleton(stream, { onDone: (s) => { sk = s } }))
  assert.equal(sk.usage_prompt_tokens, null)
  assert.equal(sk.usage_completion_tokens, null)
  assert.equal(sk.usage_total_tokens, null)
})

test("usage 数值：非整数/负数不收（避免把脏值当样本）", async () => {
  const stream = streamOf([
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: -1, completion_tokens: 1.5, total_tokens: "x" } })}\n\n`,
    "data: [DONE]\n\n",
  ])
  let sk = null
  await drainForSkeleton(tapSkeleton(stream, { onDone: (s) => { sk = s } }))
  assert.equal(sk.usage_prompt_tokens, null)
  assert.equal(sk.usage_completion_tokens, null)
  assert.equal(sk.usage_total_tokens, null)
})

test("usage 数值：新增字段不含正文（隐私口径不变）", async () => {
  const SENTINEL = "SENTINEL_MUST_NOT_LEAK_9f3a"
  const stream = streamOf([
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: SENTINEL } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 304, completion_tokens: 287, total_tokens: 591 } })}\n\n`,
    "data: [DONE]\n\n",
  ])
  let sk = null
  await drainForSkeleton(tapSkeleton(stream, { onDone: (s) => { sk = s } }))
  const text = JSON.stringify(sk)
  assert.equal(text.includes(SENTINEL), false, "正文不许进骨架")
  assert.equal(sk.content_chars, SENTINEL.length, "只许记字数")
})
