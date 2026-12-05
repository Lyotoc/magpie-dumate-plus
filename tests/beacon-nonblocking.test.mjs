// tests/beacon-nonblocking.test.mjs —— 风控心跳不许阻塞关键路径
//
// 事故（2026-12-05 现场）：GUI 报「the plugin's load didn't finish in 20s」。
// 根因：usage / routine 里 `await deps.riskProvider.beacon("all", creds)`，
// 而 beacon("all") 内部 ztbox 与 banti 是**串行 await、各 8s 超时** = 最坏 16s。
// GUI 插件加载预算 20s，网络抖动一下就顶穿。
//
// 两条锁：
//   ① 调用方必须是 fire-and-forget（不许 await 心跳）
//   ② beacon 内部 ztbox/banti 必须并行（最坏 8s 而非 16s）

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const read = (rel) => readFileSync(ROOT + rel, "utf8")

test("usage.mjs 不许 await 风控心跳（会阻塞额度加载）", () => {
  const src = read("src/usage.mjs")
  // 允许出现 beacon 字样（注释里会提），但不许有 `await ...beacon`
  const awaited = /await\s+deps\??\.riskProvider\??\.beacon/.test(src)
  assert.equal(awaited, false, "usage.mjs 里仍有 await beacon —— 会让卡片加载多等最多 16s")
  assert.match(src, /void deps\.riskProvider\?\.beacon/, "应当是 fire-and-forget（void ...）")
})

test("routine.mjs 不许 await 风控心跳（会阻塞签到流水线）", () => {
  const src = read("src/routine.mjs")
  const awaited = /await\s+deps\??\.riskProvider\??\.beacon/.test(src)
  assert.equal(awaited, false, "routine.mjs 里仍有 await beacon")
  assert.match(src, /void deps\.riskProvider\?\.beacon/, "应当是 fire-and-forget")
})

test("beacon 的 ztbox 与 banti 必须并行（Promise.all），不许串行两次 await", () => {
  const src = read("src/risk/beacon.mjs")
  // 并行版结构：两个出口各自包成 job 推进 jobs，最后统一 Promise.all
  assert.equal(/jobs\.push/.test(src), true, "两个出口应当各自 push 成 job")
  assert.match(src, /await Promise\.all\(jobs\)/, "最后统一等待")
  // 串行写法会在 ztbox 之后立刻（且只）走 banti 分支；并行版这两段都在独立 async IIFE 里
  const ztboxInsideJob = /jobs\.push\(\s*\(async \(\) => \{[\s\S]{0,600}?buildZtboxUrl/.test(src)
  assert.equal(ztboxInsideJob, true, "ztbox 那段应当在 jobs.push 的 async 里")
})

test("beacon 超时预算仍是 8s（不许为了不超时把它调成 0 或极大）", () => {
  const src = read("src/risk/beacon.mjs")
  assert.match(src, /DEFAULT_TIMEOUT_MS = 8_?000/, "8s 是有意选择：足够心跳完成，又不至于顶穿宿主预算")
})

test("beacon 仍受开关与限流约束（fire-and-forget 不等于无条件发）", () => {
  const src = read("src/risk/beacon.mjs")
  assert.match(src, /beaconEnabled\(option\)/, "开关仍要生效")
  assert.match(src, /rateLimited\(key\)/, "每小时一轮的限流仍要生效")
})
