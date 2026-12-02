import { describe, expect, test } from 'bun:test'
import {
  createSessionHealthGuard,
  isCacheMissRequest,
  DEFAULT_CACHE_MISS_MIN_PROMPT_TOKENS,
} from './agent-session-health'

/** 真实日志里的典型请求：全量重写 465,309 token。 */
const FULL_MISS_465K = { input: 2, cacheRead: 0, cacheWrite: 465_309, costUsd: 2.34 }
/** 真实日志里的典型请求：只有系统提示命中（71,683 / 303,398）。 */
const PARTIAL_MISS_303K = { input: 2, cacheRead: 71_683, cacheWrite: 231_715, costUsd: 1.18 }
/** 真实日志里的典型请求：健康命中（cacheRead 占 99.7%）。 */
const HEALTHY_HIT_420K = { input: 2, cacheRead: 419_200, cacheWrite: 1_089, costUsd: 0.25 }
/** 小请求首次写入：不应纳入缓存检测。 */
const SMALL_FIRST_WRITE = { input: 2, cacheRead: 0, cacheWrite: 8_000, costUsd: 0.04 }

describe('isCacheMissRequest', () => {
  const options = { minPromptTokens: DEFAULT_CACHE_MISS_MIN_PROMPT_TOKENS, readRatio: 0.5 }

  test('Given 完全未命中且 prompt 较大 Then 判定为未命中', () => {
    expect(isCacheMissRequest(FULL_MISS_465K, options)).toBe(true)
  })

  test('Given 只有系统提示命中 Then 判定为未命中', () => {
    expect(isCacheMissRequest(PARTIAL_MISS_303K, options)).toBe(true)
  })

  test('Given 命中率极高 Then 判定为命中', () => {
    expect(isCacheMissRequest(HEALTHY_HIT_420K, options)).toBe(false)
  })

  test('Given prompt 低于检测门槛 Then 一律不算未命中', () => {
    expect(isCacheMissRequest(SMALL_FIRST_WRITE, options)).toBe(false)
  })

  test('Given 无缓存写入 Then 不算重写', () => {
    expect(isCacheMissRequest({ input: 120_000, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 }, options)).toBe(false)
  })
})

describe('createSessionHealthGuard 缓存未命中', () => {
  test('Given 连续 3 次全量未命中 Then 第 3 次触发停止', () => {
    const guard = createSessionHealthGuard()
    expect(guard.recordRequest(FULL_MISS_465K)).toBeUndefined()
    expect(guard.recordRequest(FULL_MISS_465K)).toBeUndefined()
    const stop = guard.recordRequest(FULL_MISS_465K)
    expect(stop?.reason).toBe('cache_miss_streak')
    expect(stop?.message).toContain('连续 3 次')
  })

  test('Given 中间有一次正常命中 Then 连击被打断不触发', () => {
    const guard = createSessionHealthGuard()
    guard.recordRequest(FULL_MISS_465K)
    guard.recordRequest(FULL_MISS_465K)
    guard.recordRequest(HEALTHY_HIT_420K)
    expect(guard.recordRequest(FULL_MISS_465K)).toBeUndefined()
    expect(guard.snapshot().consecutiveCacheMisses).toBe(1)
  })

  test('Given 传 0 关闭该检测 Then 永不因缓存停止', () => {
    const guard = createSessionHealthGuard({ maxConsecutiveCacheMisses: 0 })
    for (let i = 0; i < 10; i += 1) {
      expect(guard.recordRequest(FULL_MISS_465K)).toBeUndefined()
    }
    expect(guard.snapshot().consecutiveCacheMisses).toBe(10)
  })
})

describe('createSessionHealthGuard 连续失败', () => {
  test('Given 连续 2 次失败 Then 不再自动重试', () => {
    const guard = createSessionHealthGuard()
    expect(guard.recordFailure()).toBeUndefined()
    expect(guard.shouldRetryAfterFailure()).toBe(true)
    const stop = guard.recordFailure()
    expect(stop?.reason).toBe('failure_streak')
    expect(guard.shouldRetryAfterFailure()).toBe(false)
  })

  test('Given 失败后又成功 Then 失败计数归零', () => {
    const guard = createSessionHealthGuard()
    guard.recordFailure()
    guard.recordRequest(HEALTHY_HIT_420K)
    expect(guard.snapshot().consecutiveFailures).toBe(0)
    expect(guard.shouldRetryAfterFailure()).toBe(true)
  })

  test('Given 传 0 关闭失败检测 Then 始终允许重试', () => {
    const guard = createSessionHealthGuard({ maxConsecutiveFailures: 0 })
    for (let i = 0; i < 5; i += 1) {
      expect(guard.recordFailure()).toBeUndefined()
    }
    expect(guard.shouldRetryAfterFailure()).toBe(true)
  })

  test('Given 失败打断未命中连击 Then 未命中计数归零', () => {
    const guard = createSessionHealthGuard()
    guard.recordRequest(FULL_MISS_465K)
    guard.recordRequest(FULL_MISS_465K)
    guard.recordFailure()
    expect(guard.snapshot().consecutiveCacheMisses).toBe(0)
  })
})

describe('createSessionHealthGuard 预算', () => {
  test('Given 累计成本达到上限 Then 触发预算停止', () => {
    const guard = createSessionHealthGuard({ maxRunCostUsd: 5 })
    expect(guard.recordRequest({ input: 2, cacheRead: 400_000, cacheWrite: 1_000, costUsd: 2 })).toBeUndefined()
    expect(guard.recordRequest({ input: 2, cacheRead: 400_000, cacheWrite: 1_000, costUsd: 2 })).toBeUndefined()
    const stop = guard.recordRequest({ input: 2, cacheRead: 400_000, cacheWrite: 1_000, costUsd: 2 })
    expect(stop?.reason).toBe('session_budget')
    expect(guard.totalRunCostUsd()).toBeCloseTo(6)
  })

  test('Given 未设置预算 Then 不因成本停止', () => {
    const guard = createSessionHealthGuard()
    for (let i = 0; i < 5; i += 1) {
      expect(guard.recordRequest({ input: 2, cacheRead: 400_000, cacheWrite: 1_000, costUsd: 100 })).toBeUndefined()
    }
  })

  test('Given 预算与连击同时满足 Then 预算结论优先', () => {
    const guard = createSessionHealthGuard({ maxRunCostUsd: 1 })
    guard.recordRequest(FULL_MISS_465K)
    guard.recordRequest(FULL_MISS_465K)
    const stop = guard.recordRequest(FULL_MISS_465K)
    expect(stop?.reason).toBe('session_budget')
  })
})

describe('createSessionHealthGuard 快照', () => {
  test('Given 混合请求 Then 快照如实反映计数与成本', () => {
    const guard = createSessionHealthGuard()
    guard.recordRequest(HEALTHY_HIT_420K)
    guard.recordRequest(FULL_MISS_465K)
    guard.recordFailure()
    const snapshot = guard.snapshot()
    expect(snapshot.requests).toBe(2)
    expect(snapshot.failures).toBe(1)
    expect(snapshot.consecutiveCacheMisses).toBe(0)
    expect(snapshot.runCostUsd).toBeCloseTo(HEALTHY_HIT_420K.costUsd + FULL_MISS_465K.costUsd)
  })
})
