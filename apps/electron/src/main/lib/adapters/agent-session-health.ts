/**
 * 会话请求健康守护。
 *
 * 目的：模型请求出现明显不划算的流量时立刻停止，而不是继续按全价消耗。
 * 三类异常，判定全部来自客户端已知数据（usage、耗时），不依赖网关配合：
 *
 * 1. 连续全量缓存未命中 —— 网关侧缓存持续失效，每次请求都重写整个 prompt。
 *    单次成本约为命中时的 12 倍（cacheWrite $5/M vs cacheRead $0.2/M），
 *    连续发生时属于纯浪费，继续跑只会放大账单。
 * 2. 连续失败 —— 失败重试会重发同一份超大 payload，网关侧通常还会自行重放多次。
 * 3. 会话累计成本超过上限 —— 兜底：无论因为什么原因，超过预算就停。
 *
 * 判定刻意保持"宁可少停、不要误停"：阈值默认偏保守，且只有请求规模达到
 * `cacheMissMinPromptTokens` 才纳入缓存检测，避免把小请求的首次写入误判成失效。
 */

/** 单次请求的模型侧用量，字段与 Pi 的 AssistantMessage.usage 对齐。 */
export interface SessionHealthUsage {
  /** 非缓存输入 token */
  input: number
  /** 命中缓存的 token */
  cacheRead: number
  /** 写入缓存的 token */
  cacheWrite: number
  /** 本次请求计费（美元） */
  costUsd: number
}

export type SessionHealthStopReason = 'cache_miss_streak' | 'failure_streak' | 'session_budget'

/** 触发停止时返回的说明，供编排层与 UI 直接呈现。 */
export interface SessionHealthStop {
  reason: SessionHealthStopReason
  /** 面向用户的一句话说明：发生了什么、为什么停。 */
  message: string
}

export interface SessionHealthSnapshot {
  /** 本轮已记录的模型请求数 */
  requests: number
  /** 本轮失败次数 */
  failures: number
  /** 当前连续全量未命中次数 */
  consecutiveCacheMisses: number
  /** 当前连续失败次数 */
  consecutiveFailures: number
  /** 本轮累计成本（美元） */
  runCostUsd: number
}

export interface SessionHealthOptions {
  /** 连续多少次全量未命中后停止。设为 0 或 undefined 关闭该检测。 */
  maxConsecutiveCacheMisses?: number
  /** 连续失败多少次后不再自动重试。设为 0 或 undefined 关闭该检测。 */
  maxConsecutiveFailures?: number
  /** 本轮累计成本上限（美元）。设为 0 或 undefined 关闭该检测。 */
  maxRunCostUsd?: number
  /** 参与缓存检测的最小 prompt token；低于此值的请求不计数。 */
  cacheMissMinPromptTokens?: number
  /**
   * 判定"全量未命中"的 cacheRead 占比上限。
   * cacheRead / prompt 低于该比例视为大面积失效（0.5 表示命中不足一半）。
   */
  cacheMissReadRatio?: number
}

/** 连续全量未命中的默认停止阈值。 */
export const DEFAULT_MAX_CONSECUTIVE_CACHE_MISSES = 3
/** 连续失败的默认停止阈值：第二次失败即不再自动重试。 */
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 2
/** 参与缓存检测的最小 prompt 规模：小请求的首次写入是正常行为。 */
export const DEFAULT_CACHE_MISS_MIN_PROMPT_TOKENS = 50_000
/** 命中不足一半视为大面积失效。 */
export const DEFAULT_CACHE_MISS_READ_RATIO = 0.5

