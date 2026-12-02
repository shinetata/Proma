/**
 * Anthropic Messages 提示缓存保留策略。
 *
 * 实测结论（2026-12-02，Memtensor 网关 + claude-opus-5-5）：
 * - Pi 默认发 `cache_control: { type: 'ephemeral' }`（5 分钟 TTL）。在该网关上同一前缀
 *   连续 3 次请求，`cache_read_input_tokens` 恒为 0，每次都重写整段 prompt（实测
 *   2.4 万与 8 万 token 两种规模均如此），单次请求从十几秒涨到 2–5 分钟，最终被停滞
 *   看门狗中断或上游断流。
 * - 改发 `cache_control: { type: 'ephemeral', ttl: '1h' }` 后，同样连续 3 次请求全部命中
 *   （`cache_read_input_tokens` = 24307 / 80795，`cache_creation_input_tokens` = 0）。
 * - 同一时间、同一网关下 Claude Code 的请求也使用 1 小时 TTL，`cache_read` 持续命中
 *   （9.6 万 → 31.8 万 token），首字 15 秒内、单轮十余秒。
 *
 * 因此第三方 Anthropic 兼容中转选择 long retention；官方 Anthropic 端点保持 Pi 的
 * 默认行为（官方 5 分钟缓存可用，且 1 小时写入更贵）。可用运行时环境变量
 * `PROMA_PROMPT_CACHE_RETENTION=short|long` 覆盖该判断（`none` 关闭缓存）。
 */

import type { CacheRetention } from '@earendil-works/pi-ai'

/** 仅这个端点提供可用的 5 分钟缓存条目，其余 Anthropic Messages 端点都按中转处理。 */
export function isOfficialAnthropicMessagesBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl?.trim()) return false
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase() === 'api.anthropic.com'
  } catch {
    return false
  }
}

function envValue(env: Record<string, string> | undefined, key: string): string | undefined {
  if (!env) return undefined
  if (env[key]) return env[key]
  const found = Object.keys(env).find((name) => name.toLowerCase() === key.toLowerCase())
  return found ? env[found] : undefined
}

/** 只在真正的 Anthropic 协议渠道上改写缓存档位；Proma Cloud、DeepSeek、Qwen 等自管协议不碰。 */
const ANTHROPIC_PROTOCOL_PROVIDERS = new Set(['anthropic', 'anthropic-compatible'])

export interface PromptCacheRetentionModel {
  api: string
  id?: string
  baseUrl?: string
  promptCache?: { short?: number; long?: number }
}

/**
 * 解析单次请求应使用的缓存保留档位。
 *
 * 返回 `undefined` 表示沿用 Pi/调用方已有的默认值。
 */
export function resolvePiPromptCacheRetention(
  model: PromptCacheRetentionModel,
  modelId: string | undefined,
  env: Record<string, string> | undefined,
  provider?: string,
): CacheRetention | undefined {
  const override = envValue(env, 'PROMA_PROMPT_CACHE_RETENTION')?.trim().toLowerCase()
  if (override === 'long') return 'long'
  if (override === 'short' || override === 'none') return override

  if (provider !== undefined && !ANTHROPIC_PROTOCOL_PROVIDERS.has(provider)) return undefined
  if (model.api !== 'anthropic-messages') return undefined
  if (!/claude/i.test(modelId ?? model.id ?? '')) return undefined
  if (isOfficialAnthropicMessagesBaseUrl(model.baseUrl)) return undefined
  // 模型目录没有 long 档位（例如只声明 5 分钟缓存）时不要硬发 1h。
  if (model.promptCache && model.promptCache.long === undefined) return undefined
  return 'long'
}
