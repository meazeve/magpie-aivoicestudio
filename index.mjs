// magpie-aivoicestudio：把云端 AI Voice Studio（aivoicestudio.app）变成 Magpie 的一个供应商卡片：
// 浏览器登录（Google 账号）、每日自动签到领积分、积分余额。
//
// 站点事实（2027-01-01 实测）：
//   - 登录：better-auth + Google OAuth（首页 /sign-in 点「Sign in with Google」），
//     登录后在 aivoicestudio.app 下种会话 Cookie（名字里带 session/token）；
//     未登录请求接口返回 HTTP 200 + {"code":-1,"message":"Unauthorized"}，/api/auth/get-session 为 null。
//   - 余额：GET /api/credits → {"code":0,"data":{"balance":N}}（未登录 code=-1）。
//   - 签到：POST /api/check-in（注意是 check-in 带连字符，不是 checkin），只认网页会话 Cookie；
//     签到奖励记在积分流水的 daily check-in reward / reward 场景里。
//     GET /api/check-in 不存在（返回 500 Only HTML requests are supported here）。
//   - 规则（官网 FAQ）：连续签到第 1~7 天送 2/2/4/2/2/2/6 积分，共 20；断签从第 1 天重算；
//     签到积分 30 天内有效。
//
// 登录方式：
//   1) 浏览器登录（推荐）：开一个专用 Chrome/Edge profile，点 Sign in with Google 完成登录，
//      CDP 读回 Cookie 存进 magpie 的 plugin-auth.json（access 字段）。
//   2) 粘贴 Cookie：从已登录的浏览器里复制 Cookie 头粘进来，适合浏览器登录窗口不方便时。
//
// magpie 会把入口文件导出的每个函数都当作插件入口，只导出 default 与纯对象 testables。

import path from "node:path"
import os from "node:os"
import { browserSignIn } from "./lib/browser.mjs"
import { pickRealProfile, readSiteCookies } from "./lib/realprofile.mjs"

const PROVIDER = "aivoicestudio"
const NAME = "AI Voice Studio"
// 测试时可用环境变量指向本地假站点；正常使用不设它。
const BASE = (process.env.MAGPIE_AVS_BASE || "https://aivoicestudio.app").replace(/\/+$/, "")
const LOGIN_URL = `${BASE}/sign-in`
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

// 登录窗口等待时长：默认 5 分钟，可用 MAGPIE_AVS_LOGIN_TIMEOUT_MS 调大（单位毫秒；magpie 自身上限约 10 分钟）
function loginTimeoutMs() {
  const raw = Number(process.env.MAGPIE_AVS_LOGIN_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 300000
}

// 取会话 Cookie：浏览器登录存在 access；粘贴 Cookie 的登录方式存在 api 的 key 里。
function cookieOf(auth) {
  const direct = auth?.access ?? auth?.cookie ?? ""
  if (typeof direct === "string" && direct.trim()) return direct.trim()
  if (auth?.type === "api" && typeof auth.key === "string" && auth.key.includes("=")) return auth.key.trim()
  return ""
}

async function jsonFetch(url, { method = "GET", headers = {}, body, timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method,
      headers: { "User-Agent": UA, Accept: "application/json", ...headers },
      body,
      signal: ctrl.signal,
    })
    const text = await res.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = null
    }
    return { status: res.status, ok: res.ok, data, text }
  } catch (e) {
    const aborted = e?.name === "AbortError"
    return { status: 0, ok: false, data: null, text: "", error: aborted ? "请求超时" : String(e?.message ?? e) }
  } finally {
    clearTimeout(timer)
  }
}

function isUnauthorizedText(s) {
  return /unauthor|未登录|未授权|not\s*logged|login\s*required|session.*(expired|invalid)|登录.*(过期|失效)/i.test(String(s || ""))
}

function isAlreadyText(s) {
  return /already|已签到|已经签到|已签过|今天.*签|今日.*签|重复签到/i.test(String(s || ""))
}

function isCaptchaText(s) {
  return /captcha|验证码|turnstile|人机验证/i.test(String(s || ""))
}

