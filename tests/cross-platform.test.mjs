// tests/cross-platform.test.mjs —— 公开仓 CI 跑在 ubuntu-latest，这些断言保证
// 「按目标平台传参」的函数在任意宿主上给出同一组答案。
//
// 起因（2026-12-02 CI 红）：`browserCandidates({platform:"win32"})` 用宿主的
// `path.join` 拼 Windows 路径 —— 在 Linux 上会得到 `C:\Program Files/Google/...`
// （正反斜杠混用），于是 `exists()` 全假、findBrowser 返回 null，2 条测试挂。
// 修法：按目标平台用 `win32.join` / `posix.join`，不看宿主。

import test from "node:test"
import assert from "node:assert/strict"
import { browserCandidates, findBrowser } from "../src/browser-login.mjs"

const PF = String.raw`C:\Program Files`
const LOCAL = String.raw`C:\Users\<user>\AppData\Local`
const ENV = { PROGRAMFILES: PF, LOCALAPPDATA: LOCAL }
const FIREFOX = String.raw`C:\Program Files\Mozilla Firefox\firefox.exe`
const CHROME = String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`

test("browserCandidates(win32)：路径一律是 Windows 形态，不混正斜杠", () => {
  const list = browserCandidates({ platform: "win32", env: ENV, lookup: () => "" })
  assert.ok(list.length > 0, "必须有候选")
  for (const b of list) {
    assert.ok(!b.path.includes("/"), `混了正斜杠：${b.path}`)
    assert.ok(b.path.includes("\\"), `不是 Windows 路径：${b.path}`)
  }
})

test("browserCandidates(win32)：带盘符的路径以 C:\ 开头", () => {
  const list = browserCandidates({ platform: "win32", env: ENV, lookup: () => "" })
  const drive = list.filter((b) => /^[A-Za-z]:/.test(b.path))
  assert.ok(drive.length > 0)
  for (const b of drive) assert.ok(b.path.slice(2).startsWith("\\"), `盘符后必须紧跟反斜杠：${b.path}`)
})

test("findBrowser(win32)：默认是 Firefox → 回退候选 Chromium（不返回 null）", () => {
  const regFF = (key, value) => {
    if (value === "ProgId" && /UserChoice$/.test(key)) return "FirefoxURL-308046B0AF4A39CB"
    if (String(key).includes("shell") && String(key).endsWith("open\\command")) {
      return `"${FIREFOX}" -osint -url "%1"`
    }
    return ""
  }
  const b = findBrowser({
    platform: "win32", readReg: regFF, lookup: () => "",
    exists: (p) => p === FIREFOX || p === CHROME,
    env: { PROGRAMFILES: PF },
  })
  assert.ok(b, "必须回退到候选，不能 null")
  assert.equal(b.path, CHROME)
})

test("findBrowser(win32)：无默认浏览器 → 按候选顺序取第一个存在的", () => {
  const b = findBrowser({
    platform: "win32", readReg: () => "", lookup: () => "",
    exists: (p) => p.endsWith("Quark.exe"),
    env: ENV,
  })
  assert.ok(b, "必须命中夸克，不能 null")
  assert.ok(b.path.endsWith("Quark.exe"))
})

test("browserCandidates(darwin)：macOS 绝对路径", () => {
  const list = browserCandidates({ platform: "darwin", env: {}, lookup: () => "" })
  assert.ok(list.length > 0)
  for (const b of list) assert.match(b.path, /^\/Applications\//)
})

test("browserCandidates(linux)：用 HOME 拼 posix 路径", () => {
  const list = browserCandidates({ platform: "linux", env: { HOME: "/home/u" }, lookup: () => "" })
  assert.ok(list.length > 0)
  for (const b of list) assert.ok(b.path.startsWith("/home/u/"), `应为 posix 路径：${b.path}`)
})
