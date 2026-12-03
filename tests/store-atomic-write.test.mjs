// tests/store-atomic-write.test.mjs —— writeJson 的原子性契约
//
// 背景：PR #4 加了 rename 退避重试修 Windows 并发丢写。2026-12-03 实测 4 进程
// 并发 600 次写仍有 6 次失败（约 1%，修复前注释记的是 31%）。
// 那 1% 属于「上游占用一直不释放」，退避耗尽后必然失败 —— 可以接受，
// 但**必须保证失败时旧文件完好**，否则一次抖动就会让缓存变成半截 JSON、
// 下次启动 JSON.parse 抛错、整个钩子炸掉。
//
// 这个文件锁的就是这条：失败可以，损坏不行。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, renameSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { writeJson } from "../src/store.mjs"

const dir = () => mkdtempSync(join(tmpdir(), "dumate-store-"))

// ── 成功路径 ─────────────────────────────────────────────────────────

test("writeJson：成功后文件是合法 JSON、内容正确、无残留 tmp", () => {
  const d = dir()
  const f = join(d, "a.json")
  assert.equal(writeJson(f, { x: 1 }), true)
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { x: 1 })
  assert.deepEqual(readdirSync(d).filter((n) => n.endsWith(".tmp")), [])
})

test("writeJson：目标目录不存在时自动创建（含多级）", () => {
  const d = dir()
  const f = join(d, "deep", "nested", "a.json")
  assert.equal(writeJson(f, { ok: true }), true)
  assert.equal(JSON.parse(readFileSync(f, "utf8")).ok, true)
})

// ── 失败路径：这是本文件的重点 ───────────────────────────────────────

test("writeJson：rename 重试耗尽后返回 false（不抛），旧文件必须完好", () => {
  const d = dir()
  const f = join(d, "a.json")
  writeJson(f, { marker: "OLD_MUST_SURVIVE" })

  const alwaysEperm = () => {
    const e = new Error("EPERM: simulated")
    e.code = "EPERM"
    throw e
  }
  const ok = writeJson(f, { marker: "NEW_SHOULD_NOT_LAND" }, { rename: alwaysEperm, sleep: () => {} })

  assert.equal(ok, false, "重试耗尽必须返回 false，不是抛异常")
  assert.equal(JSON.parse(readFileSync(f, "utf8")).marker, "OLD_MUST_SURVIVE", "旧值被破坏了")
})

test("writeJson：退避表长度为 6（0,1,2,4,8,16），每次都调 rename", () => {
  const d = dir()
  const f = join(d, "a.json")
  let attempts = 0
  const alwaysEperm = () => {
    attempts++
    const e = new Error("EPERM")
    e.code = "EPERM"
    throw e
  }
  writeJson(f, { x: 1 }, { rename: alwaysEperm, sleep: () => {} })
  assert.equal(attempts, 6, `退避表应有 6 档，实际尝试 ${attempts} 次`)
})

test("writeJson：失败后不留临时文件", () => {
  const d = dir()
  const f = join(d, "a.json")
  const alwaysEperm = () => {
    const e = new Error("EPERM")
    e.code = "EPERM"
    throw e
  }
  writeJson(f, { x: 1 }, { rename: alwaysEperm, sleep: () => {} })
  assert.deepEqual(readdirSync(d).filter((n) => n.endsWith(".tmp")), [], "临时文件没清掉")
})

test("writeJson：非瞬时错误（ENOENT）立即放弃，不做无谓重试", () => {
  const d = dir()
  const f = join(d, "a.json")
  let attempts = 0
  const enoent = () => {
    attempts++
    const e = new Error("ENOENT")
    e.code = "ENOENT"
    throw e
  }
  const ok = writeJson(f, { x: 1 }, { rename: enoent, sleep: () => {} })
  assert.equal(ok, false)
  assert.equal(attempts, 1, "ENOENT 不属于可重试错误，应只试一次")
})

test("writeJson：前两次 EPERM、第三次成功 → 返回 true（退避真的生效）", () => {
  const d = dir()
  const f = join(d, "a.json")
  let n = 0
  const flaky = (tmp, file) => {
    n++
    if (n < 3) {
      const e = new Error("EPERM")
      e.code = "EPERM"
      throw e
    }
    // 第三次真的做替换
    return renameSync(tmp, file)
  }
  const ok = writeJson(f, { after: "retry" }, { rename: flaky, sleep: () => {} })
  assert.equal(ok, true, "第三次应该成功")
  assert.equal(n, 3)
  assert.equal(JSON.parse(readFileSync(f, "utf8")).after, "retry")
})

test("writeJson：写入不可序列化的值不炸调用方（返回 false）", () => {
  const d = dir()
  const f = join(d, "a.json")
  const circular = {}
  circular.self = circular
  assert.equal(writeJson(f, circular), false, "循环引用应返回 false 而不是抛")
})

test("writeJson：覆盖已有文件时内容是新的、不是追加", () => {
  const d = dir()
  const f = join(d, "a.json")
  writeJson(f, { v: "first", pad: "a".repeat(500) })
  writeJson(f, { v: "second" })
  const parsed = JSON.parse(readFileSync(f, "utf8"))
  assert.equal(parsed.v, "second")
  assert.equal(parsed.pad, undefined, "新内容不应混入旧字段")
})

test("writeJson：返回值恒为布尔（调用方靠它判丢写）", () => {
  const d = dir()
  const f = join(d, "a.json")
  assert.equal(typeof writeJson(f, { a: 1 }), "boolean")
  const failRename = () => {
    const e = new Error("EPERM")
    e.code = "EPERM"
    throw e
  }
  assert.equal(typeof writeJson(f, { a: 2 }, { rename: failRename, sleep: () => {} }), "boolean")
})
