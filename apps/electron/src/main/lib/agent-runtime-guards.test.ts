import { describe, expect, test } from 'bun:test'
import { createAgentRuntimeGuard } from './agent-runtime-guards'

function assistantWithCost(total: number): { role: 'assistant'; usage: { cost: { total: number } } } {
  return { role: 'assistant', usage: { cost: { total } } }
}

describe('requestStop（外部健康检测）', () => {
  test('Given 未请求停止 Then 不阻断下一轮', () => {
    const guard = createAgentRuntimeGuard({})
    expect(guard.shouldStopBeforeNextTurn()).toBe(false)
    expect(guard.getLimitResultOverride()).toBeUndefined()
  })

  test('Given 请求停止 Then 阻断后续轮次并返回说明', () => {
    const guard = createAgentRuntimeGuard({})
    guard.requestStop('cache_miss_streak', '连续 3 次请求未能命中模型服务缓存。')

    expect(guard.shouldStopBeforeNextTurn()).toBe(true)
    const override = guard.getLimitResultOverride()
    expect(override?.terminalReason).toBe('cache_miss_streak')
    expect(override?.subtype).toBe('error_during_execution')
    expect(override?.errors?.[0]).toContain('连续 3 次')
  })

  test('Given 请求停止 Then 工具结果被标记 terminate', () => {
    const guard = createAgentRuntimeGuard({})
    guard.requestStop('failure_streak', '连续 2 次请求失败。')
    const result = guard.applyToolResult({ content: [], terminate: false } as never)
    expect(result.terminate).toBe(true)
  })

  test('Given 重复请求停止 Then 以第一次原因为准', () => {
    const guard = createAgentRuntimeGuard({})
    guard.requestStop('cache_miss_streak', '第一次结论')
    guard.requestStop('failure_streak', '第二次结论')
    expect(guard.getLimitResultOverride()?.errors?.[0]).toBe('第一次结论')
  })

  test('Given 同时超预算与外部停止 Then 外部停止优先', () => {
    const guard = createAgentRuntimeGuard({ maxBudgetUsd: 1 })
    guard.recordMessage(assistantWithCost(5) as never)
    guard.requestStop('cache_miss_streak', '缓存持续失效')
    const override = guard.getLimitResultOverride()
    expect(override?.terminalReason).toBe('cache_miss_streak')
  })

  test('Given 仅超预算 Then 仍返回预算专用终态', () => {
    const guard = createAgentRuntimeGuard({ maxBudgetUsd: 1 })
    guard.recordMessage(assistantWithCost(5) as never)
    const override = guard.getLimitResultOverride()
    expect(override?.subtype).toBe('error_max_budget_usd')
    expect(override?.terminalReason).toBe('max_budget_usd')
  })

  test('Given 达到最大轮次 Then 仍返回轮次专用终态', () => {
    const guard = createAgentRuntimeGuard({ maxTurns: 2 })
    guard.recordMessage(assistantWithCost(0) as never)
    guard.recordMessage(assistantWithCost(0) as never)
    const override = guard.getLimitResultOverride()
    expect(override?.subtype).toBe('error_max_turns')
    expect(override?.terminalReason).toBe('max_turns')
  })
})
