#!/usr/bin/env node
// scripts/stress-store-write.mjs —— store.writeJson 的真实多进程并发压测
//
// 为什么需要它：PR #4 加了 rename 退避重试来修 Windows 并发丢写，注释里记着
// 「2 进程 8% 丢、4 进程 31%」。但那是修复前的数字，修复后到底还剩多少从没压过。
//
// 这个脚本真起多个 **node 进程**（不是同进程并发），因为 writeJson 在单进程里是同步的，
// 撞的正是「网关宿主 + 一次 magpie plugin 命令」这种双进程场景。
//
// 判据（四条全部满足才算通过）：
//   ① 每次 writeJson 都返回 true —— 注意它失败只返回 false，**不抛异常**，
//      所以不查返回值就永远看不出丢写；
//   ② 中途反复读到的都是完整 JSON（不许半截）；
//   ③ 最终文件完整；
//   ④ 无残留 .tmp。
//
// 用法：
//   node scripts/stress-store-write.mjs              # 4 进程 × 25 轮
//   node scripts/stress-store-write.mjs --procs 8 --rounds 40
//   node scripts/stress-store-write.mjs --allow-failures   # 只记录不判失败（探针模式）
//
// 退出码：0 = 四条全过；1 = 有失败项。

import { spawn } from "node:child_process"
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(ROOT, "..")
const TARGET = join(REPO, ".stress-target.json")
const PAD_LEN = 2000

/** 子进程脚本：反复写同一个文件，输出 {ok, fail}。 */
const WRITER_SRC = `
import { writeJson } from ${JSON.stringify(new URL("../src/store.mjs", import.meta.url).href)}
const [file, id, rounds, padLen] = process.argv.slice(2)
const total = Number(rounds)
const pad = "x".repeat(Number(padLen))
let fail = 0
for (let i = 0; i < total; i++) {
  if (!writeJson(file, { writer: Number(id), round: i, pad })) fail++
}
process.stdout.write(JSON.stringify({ ok: total - fail, fail }))
`

/** 起一个写进程。 */
export function runWriter({ writerPath, target, id, rounds, padLen = PAD_LEN }) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [writerPath, target, String(id), String(rounds), String(padLen)], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (b) => (out += b))
    child.stderr.on("data", (b) => (err += b))
    child.on("close", (code) => {
      let stats = null
      try {
        stats = JSON.parse(out)
      } catch {}
      resolvePromise({ id, code, out, err, stats })
    })
  })
}

/** 汇总一次压测的结论。 */
export function judgeStress({ badExits, writeFail, badReads, emptyReads, finalOk, tmpCount }) {
  const reasons = []
  if (badExits.length) reasons.push(`${badExits.length} 个写进程非正常退出`)
  if (writeFail > 0) reasons.push(`${writeFail} 次 writeJson 返回 false（丢写）`)
  if (badReads > 0) reasons.push(`${badReads} 次中途读到半截 JSON`)
  if (emptyReads > 0) reasons.push(`${emptyReads} 次中途读到空文件`)
  if (!finalOk) reasons.push("最终文件不完整")
  if (tmpCount > 0) reasons.push(`残留 ${tmpCount} 个 .tmp`)
  return { ok: reasons.length === 0, reasons }
}

async function main(argv) {
  const args = argv.slice(2)
  const get = (flag, dflt) => {
    const i = args.indexOf(flag)
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt
  }
  const procs = Math.max(1, Number(get("--procs", "4")) || 4)
  const rounds = Math.max(1, Number(get("--rounds", "25")) || 25)
  const allowFailures = args.includes("--allow-failures")

  const writerPath = join(REPO, ".stress-writer.tmp.mjs")
  const { writeFileSync } = await import("node:fs")
  writeFileSync(writerPath, WRITER_SRC)

  console.log(`并发写压测：${procs} 进程 × ${rounds} 轮 = ${procs * rounds} 次写，同一目标文件\n`)
  try {
    rmSync(TARGET, { force: true })
  } catch {}

  let reads = 0
  let badReads = 0
  let emptyReads = 0
  const watcher = setInterval(() => {
    if (!existsSync(TARGET)) return
    reads++
    try {
      const text = readFileSync(TARGET, "utf8")
      if (!text) {
        emptyReads++
        return
      }
      JSON.parse(text)
    } catch {
      badReads++
    }
  }, 2)

  let results
  try {
    results = await Promise.all(
      Array.from({ length: procs }, (_, i) => runWriter({ writerPath, target: TARGET, id: i, rounds })),
    )
  } finally {
    clearInterval(watcher)
    try {
      rmSync(writerPath, { force: true })
    } catch {}
  }

  const badExits = results.filter((r) => r.code !== 0)
  const writeOk = results.reduce((a, r) => a + (r.stats?.ok ?? 0), 0)
  const writeFail = results.reduce((a, r) => a + (r.stats?.fail ?? 0), 0)

  console.log(`进程退出：${procs - badExits.length}/${procs} 正常`)
  for (const f of badExits) console.log(`  进程 ${f.id} exit=${f.code} ${f.err.slice(0, 300)}`)
  console.log(`writeJson：成功 ${writeOk} / 失败 ${writeFail}（共 ${procs * rounds}）`)

  console.log(`\n中途读样本：${reads} 次（每 2ms）`)
  console.log(`  半截 JSON：${badReads}`)
  console.log(`  空文件：${emptyReads}`)

  let finalOk = false
  let finalInfo = ""
  try {
    const obj = JSON.parse(readFileSync(TARGET, "utf8"))
    finalOk = typeof obj.writer === "number" && typeof obj.round === "number" && obj.pad.length === PAD_LEN
    finalInfo = `writer=${obj.writer} round=${obj.round} pad=${obj.pad.length}字`
  } catch (e) {
    finalInfo = `读取失败：${e?.code ?? e?.message}`
  }
  console.log(`\n最终文件：${finalOk ? "完整" : "损坏"}（${finalInfo}）`)

  const tmpCount = readdirSync(REPO).filter((n) => n.startsWith(".stress-target.json.") && n.endsWith(".tmp")).length
  console.log(`残留 .tmp：${tmpCount}`)

  try {
    rmSync(TARGET, { force: true })
  } catch {}

  const verdict = judgeStress({ badExits, writeFail, badReads, emptyReads, finalOk, tmpCount })
  console.log("")
  if (verdict.ok) {
    console.log("✓ 压测通过：零丢写、零半截、最终文件完整、无残留。")
    return 0
  }
  for (const r of verdict.reasons) console.log(`✗ ${r}`)
  if (allowFailures) {
    console.log("\n（--allow-failures：只记录，不算失败）")
    return 0
  }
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
