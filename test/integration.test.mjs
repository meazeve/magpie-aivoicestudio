// 集成测试：起一个本地假站点模拟 aivoicestudio.app 的接口，把插件整条链路走一遍。
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const seen = []
let server
let base

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (c) => chunks.push(c))
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8")
        seen.push({ method: req.method, url: req.url, headers: req.headers, body })
        const cookie = req.headers.cookie || ""
        const json = (status, data) => {
          res.writeHead(status, { "content-type": "application/json" })
          res.end(JSON.stringify(data))
        }
        if (req.url === "/api/check-in" && req.method === "POST") {
          if (cookie.includes("good_token=1")) {
            if (req.headers["x-test-already"] === "1" || cookie.includes("already=1")) {
              return json(200, { code: -1, message: "Already checked in today" })
            }
            if (cookie.includes("captcha=1")) return json(200, { code: -1, message: "captcha required" })
            return json(200, { code: 0, message: "success", data: { credits: 4, streak: 3 } })
          }
          if (cookie.includes("stale_token=1")) return json(401, { code: -1, message: "Unauthorized" })
          return json(200, { code: -1, message: "Unauthorized" })
        }
        if (req.url === "/api/credits" && req.method === "GET") {
          if (cookie.includes("good_token=1")) return json(200, { code: 0, data: { balance: 42 } })
          return json(200, { code: -1, message: "Unauthorized" })
        }
        if (req.url === "/api/user/info" && req.method === "GET") {
          if (cookie.includes("good_token=1")) return json(200, { code: 0, data: { id: "u1", name: "Tester", email: "t@example.com" } })
          return json(200, { code: -1, message: "Unauthorized" })
        }
        json(404, { code: 404, message: "Not Found" })
      })
    })
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}`
      resolve()
    })
  })
}

let pluginFactory
test.before(async () => {
  await startServer()
  process.env.MAGPIE_AVS_BASE = base
  const mod = await import(`../index.mjs?base=${encodeURIComponent(base)}`)
  pluginFactory = mod.default
})
test.after(() => server?.close())

async function plugin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "avs-test-"))
  return pluginFactory({ directory: dir })
}

const getGood = async () => ({ type: "oauth", access: "good_token=1", accountId: "avs-u1", username: "Tester" })
const getStale = async () => ({ type: "oauth", access: "stale_token=1" })
const getPasted = async () => ({ type: "api", key: "good_token=1" })

test("checkin: POST /api/check-in with session cookie, claimed +4 streak 3", async () => {
  seen.length = 0
  const p = await plugin()
  const r = await p.auth.checkin(getGood)
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 4)
  assert.equal(r.streak, 3)
  const req = seen.find((x) => x.url === "/api/check-in")
  assert.ok(req, "calls /api/check-in")
  assert.equal(req.method, "POST")
  assert.match(req.headers.cookie, /good_token=1/)
  assert.equal(req.headers.origin, base)
  assert.equal(req.headers.referer, base + "/")
})

test("checkin: already checked in -> done", async () => {
  const p = await plugin()
  const r = await p.auth.checkin(async () => ({ type: "oauth", access: "good_token=1; already=1" }))
  assert.equal(r.outcome, "done")
})

test("checkin: stale cookie -> failed + signIn expired", async () => {
  const p = await plugin()
  const r = await p.auth.checkin(getStale)
  assert.equal(r.outcome, "failed")
  assert.equal(r.signIn, "expired")
})

test("checkin: no login -> failed, no request sent", async () => {
  seen.length = 0
  const p = await plugin()
  const r = await p.auth.checkin(async () => null)
  assert.equal(r.outcome, "failed")
  assert.equal(seen.length, 0)
})

test("checkin: captcha response -> captcha", async () => {
  const p = await plugin()
  const r = await p.auth.checkin(async () => ({ type: "oauth", access: "good_token=1; captcha=1" }))
  assert.equal(r.outcome, "captcha")
})

test("checkin: pasted cookie login also works", async () => {
  const p = await plugin()
  const r = await p.auth.checkin(getPasted)
  assert.equal(r.outcome, "claimed")
  assert.equal(r.credit, 4)
})

test("usage: shows balance 42 on card", async () => {
  const p = await plugin()
  const u = await p.auth.usage(getGood)
  assert.equal(u.balance, "42 积分可用")
  assert.equal(u.user, "Tester")
  assert.equal(u.windows[0].unit, "积分")
})

test("usage: stale cookie reports expired", async () => {
  const p = await plugin()
  const u = await p.auth.usage(getStale)
  assert.equal(u.signIn, "expired")
  assert.ok(u.error)
})

test("usage: no login reports error without request", async () => {
  seen.length = 0
  const p = await plugin()
  const u = await p.auth.usage(async () => null)
  assert.ok(u.error)
  assert.equal(seen.length, 0)
})

test("config: registers provider name, no models added", async () => {
  const p = await plugin()
  const cfg = {}
  await p.config(cfg)
  assert.equal(cfg.provider.aivoicestudio.name, "AI Voice Studio")
  assert.equal(cfg.provider.aivoicestudio.models, undefined)
})

test("authorize: browser login method has required shape", async () => {
  const p = await plugin()
  const m = p.auth.methods[0]
  assert.equal(m.type, "oauth")
  const a = m.authorize()
  assert.equal(a.opened, true)
  assert.equal(a.method, "auto")
  assert.equal(typeof a.callback, "function")
  assert.doesNotMatch(a.url, /https?:\/\//, "does not open an external OAuth url directly")
})
