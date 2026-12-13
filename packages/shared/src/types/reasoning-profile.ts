import { getMemtensorMiniMaxM4CompletionsBaseUrl, isMiniMaxM4Model } from '../utils/minimax-model-capabilities'
import { isGpt62ReasoningModel, isGpt63AstraModel, isGpt6AstraFamily, isGpt6LunaFamily, isGpt6SolFamily } from '../utils/model-family'
import { getQwenModelLeafId } from '../utils/qwen-model-capabilities'
import type { ProviderType } from './channel'
import type { AgentThinkingLevel } from './agent'

export interface ResolveReasoningProfileInput {
  modelId: string | undefined
  transport: ReasoningTransport
  /**
   * 渠道供应商类型（可选）。
   *
   * 少数渠道在同一 transport 上的思考参数支持不同：Token Plan 端点不接受 thinking 字段，
   * 而 qwen4-max 的 Anthropic 编码依赖 `thinking: adaptive`。传入 provider 才能跳过这些渠道；
   * 不传时按 transport 通用行为处理。
   */
  provider?: ProviderType
}

/** Proma 可识别的 reasoning 请求协议族。 */
export type ReasoningTransport =
  | 'anthropic-messages'
  | 'openai-completions'
  | 'openai-responses'
  | 'google-generative-ai'
  | 'other'

/**
 * 将渠道归类到其实际的 reasoning 请求协议。
 *
 * 渠道名不能直接决定请求字段；profile 必须同时匹配模型 ID 和 transport，
 * 才能避免把 OpenAI 的 reasoning_effort 发送到 Anthropic endpoint。
 */
export function inferReasoningTransport(
  provider: ProviderType | undefined,
  modelId?: string,
  baseUrl?: string,
): ReasoningTransport {
  if (provider === 'anthropic-compatible' && getMemtensorMiniMaxM4CompletionsBaseUrl(modelId, baseUrl)) {
    return 'openai-completions'
  }
  switch (provider) {
    case 'openai':
    case 'zhipu':
    case 'doubao-api':
    case 'qwen':
    case 'custom':
      return 'openai-completions'
    case 'openai-codex':
    case 'openai-responses':
    case 'xai':
      return 'openai-responses'
    case 'google':
      return 'google-generative-ai'
    default:
      return 'anthropic-messages'
  }
}

/** 编译器据此生成 runtime 专属请求参数。 */
export type ReasoningEncodingKind =
  | 'adaptive-effort'
  | 'deepseek-output-effort'
  | 'openai-reasoning-effort'
  | 'zai-thinking-effort'
  /** Gemini 原生协议的 `generationConfig.thinkingConfig.thinkingLevel`，由 Pi Google 适配器写入。 */
  | 'google-thinking-level'

/** 每个产品等级映射为目标协议可接受的 effort 值。 */
export type ReasoningEffortMap = Partial<Record<AgentThinkingLevel, string | null>>

export interface ReasoningEncoding {
  kind: ReasoningEncodingKind
  effortMap: ReasoningEffortMap
}

export interface ReasoningProfile {
  id: 'deepseek-v4-flash' | 'deepseek-flash' | 'deepseek-v4-pro' | 'deepseek-v4.1-flash' | 'deepseek-v4.1-pro' | 'kimi-k3' | 'glm-5.2' | 'glm-5.3' | 'qwen4-max' | 'openai-reasoning-standard' | 'openai-reasoning-max' | 'openai-reasoning-astra' | 'openai-reasoning-6.2' | 'openai-reasoning-terra' | 'openai-reasoning-sol-luna' | 'gemini-4-argon' | 'gemini-4-carbon' | 'minimax-m4'
  levels: readonly AgentThinkingLevel[]
  defaultLevel: AgentThinkingLevel
  normalize(level: AgentThinkingLevel | undefined): AgentThinkingLevel
  encodings: Partial<Record<ReasoningTransport, ReasoningEncoding>>
}

/** Pi model catalog 中与会话级 reasoning 选择有关的最小元数据。 */
export interface PiCatalogReasoningMetadata {
  reasoning?: boolean
  thinkingLevelMap?: Partial<Record<AgentThinkingLevel, string | null>>
}

/**
 * 可跨主进程和渲染进程传输的 reasoning capability。
 *
 * 不携带 protocol encoding；Pi catalog 继续负责把所选 level 编码为实际请求字段。
 */
