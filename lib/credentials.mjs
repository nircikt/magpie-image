// 凭据来源分级：本插件自带一份，不依赖堆友插件是否还装着。
//
// 顺序（先到先用）：
//   1. 环境变量 MAGPIE_IMAGE_COOKIE / MAGPIE_IMAGE_CSRF
//   2. 本插件自己的凭据文件 ~/.config/magpie/magpie-image/credentials.json
//      （用 image_login 工具写入，粘贴一次 Cookie 就够）
//   3. 本机 magpie 已登录的堆友账号（plugin-auth.json 的 ddesign / ddesign#xxx）
//
// 第 3 条只是便利：堆友插件被卸载、账号被清掉，前两条照样能出图。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const STORE_DIR = path.join(os.homedir(), '.config', 'magpie', 'magpie-image')
export const STORE_FILE = path.join(STORE_DIR, 'credentials.json')

function normalizeCookie(text) {
  if (!text) return ''
  let cookie = String(text)
  if (/^cookie:\s*/i.test(cookie)) cookie = cookie.replace(/^cookie:\s*/i, '')
  if (cookie.startsWith('Bearer ')) return ''
  return cookie.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line.includes('='))
    .join('; ')
}

export function csrfOf(metadata, cookie) {
  const direct = String(metadata?.csrf ?? metadata?.xsrf ?? '').trim()
  if (direct) return direct
  const match = /(?:^|;\s*)XSRF-TOKEN=([^;]+)/.exec(cookie)
  if (!match) return ''
  try { return decodeURIComponent(match[1]) } catch { return match[1] }
}

function fromEnv() {
  const cookie = normalizeCookie(process.env.MAGPIE_IMAGE_COOKIE ?? '')
  if (!cookie) return null
  const csrf = String(process.env.MAGPIE_IMAGE_CSRF ?? '').trim() || csrfOf({}, cookie)
  return { source: 'env', account: 'env', cookie, csrf }
}

function fromStore() {
  try {
    if (!fs.existsSync(STORE_FILE)) return null
    const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
    const cookie = normalizeCookie(data?.cookie ?? '')
    if (!cookie) return null
    return { source: 'store', account: data?.account ?? 'self', cookie, csrf: String(data?.csrf ?? '').trim() || csrfOf(data?.metadata ?? {}, cookie) }
  } catch { return null }
}

function fromMagpieAccount(options = {}) {
  const file = path.join(os.homedir(), '.config', 'magpie', 'plugin-auth.json')
  if (!fs.existsSync(file)) return null
  let store
  try { store = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  const wanted = String(options.account ?? '').trim()
  const keys = Object.keys(store).filter((key) => key === 'ddesign' || key.startsWith('ddesign#'))
  if (!keys.length) return null
  const chosen = wanted
    ? keys.find((key) => key === `ddesign#${wanted}` || key === wanted) ?? keys.find((key) => key.endsWith(`#${wanted}`))
    : keys[0]
  if (!chosen) return null
  const entry = store[chosen] ?? {}
  const raw = [entry.metadata?.cookie, entry.metadata?.cookies, entry.access, entry.key, entry.token]
  const cookie = normalizeCookie(raw.find((value) => normalizeCookie(String(value ?? '').trim())))
  if (!cookie) return null
  return { source: 'magpie-ddesign', account: chosen, cookie, csrf: csrfOf(entry.metadata, cookie) }
}

/** 按分级顺序取凭据；一条都没有时抛错并说清怎么补。 */
export function resolveCredential(options = {}) {
  const credential = fromEnv() ?? fromStore() ?? fromMagpieAccount(options)
  if (credential) return credential
  const error = new Error('没有可用的堆友登录态：跑 image_login 粘贴一次 Cookie，或设 MAGPIE_IMAGE_COOKIE，或在 magpie 里登录堆友账号')
  error.code = 'NOT_SIGNED_IN'
  error.status = 401
  throw error
}

/** 把 Cookie 存进本插件自己的凭据文件（0600 语义：目录只给自己读）。 */
export function saveCredential({ cookie: rawCookie, csrf } = {}) {
  const cookie = normalizeCookie(rawCookie ?? '')
  if (!cookie) {
    const error = new Error('cookie 为空，粘贴 d.design 的完整 Cookie')
    error.code = 'EMPTY_COOKIE'
    error.status = 400
    throw error
  }
  fs.mkdirSync(STORE_DIR, { recursive: true })
  const payload = { cookie, csrf: String(csrf ?? '').trim() || csrfOf({}, cookie), savedAt: new Date().toISOString() }
  fs.writeFileSync(STORE_FILE, JSON.stringify(payload, null, 2))
  try { fs.chmodSync(STORE_FILE, 0o600) } catch { /* Windows 上 chmod 无效，忽略 */ }
  return { file: STORE_FILE, length: cookie.length, csrf: Boolean(payload.csrf) }
}

export function hasOwnCredential() {
  try { return fs.existsSync(STORE_FILE) } catch { return false }
}