// 站点接口统一是 { code, message, data }：code === 0 成功，code === -1 失败（Unauthorized 也走这条路）。
function messageOf(res) {
  const d = res?.data
  if (!d || typeof d !== "object") return ""
  return String(d.message ?? d.msg ?? d.error ?? "")
}

function apiOk(res) {
  return res.status >= 200 && res.status < 300 && res.data && typeof res.data === "object" && res.data.code === 0
}

// 把 POST /api/check-in 的响应翻译成 magpie 的签到结果 { outcome, credit?, streak?, message? }
// outcome ∈ claimed / done / inactive / ineligible / captcha / action_required / failed
function interpretCheckin(res) {
  const s = res.status
  const d = res.data
  if (s === 0) return { outcome: "failed", message: `连接 AI Voice Studio 失败：${res.error}` }
  if (s === 401 || s === 403) return { outcome: "failed", message: "网页登录已过期，请重新登录", signIn: "expired" }
  const msg = messageOf(res)
  if (s >= 400 && !d) return { outcome: "failed", message: `签到失败（HTTP ${s}）` }

  if (apiOk(res)) {
    const body = d.data && typeof d.data === "object" ? d.data : d
    const rawCredit =
      body.credits ?? body.credit ?? body.reward ?? body.amount ?? body.creditsAwarded ?? body.credits_awarded ??
      body.rewardCredits ?? body.checkin?.credits ?? body.check_in?.credits
    const rawStreak =
      body.streak ?? body.streakDays ?? body.streak_days ?? body.consecutiveDays ?? body.consecutive_days ??
      body.days ?? body.checkin?.streak ?? body.check_in?.streak
    const credit = rawCredit !== null && rawCredit !== undefined && Number.isFinite(Number(rawCredit)) ? Number(rawCredit) : undefined
    const streak = rawStreak !== null && rawStreak !== undefined && Number.isFinite(Number(rawStreak)) ? Number(rawStreak) : undefined
    const serverMsg = msg && !/^(success|ok)$/i.test(msg) ? msg : ""
    return {
      outcome: "claimed",
      ...(credit !== undefined ? { credit } : {}),
      ...(streak !== undefined ? { streak } : {}),
      message: credit !== undefined ? `签到成功，+${credit} 积分${streak ? `（连续 ${streak} 天）` : ""}` : serverMsg || "签到成功",
    }
  }

  // code !== 0 的业务失败：按 message 归类
  if (isUnauthorizedText(msg) || (d && d.code === 401)) {
    return { outcome: "failed", message: "网页登录已过期，请重新登录", signIn: "expired" }
  }
  if (isAlreadyText(msg)) return { outcome: "done", message: msg || "今天已经签过了" }
  if (isCaptchaText(msg)) return { outcome: "captcha", message: msg || "签到需要人机验证，请到网页手动签到" }
  if (/暂停|未开始|未开启|not\s*start|not\s*found|活动/i.test(msg)) {
    return { outcome: "inactive", message: msg || "当前没有每日签到活动" }
  }
  return { outcome: "failed", message: msg || `签到失败（code ${d?.code ?? "?"}）` }
}

// GET /api/credits → { balance } | { error, expired? }
function interpretCredits(res) {
  if (res.status === 0) return { error: `连接 AI Voice Studio 失败：${res.error}` }
  const msg = messageOf(res)
  if (res.status === 401 || res.status === 403 || isUnauthorizedText(msg)) {
    return { error: "登录已过期，请重新登录", expired: true }
  }
  if (!apiOk(res)) return { error: msg || `积分查询失败（HTTP ${res.status}）` }
  const body = res.data.data && typeof res.data.data === "object" ? res.data.data : res.data
  const raw = body.balance ?? body.credits ?? body.available ?? body.availableCredits
  const balance = Number(raw)
  if (raw === undefined || raw === null || !Number.isFinite(balance)) return { error: "积分响应里没有 balance" }
  return { balance }
}

// GET /api/user/info → { user } 或 null（拿不到也不影响登录）
function userOf(res) {
  if (!apiOk(res)) return null
  const u = res.data.data && typeof res.data.data === "object" ? res.data.data : res.data
  if (!u || typeof u !== "object") return null
  return {
    id: u.id ?? u.userId ?? u.user_id ?? "",
    name: u.name ?? u.nickname ?? u.username ?? u.displayName ?? "",
    email: u.email ?? "",
  }
}

