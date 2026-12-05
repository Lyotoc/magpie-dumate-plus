// tests/growth-usage.test.mjs —— DuMate 积分用量（离线 mock，零真实出站）
import test from "node:test"
import assert from "node:assert/strict"
import { computeUsage, createUsage, cardText, cacheKeyOf } from "../src/usage.mjs"

const CREDS = {
  cookieHeader: "bce-sessionid=fake-session; BDUSS=fake-bduss",
  csrftoken: "fake-csrf",
  bceAccountId: "acct-test",
  displayName: "测试账号",
  uid: "uid-test-1",
  cookies: [],
  source: "desktop",
}

function pkg(over = {}) {
  return {
    packageId: "p1",
    product: "dumate",
    packageType: "plan_experience",
    status: "active",
    totalPoints: "1000.00",
    usedPoints: "0.00",
    startDate: 1760000000,
    expireDate: null,
    pointsExpireDate: null,
    autoRenewStatus: "none",
    ...over,
  }
}

function overview(over = {}) {
  return {
    isSubscribed: false,
    usedPoints: "0.24",
    totalPoints: "5610.00",
    modelThrottleInfo: { throttled: false, reason: "", throttleType: "" },
    subscription: [],
    incremental: [],
    ...over,
  }
}

test("分池：余额只算 dumate+active，comate 与 inactive 分期不进余额", () => {
  const u = computeUsage(overview({
    subscription: [
      pkg({ packageId: "d1", totalPoints: "5610.00", usedPoints: "0.24", packageType: "plan_experience" }),
      pkg({ packageId: "c1", product: "comate", totalPoints: "5000.00", usedPoints: "0.00" }),
      ...Array.from({ length: 7 }, (_, i) => pkg({ packageId: `f${i}`, status: "inactive", totalPoints: "3000.00" })),
    ],
  }), CREDS)

  assert.equal(u.balance, "5609.76 积分")
  const main = u.windows[0]
  assert.equal(main.name, "积分余额")
  assert.notEqual(main.aside, true)
  assert.equal(main.limit, 5610)
  assert.equal(main.amount, 5609.76)
  assert.equal(main.display, "已用 0.24 / 5610 积分")
  assert.equal(u.user, "测试账号")
  assert.equal(u.signIn, "kept")

  const comate = u.windows.find((w) => w.name === "comate 积分")
  assert.ok(comate, "comate 池应有 aside 文本窗口")
  assert.equal(comate.aside, true)
  assert.equal(comate.amount, undefined)
  assert.equal(comate.limit, undefined)
  assert.match(comate.display, /5000/)

  const future = u.windows.find((w) => w.name === "未来分期")
  assert.ok(future, "inactive 分期应有提示窗口")
  assert.equal(future.aside, true)
  assert.match(future.display, /21000/)
})

test("product 缺省按 dumate；usedPoints 十进制字符串精度", () => {
  const p = pkg({ totalPoints: "100.50", usedPoints: "0.25" })
  delete p.product
  const u = computeUsage(overview({ subscription: [p] }), CREDS)
  assert.equal(u.balance, "100.25 积分")
  assert.equal(u.windows[0].amount, 100.25)
  assert.equal(u.windows[0].limit, 100.5)
})

test("windows：每条 used 都是有限数字，主窗口非 aside（坑 1/24）", () => {
  const u = computeUsage(overview({
    subscription: [pkg(), pkg({ packageId: "c", product: "comate" })],
  }), CREDS)
  for (const w of u.windows) {
    assert.equal(typeof w.used, "number")
    assert.ok(Number.isFinite(w.used), `窗口 ${w.name} used 必须有限`)
  }
  assert.ok(u.windows.some((w) => w.aside !== true), "至少一条非 aside 窗口参与路由")
})