function positiveOrUndefined(value: number | undefined): number | undefined {
  return value != null && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 解析阈值：
 * - `0` 明确表示关闭该检测，返回 undefined；
 * - 正数直接采用；
 * - 未设置（undefined / 非数）回落默认值。
 */
function resolveLimit(value: number | undefined, fallback: number): number | undefined {
  if (value === 0) return undefined
  const positive = positiveOrUndefined(value)
  return positive ?? fallback
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`
}

/**
 * 判断一次请求是否属于"大面积缓存失效"。
 *
 * 只看比例不看绝对值：命中的 token 占整个 prompt 不到一半，说明前缀断点没有生效，
 * 绝大多数内容被重新计费。
 */
export function isCacheMissRequest(
  usage: SessionHealthUsage,
  options: { minPromptTokens: number; readRatio: number },
): boolean {
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite
  if (promptTokens < options.minPromptTokens) return false
  // 完全没有写入也不是"重写"：可能是纯命中（cacheRead 全中）。
  if (usage.cacheWrite <= 0) return false
  return usage.cacheRead / promptTokens < options.readRatio
}

export interface SessionHealthGuard {
  /** 记录一次成功的模型请求；返回需要停止的原因（无需停止时返回 undefined）。 */
  recordRequest(usage: SessionHealthUsage): SessionHealthStop | undefined
  /** 记录一次失败请求；返回需要停止的原因。 */
  recordFailure(): SessionHealthStop | undefined
  /** 失败后是否仍可自动重试。 */
  shouldRetryAfterFailure(): boolean
  /** 当前健康快照，用于成本显示与诊断。 */
  snapshot(): SessionHealthSnapshot
  /** 本轮累计成本（美元）。 */
  totalRunCostUsd(): number
}

export function createSessionHealthGuard(options: SessionHealthOptions = {}): SessionHealthGuard {
  const maxCacheMisses = resolveLimit(options.maxConsecutiveCacheMisses, DEFAULT_MAX_CONSECUTIVE_CACHE_MISSES)
  const maxFailures = resolveLimit(options.maxConsecutiveFailures, DEFAULT_MAX_CONSECUTIVE_FAILURES)
  const maxRunCost = positiveOrUndefined(options.maxRunCostUsd)
  const minPromptTokens = positiveOrUndefined(options.cacheMissMinPromptTokens)
    ?? DEFAULT_CACHE_MISS_MIN_PROMPT_TOKENS
  const readRatio = options.cacheMissReadRatio != null && options.cacheMissReadRatio > 0
    ? options.cacheMissReadRatio
    : DEFAULT_CACHE_MISS_READ_RATIO

  let requests = 0
  let failures = 0
  let consecutiveCacheMisses = 0
  let consecutiveFailures = 0
  let runCostUsd = 0

  return {
    recordRequest(usage) {
      requests += 1
      consecutiveFailures = 0
      runCostUsd += Number.isFinite(usage.costUsd) ? usage.costUsd : 0

      if (isCacheMissRequest(usage, { minPromptTokens, readRatio })) {
        consecutiveCacheMisses += 1
      } else {
        consecutiveCacheMisses = 0
      }

      // 预算优先：已经明确超支时，先给出预算结论。
      if (maxRunCost != null && runCostUsd >= maxRunCost) {
        return {
          reason: 'session_budget',
          message: `本轮已花费 ${formatUsd(runCostUsd)}，达到设定的 ${formatUsd(maxRunCost)} 上限，已停止。`,
        }
      }

      if (maxCacheMisses != null && consecutiveCacheMisses >= maxCacheMisses) {
        return {
          reason: 'cache_miss_streak',
          message:
            `连续 ${consecutiveCacheMisses} 次请求未能命中模型服务缓存，每次都重新计费整个上下文，`
            + `本轮已花费 ${formatUsd(runCostUsd)}。这通常意味着服务端缓存不可用，继续执行会持续按全价消耗。`,
        }
      }

      return undefined
    },

    recordFailure() {
      failures += 1
      consecutiveFailures += 1
      // 失败打断了"连续成功但未命中"的序列，但失败本身要单独累计。
      consecutiveCacheMisses = 0

      if (maxFailures != null && consecutiveFailures >= maxFailures) {
        return {
          reason: 'failure_streak',
          message:
            `连续 ${consecutiveFailures} 次请求失败。失败重试会重发同一份完整上下文，`
            + `单次失败后继续重试通常只会重复消耗，已停止自动重试。`,
        }
      }

      return undefined
    },

    shouldRetryAfterFailure() {
      // 未启用（maxFailures 为 undefined）时始终允许重试。
      return maxFailures == null || consecutiveFailures < maxFailures
    },

    snapshot() {
      return { requests, failures, consecutiveCacheMisses, consecutiveFailures, runCostUsd }
    },

    totalRunCostUsd() {
      return runCostUsd
    },
  }
}
