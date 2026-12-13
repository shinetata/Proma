/**
 * GPT-6 model-family recognition shared by channel, runtime, and UI code.
 *
 * Astra can carry hyphenated SKU suffixes returned by Codex. Sol accepts the
 * GPT-6.1 dotted minor version, and Luna stays an exact ID family so nearby
 * names are never routed as an official model by mistake.
 */
const GPT_6_ASTRA_FAMILY_PATTERN = /^gpt-6-astra(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?$/
const GPT_6_SOL_FAMILY_PATTERN = /^gpt-6(?:\.1)?-sol(?:-\d+)?$/
const GPT_6_61_SOL_FAMILY_PATTERN = /^gpt-6\.1-sol(?:-\d+)?$/
const GPT_6_LUNA_FAMILY_PATTERN = /^gpt-6-luna(?:-\d+)?$/
/**
 * GPT-6.2 Sol / Astra：主版本号带点号，不会被 `gpt-6(?:\.1)?-sol` 覆盖；
 * `-1` 后缀对应 Proma 官方渠道的版本化 ID。
 */
const GPT_62_REASONING_PATTERN = /^gpt-6\.2-(?:sol|astra)(?:-1)?$/

function normalizeModelId(modelId: string | undefined): string | undefined {
  return modelId?.trim().toLowerCase().replace(/\[1m\]$/i, '')
}

export function isGpt6AstraFamily(modelId: string | undefined): boolean {
  const normalized = normalizeModelId(modelId)
  return normalized !== undefined && GPT_6_ASTRA_FAMILY_PATTERN.test(normalized)
}

export function isGpt6SolFamily(modelId: string | undefined): boolean {
  const normalized = normalizeModelId(modelId)
  return normalized !== undefined && GPT_6_SOL_FAMILY_PATTERN.test(normalized)
}

/** GPT-6.1 Sol 需要与 GPT-6 Sol 区分的场景（Fast Mode 档位、上下文窗口推断）。 */
export function isGpt61SolFamily(modelId: string | undefined): boolean {
  const normalized = normalizeModelId(modelId)
  return normalized !== undefined && GPT_6_61_SOL_FAMILY_PATTERN.test(normalized)
}

export function isGpt6LunaFamily(modelId: string | undefined): boolean {
  const normalized = normalizeModelId(modelId)
  return normalized !== undefined && GPT_6_LUNA_FAMILY_PATTERN.test(normalized)
}

/** GPT-6.2 Sol / Astra 与 Astra 共用档位集合，单独识别以避免误伤后续 SKU。 */
export function isGpt62ReasoningModel(modelId: string | undefined): boolean {
  const normalized = normalizeModelId(modelId)
  return normalized !== undefined && GPT_62_REASONING_PATTERN.test(normalized)
}

/**
 * GPT-6.3 Astra：与商业版一致只认精确 ID，`-1` 对应 Proma 官方渠道的版本化 ID；
 * 不接受其他后缀，避免把尚未验证的 SKU 当成同一档位集合。
 */
export function isGpt63AstraModel(modelId: string | undefined): boolean {
  const normalized = normalizeModelId(modelId)
  return normalized === 'gpt-6.3-astra' || normalized === 'gpt-6.3-astra-1'
}
