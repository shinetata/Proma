import { beforeEach, expect, jest, test } from 'bun:test'
import type { ComputerUsePreviewDependencies, ComputerUsePreviewInput } from './computer-use-preview'
import { ComputerUseDriverError } from './computer-use-driver'
import { ComputerUsePreviewService } from './computer-use-preview'

const PREVIEW_IMAGE = 'data:image/png;base64,iVBORw0KGgo='

interface RecordedCalls {
  captures: Array<{ id: string; input: ComputerUsePreviewInput; signal: AbortSignal }>
  releases: string[]
  activations: ComputerUsePreviewInput[]
}

function createHarness(options: {
  platform?: NodeJS.Platform
  capture?: ComputerUsePreviewDependencies['capture']
  validateStreamTarget?: ComputerUsePreviewDependencies['validateStreamTarget']
} = {}): { service: ComputerUsePreviewService; calls: RecordedCalls } {
  const calls: RecordedCalls = { captures: [], releases: [], activations: [] }
  const service = new ComputerUsePreviewService({
    platform: options.platform ?? 'darwin',
    validateStreamTarget: options.validateStreamTarget,
    capture: async (args) => {
      calls.captures.push(args)
      return options.capture ? options.capture(args) : PREVIEW_IMAGE
    },
    release: async (id) => {
      calls.releases.push(id)
    },
    activate: async (input) => {
      calls.activations.push(input)
    },
  })
  return { service, calls }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** 让已排队的微任务与 0 延迟定时器跑完。 */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const windowInput: ComputerUsePreviewInput = { action: 'show', target: 'window', pid: 42, windowId: 7, label: '记事本' }

beforeEach(() => {
  jest.useRealTimers()
})

test('show 拒绝非法的预览目标与窗口标识', () => {
  const { service } = createHarness()
  const owner = Symbol('session-a')

  expect(() => service.show(owner, 'session-a', { action: 'show' })).toThrow(/请选择窗口或桌面/)
  expect(() => service.show(owner, 'session-a', { action: 'show', target: 'window' })).toThrow(/list_windows/)
  expect(() => service.show(owner, 'session-a', { action: 'show', target: 'window', pid: 0, windowId: 7 })).toThrow(/list_windows/)
  expect(() => service.show(owner, 'session-a', { action: 'show', target: 'window', pid: 42, windowId: -1 })).toThrow(/list_windows/)
  expect(() => service.show(owner, 'session-a', { action: 'show', target: 'window', pid: 1.5, windowId: 7 })).toThrow(/list_windows/)
})

test('transport 由平台与目标共同决定', async () => {
  const macWindow = createHarness({ platform: 'darwin' })
  macWindow.service.show(Symbol('a'), 's1', windowInput)
  expect((await macWindow.service.get('s1', false))?.transport).toBe('native-stream')

  const macDesktop = createHarness({ platform: 'darwin' })
  macDesktop.service.show(Symbol('a'), 's1', { action: 'show', target: 'desktop' })
  expect((await macDesktop.service.get('s1', false))?.transport).toBe('snapshot')

  const linuxWindow = createHarness({ platform: 'linux' })
  linuxWindow.service.show(Symbol('a'), 's1', windowInput)
  expect((await linuxWindow.service.get('s1', false))?.transport).toBe('snapshot')
})

test('同一 session 中别的 owner 不能抢占进行中的预览', () => {
  const { service } = createHarness()
  const first = Symbol('session-a:turn-1')
  const second = Symbol('session-a:turn-2')

  service.show(first, 'session-a', windowInput)
  expect(() => service.show(second, 'session-a', { ...windowInput, windowId: 8 })).toThrow(/上一次预览尚未结束/)
})

test('结束后的记录不再阻塞新的 owner', async () => {
  const { service } = createHarness()
  const first = Symbol('turn-1')

  service.show(first, 'session-a', windowInput)
  service.finish(first)
  const replacement = Symbol('turn-2')
  service.show(replacement, 'session-a', { ...windowInput, windowId: 8 })

  const snapshot = await service.get('session-a', false)
  expect(snapshot?.status).toBe('running')
  expect(snapshot?.id.length).toBeGreaterThan(0)
})

test('同 owner 同目标只更新标签，不重建采集会话', async () => {
  const { service, calls } = createHarness({ platform: 'linux' })
  const owner = Symbol('session-a')

  service.show(owner, 'session-a', { ...windowInput, label: '旧标题' })
  const first = await service.get('session-a', true)
  service.show(owner, 'session-a', { ...windowInput, label: '  新标题  ' })
  const second = await service.get('session-a', true)

  expect(second?.id).toBe(first?.id)
  expect(second?.label).toBe('新标题')
  expect(calls.captures).toHaveLength(2)
  expect(calls.releases).toHaveLength(0)
})

test('切换窗口会释放旧预览并生成新 id', async () => {
  const { service, calls } = createHarness({ platform: 'linux' })
  const owner = Symbol('session-a')

  service.show(owner, 'session-a', windowInput)
  const first = await service.get('session-a', true)
  service.show(owner, 'session-a', { ...windowInput, windowId: 9 })
  const second = await service.get('session-a', true)
  await flush()

  expect(second?.id).not.toBe(first?.id)
  expect(calls.releases).toEqual([first?.id ?? ''])
})

test('标签缺省与长度上限', async () => {
  const { service } = createHarness()

  service.show(Symbol('a'), 'desktop-session', { action: 'show', target: 'desktop' })
  expect((await service.get('desktop-session', false))?.label).toBe('桌面')

  service.show(Symbol('a'), 'window-session', { ...windowInput, label: '   ' })
  expect((await service.get('window-session', false))?.label).toBe('应用窗口')

  service.show(Symbol('a'), 'long-session', { ...windowInput, label: '窗'.repeat(150) })
  expect((await service.get('long-session', false))?.label).toHaveLength(100)
})

test('并发读取只抓一帧', async () => {
  const frame = deferred<string>()
  const { service, calls } = createHarness({ capture: () => frame.promise })

  service.show(Symbol('a'), 's1', { action: 'show', target: 'desktop' })
  const first = service.get('s1', true)
  const second = service.get('s1', true)
  await flush()
  expect(calls.captures).toHaveLength(1)

  frame.resolve(PREVIEW_IMAGE)
  const [a, b] = await Promise.all([first, second])
  expect(a?.image).toBe(PREVIEW_IMAGE)
  expect(b?.image).toBe(PREVIEW_IMAGE)
  expect(typeof a?.capturedAt).toBe('number')
})

test('capture=false 的读取不触发抓帧', async () => {
  const { service, calls } = createHarness()

  service.show(Symbol('a'), 's1', { action: 'show', target: 'desktop' })
  const snapshot = await service.get('s1', false)

  expect(snapshot?.status).toBe('running')
  expect(snapshot?.image).toBeUndefined()
  expect(calls.captures).toHaveLength(0)
})

test('未知 session 返回 null', async () => {
  const { service } = createHarness()
  expect(await service.get('missing', true)).toBeNull()
})

test('抓帧失败进入错误态并保留驱动错误码', async () => {
  const captureError = createHarness({ capture: async () => { throw new ComputerUseDriverError('desktop_unavailable') } })
  captureError.service.show(Symbol('a'), 's1', { action: 'show', target: 'desktop' })
  const snapshot = await captureError.service.get('s1', true)

  expect(snapshot?.status).toBe('error')
  expect(snapshot?.errorCode).toBe('desktop_unavailable')
  expect(snapshot?.error?.length).toBeGreaterThan(0)

  const genericError = createHarness({ capture: async () => { throw new Error('boom') } })
  genericError.service.show(Symbol('a'), 's1', { action: 'show', target: 'desktop' })
  expect((await genericError.service.get('s1', true))?.errorCode).toBe('capture_failed')
})

test('finish 后保留 2 秒再 dismiss', async () => {
  jest.useFakeTimers()
  const { service, calls } = createHarness()
  const owner = Symbol('session-a')

  service.show(owner, 'session-a', { action: 'show', target: 'desktop' })
  await service.get('session-a', true)
  const id = (await service.get('session-a', false))?.id ?? ''
  service.finish(owner)

  const finished = await service.get('session-a', false)
  expect(finished?.status).toBe('finished')
  expect(typeof finished?.finishedAt).toBe('number')
  expect(calls.releases).toEqual([id])

  jest.advanceTimersByTime(1_999)
  expect((await service.get('session-a', false))?.status).toBe('finished')

  jest.advanceTimersByTime(1)
  expect(await service.get('session-a', false)).toBeNull()
})

test('finish 幂等，重复调用不改写结束时间', async () => {
  jest.useFakeTimers()
  const { service } = createHarness()
  const owner = Symbol('session-a')

  service.show(owner, 'session-a', windowInput)
  service.finish(owner)
  const finishedAt = (await service.get('session-a', false))?.finishedAt
  jest.advanceTimersByTime(500)
  service.finish(owner)

  expect((await service.get('session-a', false))?.finishedAt).toBe(finishedAt)
})

test('过期记录在读取时兜底清理', async () => {
  jest.useFakeTimers()
  const { service } = createHarness()
  const owner = Symbol('session-a')

  service.show(owner, 'session-a', windowInput)
  service.finish(owner)
  jest.setSystemTime(Date.now() + 3_000)

  expect(await service.get('session-a', false)).toBeNull()
})

test('finishSession 按会话兜底结束', async () => {
  const { service } = createHarness()

  service.show(Symbol('a'), 'session-a', windowInput)
  service.finishSession('session-a')

  expect((await service.get('session-a', false))?.status).toBe('finished')
  expect(await service.get('session-b', false)).toBeNull()
})

test('dismiss 只对匹配的记录生效', async () => {
  const { service } = createHarness()

  service.show(Symbol('a'), 'session-a', windowInput)
  const id = (await service.get('session-a', false))?.id ?? ''
  service.dismiss('session-a', 'other-id')
  expect(await service.get('session-a', false)).not.toBeNull()

  service.dismiss('session-a', id)
  expect(await service.get('session-a', false)).toBeNull()
})

test('activate 只接受运行中的窗口预览', async () => {
  const { service, calls } = createHarness()
  const owner = Symbol('a')

  service.show(owner, 'session-a', windowInput)
  const id = (await service.get('session-a', false))?.id ?? ''
  await service.activate('session-a', id)
  expect(calls.activations).toHaveLength(1)
  expect(calls.activations[0]?.windowId).toBe(7)

  await expect(service.activate('session-a', 'other-id')).rejects.toThrow(/已失效/)

  service.show(owner, 'desktop-session', { action: 'show', target: 'desktop' })
  const desktopId = (await service.get('desktop-session', false))?.id ?? ''
  await expect(service.activate('desktop-session', desktopId)).rejects.toThrow(/已失效/)
})

test('retry 只在错误态重建预览', async () => {
  let shouldFail = true
  const { service, calls } = createHarness({
    capture: async () => {
      if (shouldFail) throw new ComputerUseDriverError('capture_failed')
      return PREVIEW_IMAGE
    },
  })
  const owner = Symbol('a')

  service.show(owner, 'session-a', { action: 'show', target: 'desktop' })
  const failed = await service.get('session-a', true)
  expect(failed?.status).toBe('error')

  expect(await service.retry('session-a', 'other-id')).toBeNull()

  shouldFail = false
  const retried = await service.retry('session-a', failed?.id ?? '')
  expect(retried?.status).toBe('running')
  expect(retried?.id).not.toBe(failed?.id)
  expect(retried?.image).toBe(PREVIEW_IMAGE)
  expect(calls.captures).toHaveLength(2)

  expect(await service.retry('session-a', retried?.id ?? '')).toBeNull()
})

test('getStreamTarget 只对原生流的窗口预览返回目标', async () => {
  const { service } = createHarness()
  const owner = Symbol('a')

  service.show(owner, 'stream-session', windowInput)
  const id = (await service.get('stream-session', false))?.id ?? ''
  const target = service.getStreamTarget('stream-session', id)
  expect(target?.windowId).toBe(7)
  expect(service.getStreamTarget('stream-session', 'other-id')).toBeNull()

  service.show(owner, 'desktop-session', { action: 'show', target: 'desktop' })
  const desktopId = (await service.get('desktop-session', false))?.id ?? ''
  expect(service.getStreamTarget('desktop-session', desktopId)).toBeNull()
})

test('watchStreamTarget 只对原生流生效', async () => {
  const { service } = createHarness()

  service.show(Symbol('a'), 'stream-session', windowInput)
  const id = (await service.get('stream-session', false))?.id ?? ''
  service.watchStreamTarget('stream-session', id)
  service.watchStreamTarget('stream-session', 'other-id')
  service.watchStreamTarget('missing', id)

  // 校验时间已写入，因此紧接着的读取不会触发校验调用。
  let validations = 0
  const second = createHarness({
    validateStreamTarget: async () => {
      validations += 1
      return true
    },
  })
  second.service.show(Symbol('a'), 'stream-session', windowInput)
  const secondId = (await second.service.get('stream-session', false))?.id ?? ''
  second.service.watchStreamTarget('stream-session', secondId)
  await second.service.get('stream-session', true)
  expect(validations).toBe(0)
})

test('原生流按 3 秒时间窗校验目标，窗口内合并并发读取', async () => {
  jest.useFakeTimers()
  let validations = 0
  const { service } = createHarness({
    validateStreamTarget: async () => {
      validations += 1
      return true
    },
  })

  service.show(Symbol('a'), 'stream-session', windowInput)
  const id = (await service.get('stream-session', false))?.id ?? ''
  service.watchStreamTarget('stream-session', id)

  // 渲染层刚开始消费流时不需要立刻校验。
  await service.get('stream-session', true)
  expect(validations).toBe(0)

  jest.advanceTimersByTime(1_000)
  await service.get('stream-session', true)
  expect(validations).toBe(0)

  jest.advanceTimersByTime(2_000)
  const concurrent = await Promise.all([service.get('stream-session', true), service.get('stream-session', true)])
  expect(validations).toBe(1)
  expect(concurrent[0]?.status).toBe('running')
  expect(concurrent[1]?.status).toBe('running')
  expect(concurrent[0]?.image).toBeUndefined()

  jest.advanceTimersByTime(3_000)
  await service.get('stream-session', true)
  expect(validations).toBe(2)
})

test('原生流目标消失转错误态', async () => {
  jest.useFakeTimers()
  const { service, calls } = createHarness({ validateStreamTarget: async () => false })

  service.show(Symbol('a'), 'stream-session', windowInput)
  const id = (await service.get('stream-session', false))?.id ?? ''
  service.watchStreamTarget('stream-session', id)
  jest.advanceTimersByTime(3_000)

  const snapshot = await service.get('stream-session', true)
  expect(snapshot?.status).toBe('error')
  expect(snapshot?.errorCode).toBe('window_unavailable')
  expect(snapshot?.image).toBeUndefined()
  // 原生流没有发起过截图，因此没有驱动会话需要释放。
  expect(calls.releases).toHaveLength(0)
})

test('校验抛错按 capture_failed 处理', async () => {
  jest.useFakeTimers()
  const { service } = createHarness({
    validateStreamTarget: async () => {
      throw new Error('capturer crashed')
    },
  })

  service.show(Symbol('a'), 'stream-session', windowInput)
  const id = (await service.get('stream-session', false))?.id ?? ''
  service.watchStreamTarget('stream-session', id)
  jest.advanceTimersByTime(3_000)

  expect((await service.get('stream-session', true))?.errorCode).toBe('capture_failed')
})

test('fallbackStream 把原生流退回截图并立即抓帧', async () => {
  const { service, calls } = createHarness()

  service.show(Symbol('a'), 'stream-session', windowInput)
  const id = (await service.get('stream-session', false))?.id ?? ''
  const fallback = await service.fallbackStream('stream-session', id)

  expect(fallback?.transport).toBe('snapshot')
  expect(fallback?.image).toBe(PREVIEW_IMAGE)
  expect(calls.captures).toHaveLength(1)

  expect(await service.fallbackStream('stream-session', id)).toBeNull()
  expect(await service.fallbackStream('stream-session', 'other-id')).toBeNull()
})

test('abort 之后的抓帧结果不再写入状态', async () => {
  const frame = deferred<string>()
  const { service } = createHarness({ capture: () => frame.promise })

  service.show(Symbol('a'), 'session-a', { action: 'show', target: 'desktop' })
  const pending = service.get('session-a', true)
  await flush()

  service.dismiss('session-a', (await service.get('session-a', false))?.id ?? 'n/a')
  frame.resolve(PREVIEW_IMAGE)

  expect(await pending).toBeNull()
})
