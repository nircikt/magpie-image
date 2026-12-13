// magpie-image 的工具面。三个工具：出图、查任务、列模型。
//
// 出图是异步的：站点建单后要轮询 records/detail，几十秒到几分钟。
// 宿主的 ctx.abort 只有 55 秒，所以 generate_image 等到预算用完就把 publicId
// 交回去，让 agent 用 image_task 接着查——绝不硬撑到被宿主掐断。

import path from 'node:path'
import os from 'node:os'
import {
  API_MEDIA_MODELS,
  IMAGE_MODELS,
  ImageError,
  createImage,
  downloadWorks,
  hasOwnCredential,
  readCredential,
  request,
  saveCredential,
  STORE_FILE,
  taskDetail,
} from './ddesign.mjs'

const DEFAULT_TIMEOUT_MS = 45_000
const POLL_MS = 2_500

function saveDir(options = {}) {
  const raw = String(options.saveDir ?? process.env.MAGPIE_IMAGE_DIR ?? '').trim()
  if (raw) return path.resolve(raw)
  return path.join(os.homedir(), '.config', 'magpie', 'generated-images')
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new ImageError('已取消', { code: 'ABORTED' })); return }
    const onAbort = () => { clearTimeout(timer); reject(new ImageError('已取消', { code: 'ABORTED' })) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function json(value) {
  return { text: JSON.stringify(value, null, 2) }
}

export function createImageTools({ fetcher, options = {} } = {}) {
  const credential = () => readCredential({ account: options.account, fetcher })

  const generateImage = async (args = {}, ctx = {}) => {
    const signal = ctx?.abort
    const cred = credential()
    const { prompt, model, ratio, clarity, count, size, save_dir: saveDirArg, wait_ms: waitMs } = args
    const started = Date.now()
    const budget = Number.isFinite(waitMs) && waitMs > 0 ? Math.min(waitMs, 120_000) : DEFAULT_TIMEOUT_MS
    const submitted = await createImage(cred, {
      model, prompt, ratio, clarity, count, size, signal, fetchImpl: fetcher,
    })
    for (;;) {
      if (signal?.aborted) {
        return json({
          status: 'submitted',
          publicId: submitted.publicId,
          model: submitted.model,
          params: submitted.params,
          note: '请求被取消；用 image_task 传这个 publicId 接着查结果，别重新下单（会重复扣堆豆）',
        })
      }
      const task = await taskDetail(cred, submitted.publicId, { signal, fetchImpl: fetcher })
      if (task.done) {
        const dir = path.resolve(String(saveDirArg ?? '')) || saveDir(options)
        const files = await downloadWorks(cred, submitted.publicId, task.works, dir, { signal, fetchImpl: fetcher })
        return json({
          status: 'done',
          model: submitted.model,
          params: submitted.params,
          costPoint: task.costPoint,
          elapsedMs: Date.now() - started,
          files: files.map((file) => file.path),
          markdown: files.map((file) => `![${path.basename(file.path)}](<${file.path}>)`).join('\n'),
        })
      }
      if (task.failed) {
        return json({ status: 'failed', publicId: submitted.publicId, model: submitted.model, state: task.state, status: task.status, hint: '用 image_task 复查；别原样重下单' })
      }
      if (Date.now() - started > budget) {
        return json({
          status: 'running',
          publicId: submitted.publicId,
          model: submitted.model,
          params: submitted.params,
          state: task.state,
          elapsedMs: Date.now() - started,
          note: `已等 ${Math.round(budget / 1000)} 秒仍在生成；用 image_task 传 publicId=${submitted.publicId} 接着查，别重新下单`,
        })
      }
      await abortableSleep(POLL_MS, signal)
    }
  }

  const imageTask = async (args = {}, ctx = {}) => {
    const cred = credential()
    const publicId = String(args.public_id ?? args.publicId ?? '').trim()
    if (!publicId) throw new ImageError('public_id 必填', { code: 'MISSING_PUBLIC_ID', status: 400 })
    const task = await taskDetail(cred, publicId, { signal: ctx?.abort, fetchImpl: fetcher })
    if (!task.done) {
      return json({ status: task.failed ? 'failed' : 'running', publicId, state: task.state, siteStatus: task.status, works: task.works.length })
    }
    const dir = path.resolve(String(args.save_dir ?? '')) || saveDir(options)
    const files = await downloadWorks(cred, publicId, task.works, dir, { signal: ctx?.abort, fetchImpl: fetcher })
    return json({
      status: 'done',
      publicId,
      costPoint: task.costPoint,
      files: files.map((file) => file.path),
      markdown: files.map((file) => `![${path.basename(file.path)}](<${file.path}>)`).join('\n'),
    })
  }

  const listModels = async () => {
    const cred = credential()
    let live = null
    try {
      live = await request(cred, API_MEDIA_MODELS, { method: 'POST', body: { genType: '', pageNo: 1, pageSize: 200 }, timeoutMs: 20_000, fetchImpl: fetcher })
    } catch { live = null }
    const groups = Array.isArray(live) ? live : (Array.isArray(live?.groups) ? live.groups : (live?.list ?? []))
    const names = []
    const walk = (node) => {
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (!node || typeof node !== 'object') return
      const apiId = node.modelId ?? node.apiId ?? node.id
      const name = node.modelName ?? node.name ?? node.title
      if (apiId && name) names.push({ apiId, name })
      for (const value of Object.values(node)) if (value && typeof value === 'object') walk(value)
    }
    walk(groups)
    return json({
      builtin: IMAGE_MODELS.map((item) => ({ model: item.id, apiId: item.apiId, desc: item.desc })),
      siteModels: names.slice(0, 80),
      note: 'builtin 是可直接传给 generate_image 的 model 值；siteModels 是站点当前目录（可能更多）',
    })
  }

  return {
    generate_image: {
      description: '生成图片（文生图 / 图生图）。走本机已登录的堆友账号，产物下载到本地并返回文件路径与 markdown。生成超过预算会返回 publicId，改用 image_task 接着查，不要重复下单。',
      args: {
        type: 'object',
        additionalProperties: false,
        properties: {
          prompt: { type: 'string', description: '画面描述，最多 2000 字', minLength: 1 },
          model: { type: 'string', description: '模型名，留空用默认「全新imageV2 (I2I)」；可选值见 image_models' },
          ratio: { type: 'string', description: '画面比例', enum: ['16_9', '4_3', '3_2', '1_1', '2_3', '3_4', '9_16'] },
          clarity: { type: 'string', description: '清晰度档', enum: ['1K', '2K'] },
          count: { type: 'integer', description: '张数 1-4，默认 1', minimum: 1, maximum: 4 },
          size: { type: 'string', description: '直接指定尺寸，形如 1024x1024；给了就忽略 ratio/clarity' },
          save_dir: { type: 'string', description: '产物保存目录，留空用默认 generated-images 目录' },
          wait_ms: { type: 'integer', description: '最多等待多少毫秒，默认 45000，上限 120000', minimum: 1000, maximum: 120000 },
        },
        required: ['prompt'],
      },
      execute: generateImage,
    },
    image_task: {
      description: '查一个出图任务的状态；已完成就把产物下载下来并返回路径。generate_image 返回 running/submitted 时用这个接着查。',
      args: {
        type: 'object',
        additionalProperties: false,
        properties: {
          public_id: { type: 'string', description: 'generate_image 返回的任务 id', minLength: 1 },
          save_dir: { type: 'string', description: '产物保存目录，留空用默认' },
        },
        required: ['public_id'],
      },
      execute: imageTask,
    },
    image_models: {
      description: '列出可用的出图模型（内置 7 个 + 站点当前目录）。只读。',
      args: { type: 'object', additionalProperties: false, properties: {} },
      execute: listModels,
    },
    image_login: {
      description: '给本插件单独存一份堆友 Cookie，之后出图不再依赖堆友插件是否装着。粘贴 d.design 登录后浏览器里的整段 Cookie 即可；不传 cookie 只报告当前凭据来源。',
      args: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cookie: { type: 'string', description: 'd.design 的完整 Cookie 串（含 XSRF-TOKEN 最好）' },
          csrf: { type: 'string', description: '单独的 XSRF-TOKEN 值，可留空' },
        },
      },
      execute: async (args = {}) => {
        const raw = String(args.cookie ?? '').trim()
        if (raw) {
          const saved = saveCredential({ cookie: raw, csrf: args.csrf })
          return json({ status: 'saved', file: saved.file, cookieLength: saved.length, hasCsrf: saved.csrf, note: '已存本插件自己的凭据，卸载堆友插件不影响出图' })
        }
        let source = 'none'
        let account = null
        try {
          const cred = readCredential({ account: options.account })
          source = cred.source
          account = cred.account
        } catch { source = 'none' }
        return json({
          status: source === 'none' ? 'missing' : 'ready',
          source,
          account,
          ownCredentialFile: STORE_FILE,
          ownCredentialSaved: hasOwnCredential(),
          hint: source === 'none' ? '跑 image_login 并传 cookie，或在 magpie 里登录堆友账号' : undefined,
        })
      },
    },
  }
}