async function webCredits(cookie, timeoutMs = 15000) {
  const res = await jsonFetch(`${BASE}/api/credits`, {
    headers: { Cookie: cookie, Referer: `${BASE}/` },
    timeoutMs,
  })
  return { res, info: interpretCredits(res) }
}

async function webUser(cookie, timeoutMs = 15000) {
  const res = await jsonFetch(`${BASE}/api/user/info`, {
    headers: { Cookie: cookie, Referer: `${BASE}/` },
    timeoutMs,
  })
  return userOf(res)
}

function creditsCard(info, user) {
  const who = user?.name || user?.email || ""
  return {
    plan: "AI Voice Studio",
    ...(who ? { user: who } : {}),
    balance: `${info.balance} 积分可用`,
    windows: [
      {
        name: "积分",
        display: `余额 ${info.balance} 积分`,
        unit: "积分",
      },
    ],
  }
}

function defaultConfigDir() {
  const home = os.homedir()
  if (process.platform === "win32") {
    const appdata = process.env.APPDATA || path.join(home, "AppData", "Roaming")
    return path.join(appdata, "magpie")
  }
  return path.join(home, ".config", "magpie")
}

/** 插件入口。magpie 会把 config/auth 钩子挂到这个 provider 上。 */
export default async function AIVoiceStudioPlugin({ directory } = {}) {
  const configDir = directory || defaultConfigDir()
  const profileDir = path.join(configDir, "aivoicestudio-browser")
  let cachedUser = ""

  return {
    // 不注册任何聊天模型：只让这个供应商以名字出现在 magpie 里（签到与余额卡片挂在它下面）。
    config: async (cfg) => {
      if (!cfg.provider || typeof cfg.provider !== "object") cfg.provider = {}
      const was = cfg.provider[PROVIDER] && typeof cfg.provider[PROVIDER] === "object" ? cfg.provider[PROVIDER] : {}
      cfg.provider[PROVIDER] = {
        ...was,
        name: typeof was.name === "string" && was.name ? was.name : NAME,
      }
    },

    auth: {
      provider: PROVIDER,

      methods: [
        {
          type: "oauth",
          label: "日常浏览器登录（推荐：Google 登录态直接读取）",
          authorize() {
            return {
              url: "",
              opened: true,
              instructions:
                "先完全退出 Chrome/Edge（右下角托盘里的后台图标也要退出），再点确认。插件会用你平时的浏览器配置打开 AI Voice Studio：平时登录过的话会直接读取登录态，无需再登录；没登录过就在窗口里点「Sign in with Google」正常登录。只读取 aivoicestudio.app 这一个站的 Cookie，读完后浏览器保持打开。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                try {
                  const cand = pickRealProfile()
                  if (!cand) {
                    return {
                      type: "failed",
                      error: "没有找到带日常使用记录的 Chrome/Edge（改用「浏览器登录」或「粘贴 Cookie」方式）",
                    }
                  }
                  const { cookieHeader, verified } = await readSiteCookies({
                    ...cand,
                    startUrl: LOGIN_URL,
                    cookieHost: "aivoicestudio.app",
                    timeoutMs: loginTimeoutMs(),
                    signal,
                    verify: async (cookie) => {
                      const { info } = await webCredits(cookie)
                      if (info.error) return null
                      const user = (await webUser(cookie)) || {}
                      return { balance: info.balance, user }
                    },
                  })
                  const user = verified?.user || {}
                  cachedUser = String(user.name || user.email || "")
                  return {
                    type: "success",
                    access: cookieHeader, // 网页会话 Cookie，签到与余额都用它
                    refresh: "",
                    expires: 0,
                    accountId: `avs-${user.id || user.email || "account"}`,
                    uid: user.id || undefined,
                    username: user.name || user.email || undefined,
                    source: "browser-profile",
                  }
                } catch (e) {
                  if (e?.cancelled) return { type: "failed", error: "登录已取消" }
                  if (e?.browserBusy) return { type: "failed", error: String(e?.message ?? e) }
                  return { type: "failed", error: `AI Voice Studio 登录失败：${String(e?.message ?? e)}` }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "浏览器登录（Google 账号，自动签到 + 积分余额）",
          authorize() {
            return {
              url: "",
              opened: true,
              instructions:
                "会打开一个专用于 AI Voice Studio 的浏览器窗口。请点窗口里的「Sign in with Google」用 Google 账号登录；登录完成后窗口会自动关闭，无需手动操作。若窗口里已经登录过，会自动完成。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                try {
                  const { cookieHeader, verified } = await browserSignIn({
                    profileDir,
                    startUrl: LOGIN_URL,
                    cookieHost: "aivoicestudio.app",
                    timeoutMs: loginTimeoutMs(),
                    signal,
                    verify: async (cookie) => {
                      const { info } = await webCredits(cookie)
                      if (info.error) return null
                      const user = (await webUser(cookie)) || {}
                      return { balance: info.balance, user }
                    },
                  })
                  const user = verified?.user || {}
                  cachedUser = String(user.name || user.email || "")
                  return {
                    type: "success",
                    access: cookieHeader, // 网页会话 Cookie，签到与余额都用它
                    refresh: "",
                    expires: 0,
                    accountId: `avs-${user.id || user.email || "account"}`,
                    uid: user.id || undefined,
                    username: user.name || user.email || undefined,
                    source: "browser",
                  }
                } catch (e) {
                  if (e?.cancelled) return { type: "failed", error: "登录已取消" }
                  return { type: "failed", error: `AI Voice Studio 登录失败：${String(e?.message ?? e)}` }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "粘贴 Cookie（从已登录的浏览器复制 Cookie 头）",
          placeholder: "__Secure-better-auth.session_token=...",
        },
      ],

      // 每日自动签到：POST /api/check-in，只认网页会话 Cookie。
      async checkin(getAuth) {
        let auth
        try {
          auth = await Promise.resolve().then(getAuth)
        } catch (e) {
          const msg = String(e?.message ?? e)
          return { outcome: "failed", message: msg || "读取登录信息失败", ...(/401|403|expired|sign.?in/i.test(msg) ? { signIn: "expired" } : {}) }
        }
        const cookie = cookieOf(auth)
        if (!cookie) return { outcome: "failed", message: "尚未登录 AI Voice Studio", signIn: "expired" }
        const res = await jsonFetch(`${BASE}/api/check-in`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            Origin: BASE,
            Referer: `${BASE}/`,
            "Content-Type": "application/json",
            Accept: "application/json, text/plain, */*",
          },
          body: "{}",
          timeoutMs: 15000,
        })
        return interpretCheckin(res)
      },

      async usage(getAuth) {
        let auth
        try {
          auth = await Promise.resolve().then(getAuth)
        } catch (e) {
          return { error: String(e?.message ?? e) || "读取登录信息失败", windows: [] }
        }
        if (!auth) return { error: "尚未登录 AI Voice Studio", windows: [] }
        const cookie = cookieOf(auth)
        if (!cookie) return { error: "尚未登录 AI Voice Studio", windows: [] }

        if (!cachedUser) {
          const name = auth.username || auth.name || auth.accountId || auth.uid || ""
          if (name) cachedUser = String(name)
        }

        const { info } = await webCredits(cookie)
        if (info.error) {
          return {
            plan: "AI Voice Studio",
            error: info.error,
            windows: [],
            ...(info.expired ? { signIn: "expired" } : {}),
          }
        }
        return creditsCard(info, cachedUser ? { name: cachedUser } : null)
      },

      async action(_getAuth, _provider, { id } = {}) {
        if (id === "open-console" || !id) return { url: `${BASE}/` }
        return { message: "未知操作" }
      },
    },
  }
}

/** 纯函数与常量，供测试读取（magpie 会跳过非函数导出）。 */
export const testables = {
  PROVIDER,
  NAME,
  BASE,
  LOGIN_URL,
  cookieOf,
  messageOf,
  apiOk,
  isUnauthorizedText,
  isAlreadyText,
  isCaptchaText,
  interpretCheckin,
  interpretCredits,
  userOf,
  creditsCard,
}