export interface ReasoningCapability {
  source: 'profile' | 'pi-catalog'
  levels: readonly AgentThinkingLevel[]
  defaultLevel: AgentThinkingLevel
}

export interface ResolveReasoningCapabilityInput {
  profile?: ReasoningProfile
  catalog?: PiCatalogReasoningMetadata
}

export interface ResolveReasoningProfileInput {
  modelId: string | undefined
  transport: ReasoningTransport
}

const DEEPSEEK_V4_LEVELS = ['off', 'low', 'high', 'xhigh', 'max'] as const satisfies readonly AgentThinkingLevel[]
const K3_LEVELS = ['off', 'low', 'high', 'max'] as const satisfies readonly AgentThinkingLevel[]
const GLM_52_LEVELS = ['off', 'high', 'max'] as const satisfies readonly AgentThinkingLevel[]
const GLM_53_LEVELS = ['low', 'high', 'max'] as const satisfies readonly AgentThinkingLevel[]
/**
 * GLM-5.3 强制开启思考，深度由 reasoning_effort / output_config.effort 控制。
 * Coding Plan 会把历史开关输入映射为 low，故不向运行时暴露 off。
 */
const GLM_53_EFFORT_MAP: ReasoningEffortMap = {
  low: 'low',
  high: 'high',
  max: 'max',
}
const OPENAI_STANDARD_LEVELS = ['off', 'low', 'medium', 'high', 'xhigh'] as const satisfies readonly AgentThinkingLevel[]
const OPENAI_MAX_LEVELS = [...OPENAI_STANDARD_LEVELS, 'max'] as const satisfies readonly AgentThinkingLevel[]

/** qwen4-max 官方档位：low / high / xhigh（medium 归 high，max 归 xhigh）。 */
const QWEN4_MAX_LEVELS = ['off', 'low', 'high', 'xhigh'] as const satisfies readonly AgentThinkingLevel[]

function normalizeQwen4MaxLevel(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  switch (level) {
    case 'off':
      return 'off'
    case 'minimal':
    case 'low':
      return 'low'
    case 'medium':
    case 'high':
      return 'high'
    case 'xhigh':
    case 'max':
      return 'xhigh'
    default:
      return 'high'
  }
}

// qwen4-max 默认开启思考，OpenAI 兼容协议用 `reasoning_effort`，关闭必须显式发 `none`，
// 否则网关会按默认 high 继续思考。
const QWEN4_MAX_OPENAI_EFFORT_MAP: ReasoningEffortMap = {
  off: 'none',
  minimal: 'low',
  medium: 'high',
  max: 'xhigh',
}

// Anthropic 协议走 adaptive thinking + `output_config.effort`：官方只接受 low / high / xhigh。
// 关闭思考由 Pi 的 `thinking: { type: 'disabled' }` 承担（实测网关 200），因此这里不映射 off。
const QWEN4_MAX_ANTHROPIC_EFFORT_MAP: ReasoningEffortMap = {
  minimal: 'low',
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
}

// DeepSeek Anthropic compatibility only honors output_config.effort. The official
// V4 Flash and Pro mappings differ at low and xhigh; off is handled by emitting
// `thinking: { type: 'disabled' }` rather than an effort value.
const DEEPSEEK_V4_FLASH_EFFORT_MAP: ReasoningEffortMap = {
  minimal: null,
  low: 'low',
  medium: null,
  high: 'high',
  xhigh: 'high',
  max: 'max',
}
const DEEPSEEK_V4_PRO_EFFORT_MAP: ReasoningEffortMap = {
  minimal: null,
  low: 'high',
  medium: null,
  high: 'high',
  xhigh: 'max',
  max: 'max',
}

// DeepSeek v4.1 起模型 ID 带点号小版本（如 deepseek-v4.1-flash-1017）。OpenAI 兼容端点
// 已实测接受顶层 reasoning_effort（none/minimal/low/medium/high/max 均被解析，bogus 报
// 400），裸 'xhigh' 行为不稳定故映射到 high；off 必须显式映射为 'none'，否则 Pi 会省略
// 该字段，而网关/官方端点默认开启思考，导致思考关不掉。
const DEEPSEEK_V41_FLASH_OPENAI_EFFORT_MAP: ReasoningEffortMap = {
  off: 'none',
  minimal: null,
  low: 'low',
  medium: null,
  high: 'high',
  xhigh: 'high',
  max: 'max',
}
const DEEPSEEK_V41_PRO_OPENAI_EFFORT_MAP: ReasoningEffortMap = {
  off: 'none',
  minimal: null,
  low: 'high',
  medium: null,
  high: 'high',
  xhigh: 'max',
  max: 'max',
}

