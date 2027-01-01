// 单元测试：签到 / 积分响应映射、Cookie 提取与拼接。
import test from "node:test"
import assert from "node:assert/strict"
import { cookieHeaderFor } from "../lib/browser.mjs"

process.env.MAGPIE_AVS_BASE = "http://127.0.0.1:9" // 单元测试不发真实请求
const { testables } = await import("../index.mjs")
const { interpretCheckin, interpretCredits, userOf, creditsCard, cookieOf, messageOf } = testables

const res = (status, data) => ({ status, ok: status >= 200 && status < 300, data, text: data ? JSON.stringify(data) : "" })

test("checkin: code 0 with credits + streak -> claimed", () => {
  const r = interpretCheckin(res(200, { code: 0, message: "success", data: { credits: 4, streak: 3 } }))
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 4)
  assert.equal(r.streak, 3)
  assert.match(r.message, /\+4 积分/)
})

test("checkin: code 0 with alternate field names still parses credit", () => {
  assert.equal(interpretCheckin(res(200, { code: 0, data: { reward: 2, consecutiveDays: 1 } })).credit, 2)
  assert.equal(interpretCheckin(res(200, { code: 0, data: { creditsAwarded: 6, streakDays: 7 } })).credit, 6)
  const nested = interpretCheckin(res(200, { code: 0, data: { checkin: { credits: 2, streak: 2 } } }))
  assert.equal(nested.credit, 2)
  assert.equal(nested.streak, 2)
})

test("checkin: code 0 without parseable reward -> claimed with default message", () => {
  const r = interpretCheckin(res(200, { code: 0, message: "ok", data: {} }))
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, undefined)
  assert.ok(r.message)
})

test("checkin: already checked in -> done", () => {
  for (const msg of ["Already checked in today", "今天已经签到过了", "You have already checked in"]) {
    const r = interpretCheckin(res(200, { code: -1, message: msg }))
    assert.equal(r.outcome, "done", msg)
  }
})

test("checkin: unauthorized (HTTP 401 or code -1 Unauthorized) -> failed + expired", () => {
  const a = interpretCheckin(res(401, { code: -1, message: "Unauthorized" }))
  assert.equal(a.outcome, "failed")
  assert.equal(a.signIn, "expired")
  const b = interpretCheckin(res(200, { code: -1, message: "未登录" }))
  assert.equal(b.outcome, "failed")
  assert.equal(b.signIn, "expired")
})

test("checkin: captcha required -> captcha, never attempted bypass", () => {
  const r = interpretCheckin(res(200, { code: -1, message: "Please complete captcha" }))
  assert.equal(r.outcome, "captcha")
})

test("checkin: activity not running -> inactive", () => {
  const r = interpretCheckin(res(200, { code: -1, message: "活动未开启" }))
  assert.equal(r.outcome, "inactive")
})

test("checkin: unknown failure -> failed with server message", () => {
  const r = interpretCheckin(res(200, { code: -1, message: "服务器开小差了" }))
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /服务器开小差/)
})

test("checkin: network error -> failed", () => {
  const r = interpretCheckin({ status: 0, ok: false, data: null, text: "", error: "请求超时" })
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /请求超时/)
})

test("checkin: 500 with non-JSON body -> failed", () => {
  const r = interpretCheckin({ status: 500, ok: false, data: null, text: "Internal Server Error" })
  assert.equal(r.outcome, "failed")
  assert.match(r.message, /HTTP 500/)
})

test("credits: code 0 balance parsed", () => {
  const r = interpretCredits(res(200, { code: 0, data: { balance: 42 } }))
  assert.equal(r.balance, 42)
})

test("credits: unauthorized -> expired", () => {
  const a = interpretCredits(res(200, { code: -1, message: "Unauthorized" }))
  assert.equal(a.expired, true)
  const b = interpretCredits(res(401, {}))
  assert.equal(b.expired, true)
  const c = interpretCredits(res(200, { code: -1, message: "未登录" }))
  assert.equal(c.expired, true)
})

test("credits: missing balance -> error", () => {
  const r = interpretCredits(res(200, { code: 0, data: {} }))
  assert.ok(r.error)
})

test("credits: network error -> error", () => {
  const r = interpretCredits({ status: 0, ok: false, data: null, text: "", error: "连接被拒绝" })
  assert.match(r.error, /连接被拒绝/)
})

test("creditsCard: balance shown in card windows", () => {
  const c = creditsCard({ balance: 20 }, { name: "Tester" })
  assert.match(c.balance, /20 积分可用/)
  assert.equal(c.user, "Tester")
  assert.equal(c.windows.length, 1)
})

test("userOf: parses user record, tolerates missing fields", () => {
  const u = userOf(res(200, { code: 0, data: { id: "u1", name: "Ann", email: "a@b.c" } }))
  assert.deepEqual(u, { id: "u1", name: "Ann", email: "a@b.c" })
  const n = userOf(res(200, { code: -1, message: "Unauthorized" }))
  assert.equal(n, null)
})

test("messageOf: supports message/msg/error", () => {
  assert.equal(messageOf(res(200, { message: "m" })), "m")
  assert.equal(messageOf(res(200, { msg: "g" })), "g")
  assert.equal(messageOf(res(200, { error: "e" })), "e")
  assert.equal(messageOf(res(200, null)), "")
})

test("cookieOf: takes access for browser login, key for pasted cookie", () => {
  assert.equal(cookieOf({ type: "oauth", access: "a=1; b=2" }), "a=1; b=2")
  assert.equal(cookieOf({ type: "api", key: "__Secure-better-auth.session_token=xyz", access: "" }), "__Secure-better-auth.session_token=xyz")
  assert.equal(cookieOf({ type: "api", key: "random-key-without-equals" }), "")
  assert.equal(cookieOf(null), "")
})

test("cookieHeaderFor: keeps session cookies of target host, drops state/csrf and other hosts", () => {
  const cookies = [
    { domain: ".aivoicestudio.app", name: "__Secure-better-auth.session_token", value: "tok", path: "/", session: true },
    { domain: "aivoicestudio.app", name: "better-auth.session_data", value: "dat", path: "/api", session: true },
    { domain: "aivoicestudio.app", name: "oauth_state", value: "s", path: "/", session: true },
    { domain: "accounts.google.com", name: "SID", value: "g", path: "/", session: true },
    { domain: "aivoicestudio.app", name: "theme", value: "dark", path: "/settings" },
  ]
  const header = cookieHeaderFor(cookies, "aivoicestudio.app")
  assert.match(header, /__Secure-better-auth\.session_token=tok/)
  assert.match(header, /better-auth\.session_data=dat/)
  assert.doesNotMatch(header, /oauth_state/)
  assert.doesNotMatch(header, /SID=/)
})

test("cookieHeaderFor: drops expired persistent cookies", () => {
  const header = cookieHeaderFor(
    [{ domain: "aivoicestudio.app", name: "session_token", value: "old", path: "/", session: false, expires: 1 }],
    "aivoicestudio.app",
  )
  assert.equal(header, "")
})
