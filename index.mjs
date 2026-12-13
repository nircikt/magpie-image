// magpie-image —— 让所有 agent 在对话框里直接出图。
//
// 为什么是 magpie 插件而不是 DSH bundle：bundle 只在 DSH 里生效，
// magpie 插件的 tool 会被宿主发给每一个走网关的 agent，
// 所以 DSH、magpie 自带客户端、任何 MCP 客户端都能调 generate_image。
//
// 凭据复用本机 magpie 已登录的堆友（ddesign）账号，本插件不做登录、不管堆豆。

import { createImageTools } from './lib/tools.mjs'

export const MagpieImage = async (input, options = {}) => {
  const fetcher = typeof options?.fetch === 'function' ? options.fetch : null
  return {
    tool: createImageTools({ fetcher, options }),
    _internal: { plugin: 'magpie-image', version: '0.1.0' },
  }
}