const K3_EFFORT_MAP: ReasoningEffortMap = {
  minimal: 'low',
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'max',
  max: 'max',
}

const GLM_52_OPENAI_EFFORT_MAP: ReasoningEffortMap = {
  minimal: null,
  low: 'high',
  medium: 'high',
  high: 'high',
  xhigh: 'max',
  max: 'max',
}

const GLM_52_ANTHROPIC_EFFORT_MAP: ReasoningEffortMap = {
  minimal: 'high',
  low: 'high',
  medium: 'high',
  high: 'high',
  xhigh: 'max',
  max: 'max',
}

// Pi uses this sparse map as an override for its native level mapping. In particular,
// off must become none because OpenAI reasoning models otherwise default to medium.
const OPENAI_STANDARD_EFFORT_MAP: ReasoningEffortMap = {
  off: 'none',
  minimal: 'low',
  xhigh: 'xhigh',
}
const OPENAI_MAX_EFFORT_MAP: ReasoningEffortMap = {
  ...OPENAI_STANDARD_EFFORT_MAP,
  max: 'max',
}

function normalizeDeepSeekV4Level(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  switch (level) {
    case 'off':
      return 'off'
    case 'minimal':
    case 'low':
      return 'low'
    case 'medium':
    case 'high':
      return 'high'
    case 'xhigh':
      return 'xhigh'
    case 'max':
      return 'max'
    default:
      return 'high'
  }
}

function normalizeK3Level(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  switch (level) {
    case 'off':
      return 'off'
    case 'minimal':
    case 'low':
      return 'low'
    case 'medium':
    case 'high':
      return 'high'
    case 'xhigh':
    case 'max':
      return 'max'
    default:
      return 'high'
  }
}

function normalizeGlm52Level(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  if (level === 'off') return 'off'
  return level === 'xhigh' || level === 'max' ? 'max' : 'high'
}

function normalizeGlm53Level(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  switch (level) {
    case 'minimal':
    case 'low':
    case 'off':
      return 'low'
    case 'medium':
    case 'high':
      return 'high'
    case 'xhigh':
    case 'max':
      return 'max'
    default:
      return 'max'
  }
}

function normalizeOpenAIStandardLevel(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  if (level === 'off') return 'off'
  if (level === 'minimal') return 'low'
  if (level === 'max') return 'xhigh'
  return level ?? 'high'
}

function normalizeOpenAIMaxLevel(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  if (level === 'minimal') return 'low'
  return level ?? 'high'
}

const DEEPSEEK_V4_FLASH_PROFILE: ReasoningProfile = {
  id: 'deepseek-v4-flash',
  levels: DEEPSEEK_V4_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeDeepSeekV4Level,
  encodings: {
    'anthropic-messages': { kind: 'deepseek-output-effort', effortMap: DEEPSEEK_V4_FLASH_EFFORT_MAP },
  },
}

const DEEPSEEK_FLASH_PROFILE: ReasoningProfile = {
  id: 'deepseek-flash',
  levels: DEEPSEEK_V4_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeDeepSeekV4Level,
  encodings: {
    'anthropic-messages': { kind: 'deepseek-output-effort', effortMap: DEEPSEEK_V4_FLASH_EFFORT_MAP },
  },
}

const DEEPSEEK_V4_PRO_PROFILE: ReasoningProfile = {
  id: 'deepseek-v4-pro',
  levels: DEEPSEEK_V4_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeDeepSeekV4Level,
  encodings: {
    'anthropic-messages': { kind: 'deepseek-output-effort', effortMap: DEEPSEEK_V4_PRO_EFFORT_MAP },
  },
}

