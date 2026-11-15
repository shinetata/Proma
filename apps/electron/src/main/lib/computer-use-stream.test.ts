import { expect, test } from 'bun:test'
import { ComputerUseStreamBroker } from './computer-use-stream'
import type { ComputerUsePreviewInput } from './computer-use-preview'

function frame(): Electron.WebFrameMain {
  // frame 只作为 WeakMap 键使用，不需要真实 Electron 对象。
  return {} as Electron.WebFrameMain
}

function source(id: string): Electron.DesktopCapturerSource {
  return { id, name: id } as Electron.DesktopCapturerSource
}

const WINDOW_TARGET: ComputerUsePreviewInput = { action: 'show', target: 'window', pid: 100, windowId: 42 }

function createBroker(options: {
  target?: ComputerUsePreviewInput | null
  sources?: Electron.DesktopCapturerSource[]
  now?: () => number
} = {}) {
  const consumed: Array<{ sessionId: string; id: string }> = []
  let target = options.target === undefined ? WINDOW_TARGET : options.target
  const broker = new ComputerUseStreamBroker({
    getTarget: () => target,
    onGranted: (sessionId, id) => consumed.push({ sessionId, id }),
    getSources: async () => options.sources ?? [source('window:42:0')],
    now: options.now,
  })
  return {
    broker,
    consumed,
    setTarget: (next: ComputerUsePreviewInput | null) => { target = next },
  }
}

test('登记后可消费到对应窗口 source，并回调已验证', async () => {
  const { broker, consumed } = createBroker()
  const f = frame()
  broker.prepare(f, 'session-a', 'preview-1')

  const result = await broker.consume(f)
  expect(result?.id).toBe('window:42:0')
  expect(consumed).toEqual([{ sessionId: 'session-a', id: 'preview-1' }])
})

test('授权是一次性的：同一 frame 不能重复消费', async () => {
  const { broker } = createBroker()
  const f = frame()
  broker.prepare(f, 'session-a', 'preview-1')

  expect(await broker.consume(f)).not.toBeNull()
  expect(await broker.consume(f)).toBeNull()
})

test('未登记的 frame 直接返回 null', async () => {
  const { broker } = createBroker()
  expect(await broker.consume(frame())).toBeNull()
})

test('目标不是窗口预览时拒绝登记', () => {
  const { broker } = createBroker({ target: { action: 'show', target: 'desktop' } })
  expect(() => broker.prepare(frame(), 'session-a', 'preview-1')).toThrow('预览窗口已失效')
})

test('目标已被替换为别的窗口时授权失效', async () => {
  const { broker, setTarget, consumed } = createBroker()
  const f = frame()
  broker.prepare(f, 'session-a', 'preview-1')
  setTarget({ action: 'show', target: 'window', pid: 100, windowId: 43 })

  expect(await broker.consume(f)).toBeNull()
  expect(consumed).toEqual([])
})

test('目标不再是窗口预览（切到桌面）时授权失效', async () => {
  const { broker, setTarget } = createBroker()
  const f = frame()
  broker.prepare(f, 'session-a', 'preview-1')
  setTarget({ action: 'show', target: 'desktop' })

  expect(await broker.consume(f)).toBeNull()
})

test('超过 10 秒有效期后授权失效', async () => {
  let now = 1_000
  const { broker } = createBroker({ now: () => now })
  const f = frame()
  broker.prepare(f, 'session-a', 'preview-1')

  now += 9_999
  expect(await broker.consume(f)).not.toBeNull()

  const late = frame()
  broker.prepare(late, 'session-a', 'preview-1')
  now += 10_001
  expect(await broker.consume(late)).toBeNull()
})

test('枚举窗口期间目标发生变化时不再交出画面', async () => {
  let target: ComputerUsePreviewInput | null = WINDOW_TARGET
  const consumed: string[] = []
  const broker = new ComputerUseStreamBroker({
    getTarget: () => target,
    onGranted: (_sessionId, id) => consumed.push(id),
    getSources: async () => {
      // 模拟枚举耗时期间预览已切到别的窗口。
      target = { action: 'show', target: 'window', pid: 100, windowId: 99 }
      return [source('window:42:0')]
    },
  })
  const f = frame()
  broker.prepare(f, 'session-a', 'preview-1')

  expect(await broker.consume(f)).toBeNull()
  expect(consumed).toEqual([])
})

test('窗口已不存在时返回 null 且不标记已验证', async () => {
  const { broker, consumed } = createBroker({ sources: [source('window:7:0')] })
  const f = frame()
  broker.prepare(f, 'session-a', 'preview-1')

  expect(await broker.consume(f)).toBeNull()
  expect(consumed).toEqual([])
})
