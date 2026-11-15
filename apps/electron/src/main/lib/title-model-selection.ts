/**
 * 会话标题模型选择（纯逻辑，无 Electron 依赖）
 *
 * 标题是每个新会话都会产生的一次极小请求，用会话主模型（Opus / GPT 旗舰等）去发
 * 既慢又贵：慢会撞上标题请求的硬超时，结果是会话一直停在「新 Agent 会话」。
 *
 * 选择顺序：
 * 1. 用户在设置里指定了渠道 + 模型 → 就用它；
 * 2. 否则自动挑一个已启用渠道里已启用的 DeepSeek 模型（优先 Flash 系列）；
 * 3. 都没有 → 返回 undefined，调用方回退到会话自身的渠道与模型（旧行为）。
 */

import type { AgentThinkingLevel, Channel } from '@proma/shared'
import type { AgentTitleGenerationSettings } from '../../types/settings'

/** 标题请求固定的思考档位：只要浅思考，避免拖慢标题。 */
export const TITLE_THINKING_LEVEL: AgentThinkingLevel = 'low'

/** 固定模型标题请求的超时；比默认 30 秒短，失败后还有会话模型这条回退链路。 */
export const TITLE_FIXED_MODEL_TIMEOUT_MS = 15_000

export interface TitleModelTarget {
  channelId: string
  modelId: string
  /** configured = 用户指定；auto = 自动挑选到的轻量模型 */
  source: 'configured' | 'auto'
}

/** 订阅类渠道不走通用 API Key 标题请求，自动挑选时直接跳过。 */
const TITLE_UNSUPPORTED_PROVIDERS = new Set<Channel['provider']>([
  'xai',
  'github-copilot',
  'openai-codex',
])

type ModelRef = Pick<Channel, 'id' | 'enabled' | 'provider' | 'models'>

/** 模型是否已启用（缺省视为启用，兼容早期渠道数据）。 */
function isModelEnabled(model: { enabled?: boolean }): boolean {
  return model.enabled !== false
}

/** 已启用渠道、已启用模型里是否存在该组合。 */
function findUsableChannel(channels: ModelRef[], channelId: string, modelId: string): boolean {
  const channel = channels.find((c) => c.id === channelId)
  if (!channel || !channel.enabled) return false
  if (TITLE_UNSUPPORTED_PROVIDERS.has(channel.provider)) return false
  const model = channel.models.find((m) => m.id === modelId)
  return Boolean(model && isModelEnabled(model))
}

/** DeepSeek 模型优先级打分：Flash 系越快越好，其它 DeepSeek 作为兜底。 */
export function scoreDeepSeekModel(modelId: string): number {
  const id = modelId.toLowerCase()
  if (id === 'deepseek-flash') return 100
  if (/deepseek-v4\.\d+-flash/.test(id)) return 95
  if (/deepseek-.*flash/.test(id)) return 90
  if (id.includes('deepseek')) return 10
  return 0
}

/** 自动挑选标题模型：只在已启用渠道 + 已启用模型里找，DeepSeek Flash 优先。 */
export function pickAutoTitleModel(channels: ModelRef[]): TitleModelTarget | undefined {
  let best: { channelId: string; modelId: string; score: number } | undefined
  for (const channel of channels) {
    if (!channel.enabled) continue
    if (TITLE_UNSUPPORTED_PROVIDERS.has(channel.provider)) continue
    for (const model of channel.models) {
      if (!isModelEnabled(model)) continue
      const score = scoreDeepSeekModel(model.id)
      if (score <= 0) continue
      if (!best || score > best.score) {
        best = { channelId: channel.id, modelId: model.id, score }
      }
    }
  }
  return best ? { channelId: best.channelId, modelId: best.modelId, source: 'auto' } : undefined
}

/**
 * 根据设置与渠道列表解析标题模型。
 *
 * @returns 指定或自动挑选到的模型；`undefined` 表示走会话自身的渠道与模型。
 */
export function resolveTitleModelTargetFrom(
  configured: AgentTitleGenerationSettings | undefined,
  channels: ModelRef[],
): TitleModelTarget | undefined {
  if (configured?.mode === 'session') return undefined

  if (configured?.mode === 'fixed' && configured.channelId && configured.modelId) {
    if (findUsableChannel(channels, configured.channelId, configured.modelId)) {
      return {
        channelId: configured.channelId,
        modelId: configured.modelId,
        source: 'configured',
      }
    }
  }

  return pickAutoTitleModel(channels)
}