// v4.1 点号小版本 ID 单独建 profile（旧 ID 链路完全不动）：在 V4 家族 Anthropic 编码
// 之外补 OpenAI 兼容编码。给旧 ID（deepseek-flash / deepseek-v4-flash / deepseek-v4-pro）
// 加 openai-completions 编码会影响官方 OpenAI 端点存量用户，故不采用。
const DEEPSEEK_V41_FLASH_PROFILE: ReasoningProfile = {
  id: 'deepseek-v4.1-flash',
  levels: DEEPSEEK_V4_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeDeepSeekV4Level,
  encodings: {
    'anthropic-messages': { kind: 'deepseek-output-effort', effortMap: DEEPSEEK_V4_FLASH_EFFORT_MAP },
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: DEEPSEEK_V41_FLASH_OPENAI_EFFORT_MAP },
  },
}

const DEEPSEEK_V41_PRO_PROFILE: ReasoningProfile = {
  id: 'deepseek-v4.1-pro',
  levels: DEEPSEEK_V4_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeDeepSeekV4Level,
  encodings: {
    'anthropic-messages': { kind: 'deepseek-output-effort', effortMap: DEEPSEEK_V4_PRO_EFFORT_MAP },
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: DEEPSEEK_V41_PRO_OPENAI_EFFORT_MAP },
  },
}

const K3_PROFILE: ReasoningProfile = {
  id: 'kimi-k3',
  levels: K3_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeK3Level,
  encodings: {
    'anthropic-messages': { kind: 'adaptive-effort', effortMap: K3_EFFORT_MAP },
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: K3_EFFORT_MAP },
  },
}

const GLM_53_PROFILE: ReasoningProfile = {
  id: 'glm-5.3',
  levels: GLM_53_LEVELS,
  defaultLevel: 'max',
  normalize: normalizeGlm53Level,
  encodings: {
    'anthropic-messages': { kind: 'adaptive-effort', effortMap: GLM_53_EFFORT_MAP },
    'openai-completions': { kind: 'zai-thinking-effort', effortMap: GLM_53_EFFORT_MAP },
  },
}

const GLM_52_PROFILE: ReasoningProfile = {
  id: 'glm-5.2',
  levels: GLM_52_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeGlm52Level,
  encodings: {
    'anthropic-messages': { kind: 'adaptive-effort', effortMap: GLM_52_ANTHROPIC_EFFORT_MAP },
    'openai-completions': { kind: 'zai-thinking-effort', effortMap: GLM_52_OPENAI_EFFORT_MAP },
  },
}

const QWEN4_MAX_PROFILE: ReasoningProfile = {
  id: 'qwen4-max',
  levels: QWEN4_MAX_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeQwen4MaxLevel,
  encodings: {
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: QWEN4_MAX_OPENAI_EFFORT_MAP },
    'anthropic-messages': { kind: 'adaptive-effort', effortMap: QWEN4_MAX_ANTHROPIC_EFFORT_MAP },
  },
}

/** 已知不接受 thinking 字段的 Anthropic 协议端点：这些渠道上不启用 qwen4-max 的思考编码。 */
const ANTHROPIC_THINKING_UNSUPPORTED_PROVIDERS: readonly ProviderType[] = ['qwen-token-plan']

const MINIMAX_M4_PROFILE: ReasoningProfile = {
  id: 'minimax-m4',
  levels: ['low', 'medium', 'high', 'xhigh', 'max'],
  defaultLevel: 'high',
  normalize: (level) => level === 'off' || level === 'minimal' ? 'low' : level ?? 'high',
  encodings: {
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: {
      off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
    } },
  },
}

const OPENAI_STANDARD_PROFILE: ReasoningProfile = {
  id: 'openai-reasoning-standard',
  levels: OPENAI_STANDARD_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeOpenAIStandardLevel,
  encodings: {
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: OPENAI_STANDARD_EFFORT_MAP },
    'openai-responses': { kind: 'openai-reasoning-effort', effortMap: OPENAI_STANDARD_EFFORT_MAP },
  },
}

const OPENAI_MAX_PROFILE: ReasoningProfile = {
  id: 'openai-reasoning-max',
  levels: OPENAI_MAX_LEVELS,
  defaultLevel: 'high',
  normalize: normalizeOpenAIMaxLevel,
  encodings: {
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: OPENAI_MAX_EFFORT_MAP },
    'openai-responses': { kind: 'openai-reasoning-effort', effortMap: OPENAI_MAX_EFFORT_MAP },
  },
}

