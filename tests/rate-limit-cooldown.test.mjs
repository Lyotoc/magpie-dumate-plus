// tests/rate-limit-cooldown.test.mjs —— 429 冷却时长必须透传给宿主
//
// 事故（2026-12-06 现场）：GUI 路由页显示「被限流 · 排在最后」，但冷却只有 14 秒 /
// 30 几秒，到点立刻再撞，反复循环。
//
// 根因有两条，都实测过：
//   ① 上游 429 用的是**自定义头** `guard-retry-after-ms: 1215768`（约 20.3 分钟），
//      **没有标准 `retry-after`** —— 只读标准头的实现永远拿不到真实冷却时长；
//   ② `retryAfter()` 写好了却**从未被调用**，`rewriteRefusal` 改写 429 时不带任何
//      `retry-after` 头，宿主只能用默认短冷却。
//
// 判据（对照 magpie-tianxi-free 的成熟写法）：`mapped === 429` 时必须
// `headers.set("retry-after", ...)`，值是上游要求的秒数。

import test from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import assert from "node:assert/strict"

import { retryAfter } from "../src/http.mjs"
import { rewriteRefusal, classifyRefusal } from "../src/status.mjs"

/** 真实抓到的上游 429 响应形状（2026-12-06）。 */
const REAL_429_BODY = JSON.stringify({
  error: {
    code: "user_rate_limit_exceeded",
    message: "user_rate_limit_exceeded. 用户级限流",
    type: "rate_limit_exceeded",
  },
  gd_id: "gd-p06rt7b9o9",
})

const real429 = (extraHeaders = {}) =>
  new Response(REAL_429_BODY, {
    status: 429,
    headers: { "content-type": "application/json", ...extraHeaders },
  })

// ── ① 自定义头是主路径 ──────────────────────────────────────────────

test("retryAfter 认上游自定义头 guard-retry-after-ms（百度搭子实际用的）", () => {
  const ms = retryAfter(real429({ "guard-retry-after-ms": "1215768" }))
  assert.equal(ms, 1_215_768, `应原样得到 1215768ms，实际 ${ms}`)
})

test("只认标准头会拿到兜底的 5 秒 —— 这正是修复前的问题", () => {
  assert.equal(retryAfter(real429()), 5000, "没有 guard 头时退回默认退避（说明必须读自定义头）")
})

test("自定义头优先于标准 retry-after", () => {
  const res = real429({ "guard-retry-after-ms": "600000", "retry-after": "5" })
  assert.equal(retryAfter(res), 600_000, "毫秒头应当赢")
})

// ── ② 钳制 ──────────────────────────────────────────────────────────

test("cla 上限 30 分钟：不会因为上游给荒谬值把账号钉死", () => {
  assert.equal(retryAfter(real429({ "guard-retry-after-ms": "999999999" })), 30 * 60_000)
})

test("下限 1 秒：不会立即重试", () => {
  assert.equal(retryAfter(real429({ "guard-retry-after-ms": "0" })), 1000)
})

// ── ③ rewriteRefusal 必须把等待时长带出去（核心回归） ─────────────────

test("429 响应必须带 retry-after 头（宿主靠它排冷却）", async () => {
  const out = await rewriteRefusal(real429({ "guard-retry-after-ms": "1215768" }))
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "1216", "20.3 分钟应换算成 1216 秒")
})

test("上游 400 + 限流文案 → 改判 429 时同样要带 retry-after", async () => {
  const out = await rewriteRefusal(
    new Response(REAL_429_BODY, {
      status: 400,
      headers: { "guard-retry-after-ms": "1215768" },
    }),
  )
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "1216")
})

test("非限流错误不许带 retry-after（避免误伤其它错误的退避语义）", async () => {
  const other = JSON.stringify({ error: { message: "some unrelated business error" } })
  const out = await rewriteRefusal(
    new Response(other, { status: 400, headers: { "guard-retry-after-ms": "1215768" } }),
  )
  assert.equal(classifyRefusal(400, other), 0, "这条文案不该被分类")
  assert.equal(out.headers.get("retry-after"), null, "非限流不该带冷却头")
})

test("没有 guard 头时仍按标准头写回（兼容其它上游）", async () => {
  const out = await rewriteRefusal(real429({ "retry-after": "45" }))
  assert.equal(out.status, 429)
  assert.equal(out.headers.get("retry-after"), "45")
})

test("429 改写后错误原文必须保留（R7）", async () => {
  const out = await rewriteRefusal(real429({ "guard-retry-after-ms": "1215768" }))
  const text = await out.text()
  assert.match(text, /user_rate_limit_exceeded/, "上游原文不许丢")
})

test("429 改写后带 x-magpie-vendor-status 保留原始状态码", async () => {
  const out = await rewriteRefusal(
    new Response(REAL_429_BODY, { status: 400, headers: { "guard-retry-after-ms": "60000" } }),
  )
  assert.equal(out.headers.get("x-magpie-vendor-status"), "400")
})

// ── ④ 调用链：429 必须真的走到 rewriteRefusal（否则前三节全白搭） ──────
//
// 2026-12-06 踩过：status.mjs 里逻辑写对了、单测也过了，但 chat.mjs 的
// finalizeUpstream 只放行 400/422/5xx，**429 直接跳过** —— 端到端实测
// retry-after 依然是 (无)。所以必须从源码层面锁住这个入口。

test("chat.mjs 的 finalizeUpstream 必须把 429 也送进 rewriteRefusal", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const src = readFileSync(root + "src/chat.mjs", "utf8")
  assert.match(
    src,
    /r\.status === 429\)\s*return rewriteRefusal\(r\)/,
    "finalizeUpstream 里缺 429 分支 —— 上游冷却时长传不出去",
  )
})
