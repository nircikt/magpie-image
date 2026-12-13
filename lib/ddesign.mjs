// 堆友 D.DESIGN 图像生成客户端（magpie-image 自带，不依赖 magpie-ddesign 插件的运行时）。
//
// 只借两样东西：
//   ① 本机 magpie 已登录的 ddesign 账号凭据（~/.config/magpie/plugin-auth.json）
//   ② 站点自己的出图接口（integrateGenerate + records/detail 轮询）
// 登录、续费、堆豆、签到都归 magpie-ddesign 管；本插件只出图，坏了也不影响它。

import fs from 'node:fs'
import path from 'node:path'

const WEB_BASE = 'https://d.design'
export const API_MEDIA_MODELS = '/api/v1/aigc/model/listIntegrateModel/new'
const API = {
  mediaModels: API_MEDIA_MODELS,
  generateImage: '/api/v1/aigc/records/integrateGenerate',
  taskDetail: '/api/v1/aigc/records/detail',
  generating: '/api/v1/aigc/records/listGenerating',
}

const DONE_WORDS = ['FINISHED', 'SUCCESS', 'SUCCEED', 'SUCCEEDED', 'COMPLETED', 'DONE']
const FAILED_WORDS = ['FAIL', 'FAILED', 'ERROR', 'CANCEL', 'CANCELED', 'CANCELLED', 'REJECT', 'REJECTED', 'STOP', 'STOPPED', 'KILLED', 'TIMEOUT']
const upper = (value) => String(value ?? '').trim().toUpperCase()

/** 出图模型：apiId 是站点下单用的 modelId，展示名给 agent 选。 */
export const IMAGE_MODELS = [
  { id: '全新imageV2 (I2I)', apiId: 'dec7eaea3e4111f18f2e00163e00a7ab', desc: '通用生图，默认选择' },
  { id: '标准图片模型 (I2I)', apiId: 'd4967573501411f08f2e00163e00a7ab', desc: '标准档' },
  { id: '全能图片玩法 (I2I)', apiId: '03871877c5d311f08f2e00163e00a7ab', desc: '多玩法' },
  { id: 'Seedream 5.0 pro (I2I)', apiId: '455bda95909611f18f2e00163e00a7ab', desc: '字节 Seedream' },
  { id: 'Qwen-Image 2.0 (I2I)', apiId: '49b1c59371d311f08f2e00163e00a7ab', desc: '阿里 Qwen-Image' },
  { id: '万相2.7-image (I2I)', apiId: '03871877c5d311f08f2e00163e00b999', desc: '阿里万相' },
  { id: '自由灵感模版 (I2I)', apiId: 'zi_you_ling_gan', desc: '模版玩法' },
]

const DEFAULT_MODEL = IMAGE_MODELS[0]
const RATIOS = {
  '16_9': [16, 9], '4_3': [4, 3], '3_2': [3, 2], '1_1': [1, 1],
  '2_3': [2, 3], '3_4': [3, 4], '9_16': [9, 16],
}
const CLARITY_BASE = { '1K': 1024, '2K': 2048 }

export class ImageError extends Error {
  constructor(message, { code = null, status = 502, payload = null } = {}) {
    super(message)
    this.name = 'ImageError'
    this.code = code
    this.status = status
    this.payload = payload
  }
}

export { resolveCredential as readCredential, saveCredential, hasOwnCredential, STORE_FILE } from './credentials.mjs'

function headersOf(credential) {
  const headers = { accept: 'application/json, text/plain, */*', cookie: String(credential.cookie ?? '') }
  if (credential.csrf) { headers['x-csrf-token'] = String(credential.csrf); headers['x-xsrf-token'] = String(credential.csrf) }
  return headers
}