const OPENAI_ASTRA_PROFILE: ReasoningProfile = {
  id: 'openai-reasoning-astra',
  levels: ['low', 'medium', 'high', 'xhigh', 'max'],
  defaultLevel: 'low',
  normalize: (level) => level === 'off' || level === 'minimal' ? 'low' : level ?? 'low',
  encodings: {
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: { off: 'low', minimal: 'low', xhigh: 'xhigh', max: 'max' } },
    'openai-responses': { kind: 'openai-reasoning-effort', effortMap: { off: 'low', minimal: 'low', xhigh: 'xhigh', max: 'max' } },
  },
}

/** GPT-6.2 Sol / Astra 与 Astra 使用同一套档位，仅区分 profile 身份。 */
const OPENAI_62_PROFILE: ReasoningProfile = {
  ...OPENAI_ASTRA_PROFILE,
  id: 'openai-reasoning-6.2',
}

/** GPT-6.1 Terra 与 Astra 使用同一套档位，仅区分 profile 身份。 */
const OPENAI_TERRA_PROFILE: ReasoningProfile = {
  ...OPENAI_ASTRA_PROFILE,
  id: 'openai-reasoning-terra',
}

/** GPT-6 Sol/Luna allow disabling reasoning and default to medium effort. */
const OPENAI_SOL_LUNA_PROFILE: ReasoningProfile = {
  id: 'openai-reasoning-sol-luna',
  levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  defaultLevel: 'medium',
  normalize: (level) => level === 'minimal' ? 'low' : level ?? 'medium',
  encodings: {
    'openai-completions': { kind: 'openai-reasoning-effort', effortMap: { off: 'none', minimal: 'low', xhigh: 'xhigh', max: 'max' } },
    'openai-responses': { kind: 'openai-reasoning-effort', effortMap: { off: 'none', minimal: 'low', xhigh: 'xhigh', max: 'max' } },
  },
}

/**
 * Gemini 4 Argon / Carbon 只接受 low / medium / high 三档 `thinkingLevel`，默认 medium。
 *
 * 仅声明 Gemini 原生协议编码：经 Anthropic 兼容网关转发时思考参数不生效，
 * `output_config.effort` 甚至会关闭推理，因此其他协议不匹配本 profile。
 */
const GEMINI_4_LEVELS = ['low', 'medium', 'high'] as const satisfies readonly AgentThinkingLevel[]

function normalizeGemini4Level(level: AgentThinkingLevel | undefined): AgentThinkingLevel {
  if (level === 'off' || level === 'minimal' || level === 'low') return 'low'
  if (level === 'high' || level === 'xhigh' || level === 'max') return 'high'
  return 'medium'
}

const GEMINI_4_ARGON_PROFILE: ReasoningProfile = {
  id: 'gemini-4-argon',
  levels: GEMINI_4_LEVELS,
  defaultLevel: 'medium',
  normalize: normalizeGemini4Level,
  encodings: {
    'google-generative-ai': {
      kind: 'google-thinking-level',
      effortMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null },
    },
  },
}

/** Gemini 4 Carbon 与 Argon 使用同一套档位，仅区分 profile 身份。 */
const GEMINI_4_CARBON_PROFILE: ReasoningProfile = {
  ...GEMINI_4_ARGON_PROFILE,
  id: 'gemini-4-carbon',
}

/**
 * 判断模型是否为 Gemini 4 Argon / Carbon。
 *
 * 按叶子模型 ID 匹配：去掉 `[1m]` 后缀并取 `/` 后最后一段，兼容 `google/gemini-4-argon`
 * 这类聚合网关前缀；不做前缀模糊匹配，避免误伤后续发布的其他 Gemini 4 SKU。
 */
export function getGemini4ModelLeafId(modelId: string | undefined): 'gemini-4-argon' | 'gemini-4-carbon' | undefined {
  const leafModelId = modelId?.trim().toLowerCase().replace(/\[1m\]$/, '').split('/').pop()
  return leafModelId === 'gemini-4-argon' || leafModelId === 'gemini-4-carbon' ? leafModelId : undefined
}

/**
 * 判断模型在该协议下是否不提供任何思考控制。
 *
 * Gemini 4 经 Anthropic 兼容协议转发时，`thinking` 不生效、`output_config.effort` 会关闭推理，
 * Proma 因此不发送任何思考字段，模型按上游默认方式推理。主进程据此把 Pi 模型注册为
 * reasoning=false，渲染层据此隐藏思考档位与旧版思考开关。
 */
