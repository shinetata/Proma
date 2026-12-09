/** MiniMax M4 规格与 Memtensor 的按模型协议路由。 */
const MINIMAX_M4_ID = 'minimax-m4'
const MEMTENSOR_M4_ID = `minimax/${MINIMAX_M4_ID}`
const MEMTENSOR_ORIGIN = 'https://api-int.memtensor.cn'

function normalizeModelId(modelId: string | undefined): string | undefined {
  return modelId?.trim().toLowerCase().replace(/\[1m\]$/, '')
}

export function isMiniMaxM4Model(modelId: string | undefined): boolean {
  const id = normalizeModelId(modelId)
  return id === MINIMAX_M4_ID || id === MEMTENSOR_M4_ID
}

export const MINIMAX_M4_MAX_OUTPUT_TOKENS = 262_144

/** Memtensor 给 M4 开放了 Chat Completions，但同一渠道里的其他模型仍需走 Messages。 */
export function getMemtensorMiniMaxM4CompletionsBaseUrl(
  modelId: string | undefined,
  baseUrl: string | undefined,
): string | undefined {
  if (normalizeModelId(modelId) !== MEMTENSOR_M4_ID || !baseUrl) return undefined
  try {
    const url = new URL(baseUrl)
    if (url.origin === MEMTENSOR_ORIGIN && !url.username && !url.password && !url.search && !url.hash
      && /^\/(?:v1(?:\/messages)?\/*)?$/.test(url.pathname)) {
      return `${url.origin}/v1`
    }
  } catch {
    // 无效地址留给渠道的原有校验处理。
  }
  return undefined
}
