/**
 * 标题请求的思考参数推导
 *
 * 标题生成固定使用轻量模型时，调用方会给出一个思考档位（通常是 `low`）。
 * 不同模型族把强度编码在不同的请求字段里：
 * - Anthropic 兼容的 DeepSeek v4 系列：`thinking: {type:'enabled'}` + `output_config.effort`
 *   （由 anthropic-adapter 直接处理）
 * - OpenAI 兼容协议的 reasoning 模型：顶层 `reasoning_effort`
 *
 * 这里只负责 OpenAI 兼容协议的映射；模型没有可用的 effort 映射时返回 undefined，
 * 由适配器省略字段，保持对普通模型（如 GPT 非推理参数渠道）的兼容。
 */
import { normalizeReasoningLevel, resolveReasoningProfile, type ReasoningTransport } from '@proma/shared'
import type { TitleRequestInput } from './types.ts'

export function resolveTitleReasoningEffort(
  input: TitleRequestInput,
  transport: Extract<ReasoningTransport, 'openai-completions' | 'openai-responses'> = 'openai-completions',
): string | undefined {
  if (!input.thinkingLevel) return undefined
  const profile = resolveReasoningProfile({ modelId: input.modelId, transport })
  const encoding = profile?.encodings[transport]
  if (encoding?.kind !== 'openai-reasoning-effort') return undefined

  const level = normalizeReasoningLevel(profile, input.thinkingLevel)
  if (!level) return undefined
  const effort = encoding.effortMap[level]
  return typeof effort === 'string' ? effort : undefined
}