export function isReasoningControlUnsupported(input: ResolveReasoningProfileInput): boolean {
  return input.transport === 'anthropic-messages' && getGemini4ModelLeafId(input.modelId) !== undefined
}

export const REASONING_PROFILES: readonly ReasoningProfile[] = [
  DEEPSEEK_V4_FLASH_PROFILE,
  DEEPSEEK_FLASH_PROFILE,
  DEEPSEEK_V4_PRO_PROFILE,
  K3_PROFILE,
  GLM_52_PROFILE,
  GLM_53_PROFILE,
  OPENAI_STANDARD_PROFILE,
  OPENAI_MAX_PROFILE,
  OPENAI_ASTRA_PROFILE,
  OPENAI_62_PROFILE,
  OPENAI_TERRA_PROFILE,
  OPENAI_SOL_LUNA_PROFILE,
  GEMINI_4_ARGON_PROFILE,
  GEMINI_4_CARBON_PROFILE,
  QWEN4_MAX_PROFILE,
  MINIMAX_M4_PROFILE,
]

/** 仅按模型 ID 匹配，再以实际 transport 确认该模型是否有已验证的协议 encoding。 */
export function resolveReasoningProfile(input: ResolveReasoningProfileInput): ReasoningProfile | undefined {
  const modelId = input.modelId?.trim().toLowerCase().replace(/\[1m\]$/, '')
  if (!modelId) return undefined
  if (isMiniMaxM4Model(modelId)) {
    return MINIMAX_M4_PROFILE.encodings[input.transport] ? MINIMAX_M4_PROFILE : undefined
  }

  // Gemini 4 按叶子 ID 最先分流；只有 Gemini 原生协议有编码，其他协议返回 undefined。
  const gemini4LeafId = getGemini4ModelLeafId(modelId)
  if (gemini4LeafId) {
    const profile = gemini4LeafId === 'gemini-4-carbon' ? GEMINI_4_CARBON_PROFILE : GEMINI_4_ARGON_PROFILE
    return profile.encodings[input.transport] ? profile : undefined
  }

  // qwen4-max 按叶子 ID 精确分流（能力表内的其它 Qwen 型号暂不建 profile）：
  // Anthropic 协议只在支持 thinking 的渠道启用，Token Plan 端点会拒绝 thinking 字段。
  if (getQwenModelLeafId(modelId) === 'qwen4-max') {
    const unsupported = input.transport === 'anthropic-messages'
      && input.provider !== undefined
      && ANTHROPIC_THINKING_UNSUPPORTED_PROVIDERS.includes(input.provider)
    return !unsupported && QWEN4_MAX_PROFILE.encodings[input.transport] ? QWEN4_MAX_PROFILE : undefined
  }

  const isOpenAITransport = input.transport === 'openai-completions' || input.transport === 'openai-responses'
  const isOpenAIReasoningModel = !modelId.endsWith('-chat-latest')
    && (modelId.startsWith('gpt-5') || /^(o1|o3|o4)(?:-|$)/.test(modelId))
  // GPT-6.2 Sol / Astra 的 ID 既不在 gpt-5.x 兜底里，也不匹配 Astra/Sol/Luna 家族正则。
  if (isGpt62ReasoningModel(modelId)) {
    return OPENAI_62_PROFILE.encodings[input.transport] ? OPENAI_62_PROFILE : undefined
  }
  // GPT-6.1 Terra 是 Responses 协议模型；自定义渠道走 openai-completions 时仍需独立 profile。
  if (modelId === 'gpt-6.1-terra' || modelId === 'gpt-6.1-terra-1') {
    return OPENAI_TERRA_PROFILE.encodings[input.transport] ? OPENAI_TERRA_PROFILE : undefined
  }
  // GPT-6.3 Astra 与商业版一致复用 Astra 档位：low～max 五档、默认 low，off/minimal 归 low。
  if (isGpt6AstraFamily(modelId) || isGpt63AstraModel(modelId)) {
    return OPENAI_ASTRA_PROFILE.encodings[input.transport] ? OPENAI_ASTRA_PROFILE : undefined
  }
  if (isGpt6SolFamily(modelId) || isGpt6LunaFamily(modelId)) {
    return OPENAI_SOL_LUNA_PROFILE.encodings[input.transport] ? OPENAI_SOL_LUNA_PROFILE : undefined
  }
  // v4.1 点号小版本 ID 在最前分流，双协议编码；后续旧 ID 分支保持原样。
  const profile = /^deepseek-v4\.\d+-flash(?:-|$)/.test(modelId)
    ? DEEPSEEK_V41_FLASH_PROFILE
    : /^deepseek-v4\.\d+-pro(?:-|$)/.test(modelId)
      ? DEEPSEEK_V41_PRO_PROFILE
      : /^deepseek-flash(?:-|$)/.test(modelId)
    ? DEEPSEEK_FLASH_PROFILE
    : /^deepseek-v4-flash(?:-|$)/.test(modelId)
      ? DEEPSEEK_V4_FLASH_PROFILE
      : /^deepseek-v4-pro(?:-|$)/.test(modelId)
        ? DEEPSEEK_V4_PRO_PROFILE
      : /^(?:k3(?:-256k)?|kimi-k3)$/.test(modelId)
        ? K3_PROFILE
        : modelId === 'glm-5.3' || modelId === 'glm-5.3-flash' || modelId === 'glm-5.3-flashx'
          ? GLM_53_PROFILE
          : modelId === 'glm-5.2'
            ? GLM_52_PROFILE
            : isOpenAITransport && isOpenAIReasoningModel
              ? /^gpt-5\.6(?:-|$)/.test(modelId) ? OPENAI_MAX_PROFILE : OPENAI_STANDARD_PROFILE
              : undefined

  return profile?.encodings[input.transport] ? profile : undefined
}

