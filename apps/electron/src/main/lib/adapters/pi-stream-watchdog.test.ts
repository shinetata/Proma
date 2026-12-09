import { describe, expect, jest, test } from 'bun:test'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { DEFAULT_STREAM_STALL_TIMEOUT_MS, installStreamStallWatchdog } from './pi-stream-watchdog'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('installStreamStallWatchdog', () => {
  test('Given 事件持续到达 Then 不触发停滞', async () => {
    const stream = createAssistantMessageEventStream()
    let stalls = 0
    const watchdog = installStreamStallWatchdog(stream, {
      timeoutMs: 60,
      onStall: () => { stalls += 1 },
    })

    for (let i = 0; i < 5; i += 1) {
      stream.push({ type: 'text_delta', delta: `chunk-${i}` } as never)
      await sleep(20)
      // 事件持续到达期间不应误判停滞。
      expect(stalls).toBe(0)
    }

    expect(watchdog.stalled).toBe(false)
    watchdog.dispose()
  })

  test('Given 静默超过阈值 Then 触发一次停滞回调', async () => {
    const stream = createAssistantMessageEventStream()
    const silentDurations: number[] = []
    const watchdog = installStreamStallWatchdog(stream, {
      timeoutMs: 40,
      onStall: (silentForMs) => { silentDurations.push(silentForMs) },
    })

    stream.push({ type: 'text_delta', delta: 'only-one' } as never)
    await sleep(120)
    await sleep(80)

    expect(silentDurations).toHaveLength(1)
    expect(silentDurations[0]).toBeGreaterThanOrEqual(40)
    expect(watchdog.stalled).toBe(true)
    watchdog.dispose()
  })

  test('Given 从未收到任何事件 Then 也会触发停滞', async () => {
    const stream = createAssistantMessageEventStream()
    let stalls = 0
    const watchdog = installStreamStallWatchdog(stream, {
      timeoutMs: 40,
      onStall: () => { stalls += 1 },
    })

    await sleep(100)
    expect(stalls).toBe(1)
    watchdog.dispose()
  })

  test('Given dispose 之后 Then 不再触发', async () => {
    const stream = createAssistantMessageEventStream()
    let stalls = 0
    const watchdog = installStreamStallWatchdog(stream, {
      timeoutMs: 30,
      onStall: () => { stalls += 1 },
    })
    watchdog.dispose()
    await sleep(80)
    expect(stalls).toBe(0)
  })

  test('Given 已判定停滞 Then 后续事件不再重复回调', async () => {
    const stream = createAssistantMessageEventStream()
    let stalls = 0
    const watchdog = installStreamStallWatchdog(stream, {
      timeoutMs: 30,
      onStall: () => { stalls += 1 },
    })

    await sleep(70)
    expect(stalls).toBe(1)
    stream.push({ type: 'text_delta', delta: 'late' } as never)
    await sleep(70)
    expect(stalls).toBe(1)
    watchdog.dispose()
  })

  test('Given 未指定阈值 Then 使用 300s 默认值', () => {
    expect(DEFAULT_STREAM_STALL_TIMEOUT_MS).toBe(300_000)
  })

  test('Given 默认阈值边界 Then 299.999s 不触发、满 300s 才触发', () => {
    jest.useFakeTimers()
    try {
      const stream = createAssistantMessageEventStream()
      let stalls = 0
      const watchdog = installStreamStallWatchdog(stream, {
        onStall: () => { stalls += 1 },
      })

      jest.advanceTimersByTime(DEFAULT_STREAM_STALL_TIMEOUT_MS - 1)
      expect(stalls).toBe(0)
      expect(watchdog.stalled).toBe(false)

      jest.advanceTimersByTime(1)
      expect(stalls).toBe(1)
      expect(watchdog.stalled).toBe(true)
      watchdog.dispose()
    } finally {
      jest.useRealTimers()
    }
  })
})
