import type { ProviderType } from '../types/channel'

/** Qwen 最新一代模型的产品级尺寸，跨 Agent、Chat 与上下文展示共用。 */
export interface QwenModelCapability {
  /** 官方上下文窗口（输入与输出共享）。 */
  contextWindow: number
  /** 官方输出上限；思考模式下思考内容与最终回答共享该预算。 */
  maxTokens: number
}

/**
 * Qwen 最新一代模型的官方尺寸表（对齐商业版 0.22.97）。
 *
 * Pi catalog 尚未收录 qwen4 系列；若不在此登记，runtime 会按
 * `DEFAULT_CONTEXT_WINDOW`（200K）与 `DEFAULT_MAX_TOKENS`（64K）兜底，
 * 导致进度环分母偏小、长上下文提前压缩。
 */
const QWEN_MODEL_CAPABILITIES: Readonly<Record<string, QwenModelCapability>> = {
  // 1M 上下文；思考+回答合计 262144（非思考模式输出上限 131072）。
  'qwen4-max': { contextWindow: 1_000_000, maxTokens: 262_144 },
  // 限时预览：2026-11-25 24:00（UTC+8）下线；实时目录会在下线后自然移除。
  'qwen4-max-preview': { contextWindow: 1_000_000, maxTokens: 393_216 },
  'qwen3.8-max': { contextWindow: 1_000_000, maxTokens: 131_072 },
  'qwen3.8-flash': { contextWindow: 1_000_000, maxTokens: 131_072 },
}

const QWEN_MODEL_NAMES: Readonly<Record<string, string>> = {
  'qwen4-max': 'Qwen4 Max',
  'qwen4-max-preview': 'Qwen4 Max Preview',
  'qwen3.8-max': 'Qwen3.8 Max',
  'qwen3.8-flash': 'Qwen3.8 Flash',
}

/** 输出该能力表的模型 ID 顺序，用于渠道预设模型列表。 */
const QWEN_MODEL_IDS = ['qwen4-max', 'qwen3.8-max', 'qwen3.8-flash'] as const
const QWEN_TOKEN_PLAN_MODEL_IDS = ['qwen4-max', 'qwen4-max-preview', 'qwen3.8-max', 'qwen3.8-flash'] as const

/** 归一化模型 ID：去空白、转小写、去掉 `[1m]` 长上下文后缀。 */
export function normalizeQwenModelId(modelId: string | undefined): string {
  return modelId?.trim().toLowerCase().replace(/\[1m\]$/i, '') ?? ''
}

/**
 * 取模型 ID 的叶子段。
 *
 * 聚合网关会带 `vendor/` 前缀（如 `qwen/qwen4-max`），按最后一段匹配才能命中能力表；
 * 不做前缀模糊匹配，避免误伤后续发布的其它 Qwen4 SKU。
 */
export function getQwenModelLeafId(modelId: string | undefined): string {
  return normalizeQwenModelId(modelId).split('/').pop() ?? ''
}

export function isQwenLatestModel(modelId: string | undefined): boolean {
  return Object.hasOwn(QWEN_MODEL_CAPABILITIES, getQwenModelLeafId(modelId))
}

export function getQwenModelCapability(modelId: string | undefined): QwenModelCapability | undefined {
  const capability = QWEN_MODEL_CAPABILITIES[getQwenModelLeafId(modelId)]
  return capability ? { ...capability } : undefined
}

export function getQwenModelDisplayName(modelId: string | undefined): string | undefined {
  return QWEN_MODEL_NAMES[getQwenModelLeafId(modelId)]
}

export interface QwenModelPreset {
  id: string
  name: string
  enabled: boolean
}

/**
 * 渠道预设模型列表。
 *
 * 仅覆盖能力表内的最新一代模型；Token Plan 额外提供限时预览版本。
 */
export function getQwenModelPresets(provider: ProviderType): QwenModelPreset[] {
  const ids = provider === 'qwen-token-plan' ? QWEN_TOKEN_PLAN_MODEL_IDS : QWEN_MODEL_IDS
  return ids.map((id) => ({
    id,
    name: QWEN_MODEL_NAMES[id] ?? id,
    enabled: true,
  }))
}

/** Qwen 思考档位定义在 `types/reasoning-profile.ts` 的 QWEN4_MAX_PROFILE 中，不在此重复。 */