const PI_EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly AgentThinkingLevel[]

function getPiCatalogThinkingLevels(catalog: PiCatalogReasoningMetadata): AgentThinkingLevel[] {
  if (!catalog.reasoning) return []

  return PI_EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = catalog.thinkingLevelMap?.[level]
    if (mapped === null) return false
    // Pi only exposes these extended levels when the catalog maps them explicitly.
    return level !== 'xhigh' && level !== 'max' || mapped !== undefined
  })
}

/**
 * 解析最终会话 capability。显式 profile 优先于 Pi catalog，保留经过验证的模型专属编码。
 */
export function resolveReasoningCapability(input: ResolveReasoningCapabilityInput): ReasoningCapability | undefined {
  if (input.profile) {
    return {
      source: 'profile',
      levels: input.profile.levels,
      defaultLevel: input.profile.defaultLevel,
    }
  }

  if (!input.catalog) return undefined
  const levels = getPiCatalogThinkingLevels(input.catalog)
  if (levels.length === 0 || levels.every((level) => level === 'off')) return undefined
  const defaultLevel = normalizeReasoningCapabilityLevel(
    { source: 'pi-catalog', levels, defaultLevel: 'high' },
    'high',
  ) ?? levels[0]!
  return {
    source: 'pi-catalog',
    levels,
    defaultLevel,
  }
}

/**
 * 与 Pi `clampThinkingLevel` 保持一致：请求档位不可用时优先向更高档位靠拢，再向低档位回退。
 */
export function normalizeReasoningCapabilityLevel(
  capability: ReasoningCapability | undefined,
  level: AgentThinkingLevel | undefined,
): AgentThinkingLevel | undefined {
  if (!capability) return level
  const requested = level ?? capability.defaultLevel
  if (capability.levels.includes(requested)) return requested

  // Some models (for example Fable 5.1) always reason and do not expose an off
  // mode. Preserve the product's "disabled" legacy setting as a safe, explicit
  // high-effort request instead of silently downgrading it to minimal.
  if (requested === 'off') {
    return capability.levels.includes('high') ? 'high' : capability.defaultLevel
  }

  const requestedIndex = PI_EXTENDED_THINKING_LEVELS.indexOf(requested)
  if (requestedIndex === -1) return capability.levels[0]
  for (let index = requestedIndex; index < PI_EXTENDED_THINKING_LEVELS.length; index += 1) {
    const candidate = PI_EXTENDED_THINKING_LEVELS[index]
    if (candidate && capability.levels.includes(candidate)) return candidate
  }
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const candidate = PI_EXTENDED_THINKING_LEVELS[index]
    if (candidate && capability.levels.includes(candidate)) return candidate
  }
  return capability.levels[0]
}

export function normalizeReasoningLevel(
  profile: ReasoningProfile | undefined,
  level: AgentThinkingLevel | undefined,
): AgentThinkingLevel | undefined {
  return profile ? profile.normalize(level) : level
}