/** 站点信封：{success, code, message, data}。失败一律翻成 ImageError，绝不静默返回 null。 */
export async function request(credential, apiPath, { method = 'POST', body, signal, timeoutMs = 60_000, fetchImpl } = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await doFetch(`${WEB_BASE}${apiPath}`, {
      method,
      headers: body === undefined ? headersOf(credential) : { ...headersOf(credential), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await response.text()
    let payload = null
    try { payload = text ? JSON.parse(text) : null } catch { payload = null }
    if (response.status === 401 || payload?.code === 401 || payload?.code === '401') {
      throw new ImageError('堆友登录已失效，跑 magpie plugin login ddesign 重新登录', { code: 'SIGN_IN_REQUIRED', status: 401, payload })
    }
    if (payload?.success === false) {
      throw new ImageError(payload.detailMessage || payload.message || '堆友接口返回失败', { code: payload.code ?? null, status: response.status, payload })
    }
    if (!response.ok) throw new ImageError(`堆友接口返回 ${response.status}`, { status: response.status, payload })
    if (payload === null) throw new ImageError('堆友接口返回了非 JSON 内容', { code: 'BAD_PAYLOAD' })
    return payload.data ?? null
  } catch (error) {
    if (error instanceof ImageError) throw error
    if (signal?.aborted) throw new ImageError('请求已取消', { code: 'ABORTED' })
    throw new ImageError(String(error?.message ?? error), { code: 'NETWORK' })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function dimsFor(ratio, clarity) {
  const pair = RATIOS[ratio] ?? RATIOS['1_1']
  const base = CLARITY_BASE[clarity] ?? CLARITY_BASE['1K']
  const [rw, rh] = pair
  let width = base
  let height = Math.round((base * rh) / rw)
  if (height > base) { height = base; width = Math.round((base * rw) / rh) }
  const snap = (value) => Math.max(256, Math.round(value / 16) * 16)
  return { width: snap(width), height: snap(height) }
}

export function resolveModel(wanted) {
  const text = String(wanted ?? '').trim().replace(/\s*·\s*免费[0-9０-９]+次\s*$/, '')
  if (!text) return DEFAULT_MODEL
  const byId = IMAGE_MODELS.find((item) => item.id === text || item.apiId === text)
  if (byId) return byId
  const loose = IMAGE_MODELS.find((item) => item.id.toLowerCase().includes(text.toLowerCase()))
  return loose ?? DEFAULT_MODEL
}

/** 下单出图。返回 publicId；站点没给 id 一律当风控失败抛。 */
export async function createImage(credential, { model, prompt, ratio = '1_1', clarity = '1K', count = 1, size, signal, fetchImpl } = {}) {
  const chosen = resolveModel(model)
  const text = String(prompt ?? '').trim()
  if (!text) throw new ImageError('prompt 不能为空', { code: 'EMPTY_PROMPT', status: 400 })
  if (text.length > 2000) throw new ImageError(`提示词最多 2000 字，收到 ${text.length} 字`, { code: 'PROMPT_TOO_LONG', status: 400 })

  const dims = size ? parseSize(size) : dimsFor(ratio, clarity)
  const body = {
    modelId: chosen.apiId,
    workType: 'image',
    prompts: text,
    clarity: CLARITY_BASE[clarity] ? clarity : '1K',
    ratio: RATIOS[ratio] ? ratio : '1_1',
    picNum: Math.min(4, Math.max(1, Number(count) || 1)),
    width: dims.width,
    height: dims.height,
    generateMode: 'INTELLIGENT',
  }
  // 建单 POST 不重试：超时可能已提交，重发会重复扣堆豆。
  const data = await request(credential, API.generateImage, { method: 'POST', body, signal, timeoutMs: 60_000, fetchImpl })
  if (!data?.publicId) throw new ImageError('堆友没有返回任务 id，可能被风控拦下了', { code: 'NO_PUBLIC_ID', payload: data })
  return { publicId: data.publicId, model: chosen.id, params: { ratio: body.ratio, clarity: body.clarity, count: body.picNum, width: dims.width, height: dims.height } }
}

function normalizeTask(record) {
  const rawWorks = [record?.worksItems, record?.results, record?.works].find((item) => Array.isArray(item) && item.length) ?? []
  const works = rawWorks.map((item) => {
    const key = item?.fileWaterId || item?.fileId || null
    return {
      url: key ? (/^https?:\/\//.test(key) ? key : `https://d.design/api/asset/preview?key=${encodeURIComponent(key)}&type=HD`) : null,
      width: item?.width ?? null,
      height: item?.height ?? null,
      state: item?.state ?? null,
    }
  }).filter((item) => item.url)
  const state = upper(record?.state)
  const status = upper(record?.status)
  const failed = FAILED_WORDS.includes(state) || FAILED_WORDS.includes(status)
  const doneFlags = [state ? DONE_WORDS.includes(state) : null, status ? DONE_WORDS.includes(status) : null].filter((flag) => flag !== null)
  return {
    publicId: record?.publicId ?? null,
    state: record?.state ?? null,
    status: record?.status ?? null,
    done: !failed && doneFlags.length > 0 && doneFlags.every(Boolean),
    failed,
    costPoint: record?.costPoint ?? null,
    works,
  }
}

export async function taskDetail(credential, publicId, { signal, fetchImpl } = {}) {
  const data = await request(credential, `${API.taskDetail}?publicId=${encodeURIComponent(publicId)}`, { method: 'GET', signal, fetchImpl })
  return normalizeTask(data)
}

export function parseSize(size) {
  const match = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(String(size ?? '').trim())
  if (!match) throw new ImageError(`size 要写成 1024x1024，收到 ${size}`, { code: 'BAD_SIZE', status: 400 })
  const width = Number(match[1])
  const height = Number(match[2])
  if (width < 256 || height < 256 || width > 4096 || height > 4096) {
    throw new ImageError(`size 要在 256-4096 之间，收到 ${width}x${height}`, { code: 'BAD_SIZE', status: 400 })
  }
  return { width: Math.round(width / 16) * 16, height: Math.round(height / 16) * 16 }
}

/** 下载产物到本地目录。文件名 img-<publicId>-<序号>.<ext>。 */
export async function downloadWorks(credential, publicId, works, dir, { signal, fetchImpl } = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args)
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const files = []
  for (let index = 0; index < works.length; index += 1) {
    const work = works[index]
    const response = await doFetch(work.url, { signal })
    if (!response.ok) throw new ImageError(`产物下载失败 ${response.status}`, { code: 'DOWNLOAD_FAILED', status: response.status })
    const type = String(response.headers.get('content-type') ?? '')
    const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : type.includes('gif') ? 'gif' : 'jpg'
    const file = path.join(dir, `img-${stamp}-${publicId}-${index + 1}.${ext}`)
    fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()))
    files.push({ path: file, url: work.url, width: work.width, height: work.height })
  }
  return files
}