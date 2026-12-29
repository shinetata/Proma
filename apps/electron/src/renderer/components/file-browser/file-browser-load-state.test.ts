import { describe, expect, test } from 'bun:test'
import {
  isSessionWorkbenchRootVisible,
  shouldResetSessionWorkbenchState,
} from './file-browser-load-state'

describe('会话工作台根判定', () => {
  test('同一会话内 watcher 刷新（filesVersion 递增）不重置已有判定', () => {
    const key = 'session-1\u0000/ws/session-1'
    expect(shouldResetSessionWorkbenchState(key, key)).toBe(false)
  })

  test('首次进入会话时重置', () => {
    expect(shouldResetSessionWorkbenchState(null, 'session-1\u0000/ws/session-1')).toBe(true)
  })

  test('切换会话时重置，避免沿用上一个会话的工作台判定', () => {
    expect(
      shouldResetSessionWorkbenchState(
        'session-1\u0000/ws/session-1',
        'session-2\u0000/ws/session-2',
      ),
    ).toBe(true)
  })

  test('同一会话的工作台路径变化时重置', () => {
    expect(
      shouldResetSessionWorkbenchState(
        'session-1\u0000/ws/session-1',
        'session-1\u0000/ws/session-1-moved',
      ),
    ).toBe(true)
  })
})

describe('会话工作台根可见性', () => {
  test('没有项目根时，有工作台路径即显示', () => {
    expect(isSessionWorkbenchRootVisible('/ws/session-1', false, false)).toBe(true)
  })

  test('有项目根时，仅工作台有内容才显示', () => {
    expect(isSessionWorkbenchRootVisible('/ws/session-1', true, true)).toBe(true)
    expect(isSessionWorkbenchRootVisible('/ws/session-1', true, false)).toBe(false)
  })

  test('没有工作台路径时不显示', () => {
    expect(isSessionWorkbenchRootVisible(null, false, true)).toBe(false)
    expect(isSessionWorkbenchRootVisible(undefined, true, true)).toBe(false)
  })
})