test("到期：pointsExpireDate 优先 expireDate 兜底，取最早，runsOut=该包剩余", () => {
  const secA = 1767225599 // 2025-12-31T23:59:59Z
  const secB = 1798761599 // 2026-12-31T23:59:59Z
  const u = computeUsage(overview({
    subscription: [
      pkg({ packageId: "a", totalPoints: "500", usedPoints: "100", expireDate: 1893456000, pointsExpireDate: secA }),
      pkg({ packageId: "b", totalPoints: "800", usedPoints: "0", expireDate: secB, pointsExpireDate: null }),
    ],
  }), CREDS)
  const main = u.windows[0]
  assert.equal(main.runsOutAt, new Date(secA * 1000).toISOString())
  assert.equal(main.runsOut, 400)
  assert.match(main.runsOutAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
})

test("expireDate:null 永不产生 1970 年假到期", () => {
  const u = computeUsage(overview({
    subscription: [pkg({ expireDate: null, pointsExpireDate: null })],
  }), CREDS)
  assert.equal(u.windows[0].runsOutAt, undefined)
  assert.equal(u.windows[0].runsOut, undefined)
})

test("余额为 0 的包不参与到期预警；total=0 时 used=100 且仍可路由", () => {
  const u = computeUsage(overview({
    subscription: [pkg({ totalPoints: "10", usedPoints: "10", expireDate: 1767225599 })],
  }), CREDS)
  assert.equal(u.windows[0].runsOutAt, undefined)
  assert.equal(u.windows[0].used, 100)

  const empty = computeUsage(overview({ subscription: [] }), CREDS)
  const w = empty.windows[0]
  assert.equal(w.used, 100)
  assert.equal(w.amount, undefined)
  assert.equal(w.limit, undefined)
  assert.notEqual(w.aside, true)
  assert.equal(empty.balance, "0 积分")
})

test("plan：packageType 映射，多包取最高档", () => {
  assert.equal(computeUsage(overview({ subscription: [pkg({ packageType: "plan_pro" })] }), CREDS).plan, "Dumate Pro")
  assert.equal(computeUsage(overview({ subscription: [pkg({ packageType: "plan_max" })] }), CREDS).plan, "Dumate Max")
  assert.equal(computeUsage(overview({ subscription: [pkg({ packageType: "plan_ultra" })] }), CREDS).plan, "Dumate Ultra")
  assert.equal(computeUsage(overview({ subscription: [pkg()] }), CREDS).plan, "体验版")
  const mixed = computeUsage(overview({
    subscription: [pkg({ packageType: "plan_experience" }), pkg({ packageId: "x", packageType: "plan_pro" })],
  }), CREDS)
  assert.equal(mixed.plan, "Dumate Pro")
})

test("modelThrottleInfo.throttled → error 文案带 reason/throttleType", () => {
  const u = computeUsage(overview({
    subscription: [pkg()],
    modelThrottleInfo: { throttled: true, reason: "并发过高", throttleType: "model" },
  }), CREDS)
  assert.match(u.error, /限流/)
  assert.match(u.error, /并发过高/)
  assert.match(u.error, /model/)
  assert.ok(u.windows.length >= 1, "限流时 windows 仍保留供路由")
})

test("cardText 去控制字符/bidi/零宽并截断 200 码点", () => {
  const dirty = "a" + String.fromCharCode(7) + String.fromCharCode(0x202e) + String.fromCharCode(0x200b) + "b"
  assert.equal(cardText(dirty), "ab")
  assert.equal([...cardText("x".repeat(300))].length, 200)
})

test("cacheKeyOf：uid 优先，缺 uid 用 cookie 指纹，不同账号不同键", () => {
  assert.equal(cacheKeyOf(CREDS), "dumate:uid-test-1")
  const a = cacheKeyOf({ cookieHeader: "bce-sessionid=aaa" })
  const b = cacheKeyOf({ cookieHeader: "bce-sessionid=bbb" })
  assert.notEqual(a, b)
  assert.ok(!a.includes("aaa"), "键里不得含凭据明文")
})

// ── createUsage 集成（mock deps，零真实出站）──────────────────────────

function makeDeps({ result, getError, calls = [] } = {}) {
  return {
    calls,
    credsOf: () => CREDS,
    consoleApiFor: () => ({
      get: async (path, query) => {
        calls.push({ path, query })
        if (getError) throw getError
        return result ?? overview({ subscription: [pkg()] })
      },
      post: async () => { throw new Error("usage 不应发 POST") },
    }),
    option: () => false,
  }
}

test("createUsage：SWR 缓存，两次调用只打一次上游；查询参数按契约", async () => {
  const deps = makeDeps()
  const usage = createUsage(deps)
  const a = await usage(async () => ({}), "dumate")
  const b = await usage(async () => ({}), "dumate")
  assert.equal(deps.calls.length, 1)
  assert.equal(deps.calls[0].path, "/api/dumate/points/quota_overview")
  assert.deepEqual(deps.calls[0].query, {
    timezone: "Asia/Shanghai",
    clientType: "desktop",
    ignoreLoginBonus: "true",
  })
  assert.equal(a.balance, b.balance)
  assert.equal(a.signIn, "kept")
})

test("createUsage：上游 signIn:expired → 返回 expired，不抛", async () => {
  const err = Object.assign(new Error("登录凭证已过期"), { status: 401, code: "session_expired", signIn: "expired" })
  const usage = createUsage(makeDeps({ getError: err }))
  const u = await usage(async () => ({}), "dumate")
  assert.equal(u.signIn, "expired")
  assert.match(u.error, /过期/)
})

test("createUsage：普通上游失败 → signIn kept + error 文案", async () => {
  const err = Object.assign(new Error("上游 503"), { status: 503, code: "upstream_unavailable", signIn: "kept" })
  const usage = createUsage(makeDeps({ getError: err }))
  const u = await usage(async () => ({}), "dumate")
  assert.equal(u.signIn, "kept")
  assert.match(u.error, /503/)
})

test("createUsage：getAuth 抛错 → expired；deps 缺契约函数 → 构造时抛", async () => {
  const usage = createUsage(makeDeps())
  const u = await usage(async () => { throw new Error("no auth") }, "dumate")
  assert.equal(u.signIn, "expired")
  assert.throws(() => createUsage({}), TypeError)
})

test("createUsage：按 uid 隔离缓存，两个账号各打一次上游", async () => {
  const calls = []
  const deps = makeDeps({ calls })
  let uid = "uid-A"
  deps.credsOf = () => ({ ...CREDS, uid })
  const usage = createUsage(deps)
  await usage(async () => ({}), "dumate")
  uid = "uid-B"
  await usage(async () => ({}), "dumate")
  assert.equal(calls.length, 2)
})
// ── used 池不许进「未来分期」（PR #8 报告的真实缺陷） ────────────────────
//
// 事故：`status="used"` 是**已经用完的历史包**，原实现用 `status !== "active"`
// 把它们也算进「未来分期」，于是卡片显示「未来分期 6620 积分未生效」——
// 而那是已经花掉的积分。用户会以为还有额度在路上。
// main 上这个 bug 一直存在（PR #8 提了但未被合并，这轮用测试+修复补上）。

test("used 池不计入未来分期（核心回归）", () => {
  const active = pkg({ status: "active", totalPoints: 10000, usedPoints: 2000 })
  const usedPools = [
    pkg({ status: "used", totalPoints: 50, usedPoints: 50 }),
    pkg({ status: "used", totalPoints: 5000, usedPoints: 5000 }),
    pkg({ status: "used", totalPoints: 20, usedPoints: 20 }),
  ]
  const u = computeUsage(overview({ subscription: [active, ...usedPools] }), CREDS)

  const future = u.windows.find((w) => w.name === "未来分期")
  assert.equal(future, undefined, `used 池合计 5070 不该产生未来分期窗口，实际：${future?.display}`)
  // 余额只按 active 算，不受 used 池影响
  assert.equal(u.windows[0].display, "已用 2000 / 10000 积分")
})

test("真正的 inactive 池仍显示未来分期（不能为了修 bug 把它也屏蔽）", () => {
  const active = pkg({ status: "active", totalPoints: 10000, usedPoints: 2000 })
  const inactive = pkg({ status: "inactive", totalPoints: 3000, usedPoints: 0 })
  const u = computeUsage(overview({ subscription: [active, inactive] }), CREDS)

  const future = u.windows.find((w) => w.name === "未来分期")
  assert.ok(future, "inactive 池必须仍然提示")
  assert.match(future.display, /3000/)
})

test("active + used + inactive 混合：未来分期只算 inactive 那部分", () => {
  const u = computeUsage(
    overview({
      subscription: [
        pkg({ status: "active", totalPoints: 10000, usedPoints: 1000 }),
        pkg({ status: "used", totalPoints: 6620, usedPoints: 6620 }),
        pkg({ status: "inactive", totalPoints: 3000, usedPoints: 0 }),
      ],
    }),
    CREDS,
  )
  const future = u.windows.find((w) => w.name === "未来分期")
  assert.ok(future)
  assert.match(future.display, /3000/, "只能是 3000，不能是 9620")
  assert.equal(/6620|9620/.test(future.display), false, `不该出现 used 池的额度：${future.display}`)
})

test("全部池都是 used：不产生未来分期窗口", () => {
  const u = computeUsage(
    overview({
      subscription: [
        pkg({ status: "used", totalPoints: 5000, usedPoints: 5000 }),
        pkg({ status: "used", totalPoints: 1000, usedPoints: 1000 }),
      ],
    }),
    CREDS,
  )
  assert.equal(u.windows.find((w) => w.name === "未来分期"), undefined)
})
