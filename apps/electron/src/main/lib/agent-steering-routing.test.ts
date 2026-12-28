import { describe, expect, test } from 'bun:test'
import { isStaleActiveQueueError, matchesSteeringTarget } from './agent-queue-routing'

describe('运行中引导只影响目标运行', () => {
  const active = { startedAt: 123, runGeneration: 4 }
  test('同一运行可以引导；收尾后或换轮时交给普通队列', () => {
    expect(matchesSteeringTarget(active, { ...active, startedAt: 124 })).toBe(true)
    expect(matchesSteeringTarget(active, { ...active, runGeneration: 3 })).toBe(false)
    expect(matchesSteeringTarget(undefined, active)).toBe(false)
    expect(matchesSteeringTarget(active, { startedAt: 124 })).toBe(false)
    expect(matchesSteeringTarget(active, { startedAt: 123 })).toBe(true)
  })
  test('仅明确未接纳的结束竞态可自动降级，停止和不确定连接错误不能重发', () => {
    expect(isStaleActiveQueueError({ code: 'agent.query.not_active' })).toBe(true)
    expect(isStaleActiveQueueError(new Error('Agent 执行已停止'))).toBe(false)
    expect(isStaleActiveQueueError(new Error('runtime request timed out'))).toBe(false)
  })
})
