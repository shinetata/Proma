import { describe, expect, test } from 'bun:test'
import type { ComputerUseTextRegion } from '@proma/shared'
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import {
  buildComputerUseReadTextTool,
  createComputerUseVisionTools,
  readComputerUseText,
  validateComputerUseReadTextInput,
  VisionUnavailableError,
  type ComputerUseObservedFrame,
  type ComputerUseReadTextInput,
  type ComputerUseVisionDependencies,
} from './computer-use-vision'

const baseInput: ComputerUseReadTextInput = { pid: 42, windowId: 7, session: 'session-a' }

/** 工具运行时会传入扩展上下文；单测只需要占位，不读其中任何字段。 */
const TOOL_CONTEXT = undefined as unknown as ExtensionToolContext

function region(text: string, x: number, y: number, confidence = 0.9): ComputerUseTextRegion {
  return { text, bounds: { x, y, width: 100, height: 20 }, confidence }
}

/** 可变时钟：测试自己推进时间，避免依赖真实 sleep。 */
function createClock() {
  let current = 0
  return {
    now: (): number => current,
    advance: (ms: number): void => {
      current += ms
    },
  }
}

function frame(regions: ComputerUseTextRegion[], overrides: Partial<ComputerUseObservedFrame> = {}): ComputerUseObservedFrame {
  return { width: 1600, height: 1000, regions, captureId: 'capture-1', capturedAt: 1_700_000_000_000, ...overrides }
}

interface FakeVision {
  dependencies: ComputerUseVisionDependencies
  observations: ComputerUseReadTextInput[]
  pauses: number
}

/** 按顺序返回预设帧；用尽后重复最后一帧。 */
function createFakeVision(frames: ComputerUseObservedFrame[], clock = createClock()): FakeVision {
  const fake: FakeVision = {
    observations: [],
    pauses: 0,
    dependencies: {
      now: clock.now,
      pause: async () => {
        fake.pauses++
      },
      observe: async (input) => {
        fake.observations.push(input)
        return frames[Math.min(fake.observations.length - 1, frames.length - 1)]!
      },
    },
  }
  return fake
}

describe('ComputerUseReadText 入参校验', () => {
  test('合法入参通过', () => {
    expect(() => validateComputerUseReadTextInput(baseInput)).not.toThrow()
    expect(() =>
      validateComputerUseReadTextInput({ ...baseInput, region: { x: 0, y: 0, width: 1, height: 1 }, waitForText: '保存', timeoutMs: 10_000 }),
    ).not.toThrow()
  })

  test('pid 与 windowId 必须是正安全整数', () => {
    expect(() => validateComputerUseReadTextInput({ ...baseInput, pid: 0 })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, pid: -3 })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, pid: 1.5 })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, windowId: Number.MAX_SAFE_INTEGER + 2 })).toThrow()
  })

  test('session 必填且不超过 100 字符', () => {
    expect(() => validateComputerUseReadTextInput({ ...baseInput, session: '   ' })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, session: 'a'.repeat(101) })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, session: 'a'.repeat(100) })).not.toThrow()
  })

  test('region 必须落在 0–1 截图范围内', () => {
    const invalidRegions = [
      { x: -0.1, y: 0, width: 0.2, height: 0.2 },
      { x: 0, y: -0.1, width: 0.2, height: 0.2 },
      { x: 0, y: 0, width: 0, height: 0.2 },
      { x: 0, y: 0, width: 0.2, height: 0 },
      { x: 0.9, y: 0, width: 0.2, height: 0.2 },
      { x: 0, y: 0.9, width: 0.2, height: 0.2 },
      { x: 0, y: 0, width: Number.NaN, height: 0.2 },
      { x: 0, y: 0, width: 0.2, height: Number.POSITIVE_INFINITY },
    ]
    for (const region of invalidRegions) {
      expect(() => validateComputerUseReadTextInput({ ...baseInput, region })).toThrow()
    }
    expect(() => validateComputerUseReadTextInput({ ...baseInput, region: { x: 0.8, y: 0.8, width: 0.2, height: 0.2 } })).not.toThrow()
  })

  test('timeoutMs 只接受 0–10000 的整数', () => {
    expect(() => validateComputerUseReadTextInput({ ...baseInput, timeoutMs: -1 })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, timeoutMs: 10_001 })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, timeoutMs: 12.5 })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, timeoutMs: 0 })).not.toThrow()
  })

  test('waitForText 需要 1–200 个非空白字符', () => {
    expect(() => validateComputerUseReadTextInput({ ...baseInput, waitForText: '  ' })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, waitForText: 'a'.repeat(201) })).toThrow()
    expect(() => validateComputerUseReadTextInput({ ...baseInput, waitForText: 'a'.repeat(200) })).not.toThrow()
  })
})

describe('readComputerUseText 单次观察', () => {
  test('无 waitForText 时只观察一次并返回 ok', async () => {
    const fake = createFakeVision([frame([region('保存', 10, 10)])])
    const result = await readComputerUseText(baseInput, fake.dependencies)

    expect(fake.observations).toHaveLength(1)
    expect(fake.pauses).toBe(0)
    expect(result).toMatchObject({
      status: 'ok',
      pid: 42,
      windowId: 7,
      session: 'session-a',
      width: 1600,
      height: 1000,
      coordinateSpace: 'screenshot_pixels_top_left',
      captureId: 'capture-1',
      capturedAt: 1_700_000_000_000,
      attempts: 1,
      truncated: false,
    })
    expect(result.matches).toEqual([])
    expect(result.note).toContain('captureId')
    expect(result.note).toContain('不证明任务完成')
  })

  test('过滤低置信度并按 y、x 排序', async () => {
    const fake = createFakeVision([
      frame([
        region('低置信', 50, 5, 0.49),
        region('第三行', 20, 30),
        region('第二行右', 200, 20),
        region('第二行左', 10, 20),
      ]),
    ])
    const result = await readComputerUseText(baseInput, fake.dependencies)

    expect(result.regions.map((item) => item.text)).toEqual(['第二行左', '第二行右', '第三行'])
  })

  test('超过 200 条时截断并标记 truncated', async () => {
    const regions = Array.from({ length: 205 }, (_unused, index) => region(`行 ${index}`, 0, index))
    const fake = createFakeVision([frame(regions)])
    const result = await readComputerUseText(baseInput, fake.dependencies)

    expect(result.regions).toHaveLength(200)
    expect(result.truncated).toBe(true)
  })

  test('abort 在观察前直接抛出中止原因', async () => {
    const fake = createFakeVision([frame([])])
    const controller = new AbortController()
    controller.abort(new Error('用户中断'))

    await expect(readComputerUseText(baseInput, fake.dependencies, controller.signal)).rejects.toThrow('用户中断')
    expect(fake.observations).toHaveLength(0)
  })
})

describe('readComputerUseText 等待文字', () => {
  test('等待命中后返回 matched', async () => {
    const fake = createFakeVision([frame([region('加载中', 0, 0)]), frame([region('已保存', 30, 40, 0.85)])])
    const result = await readComputerUseText({ ...baseInput, waitForText: '已保存' }, fake.dependencies)

    expect(fake.observations).toHaveLength(2)
    expect(fake.pauses).toBe(1)
    expect(result.status).toBe('matched')
    expect(result.attempts).toBe(2)
    expect(result.matches.map((item) => item.text)).toEqual(['已保存'])
  })

  test('匹配要求整行相等，不因置信度低而漏掉真实存在的文字', async () => {
    // Apple Vision 对深色背景的大号数字普遍给 0.5；计算器结果 7,006,652 就是 0.5，
    // 旧阈值 0.8 会让「等结果出现」在任何真实界面上都失效。
    const lowConfidence = createFakeVision([frame([region('7,006,652', 0, 0, 0.5)])])
    const result = await readComputerUseText({ ...baseInput, waitForText: '7,006,652' }, lowConfidence.dependencies)
    expect(result.status).toBe('matched')
    expect(result.matches[0]?.confidence).toBe(0.5)

    // 但绝不能退化成包含匹配：56 不应命中 156。
    const clock = createClock()
    const waiting = readComputerUseText(
      { ...baseInput, waitForText: '56', timeoutMs: 300 },
      createFakeVision([frame([region('156', 0, 0, 0.95)])], clock).dependencies,
    )
    clock.advance(400)
    expect((await waiting).status).toBe('not_found')
  })

  test('低于区域阈值的噪声不参与匹配', async () => {
    const clock = createClock()
    const fake = createFakeVision([frame([region('已保存', 0, 0, 0.3)])], clock)
    const waiting = readComputerUseText({ ...baseInput, waitForText: '已保存', timeoutMs: 300 }, fake.dependencies)
    clock.advance(400)
    expect((await waiting).status).toBe('not_found')
  })

  test('匹配做 trim 归一但大小写敏感', async () => {
    const matchFirst = createFakeVision([frame([region('  Saved  ', 0, 0, 0.95)])])
    expect((await readComputerUseText({ ...baseInput, waitForText: 'Saved' }, matchFirst.dependencies)).status).toBe('matched')

    const clock = createClock()
    const caseSensitive = createFakeVision([frame([region('Saved', 0, 0, 0.95)])], clock)
    const waiting = readComputerUseText({ ...baseInput, waitForText: 'saved', timeoutMs: 300 }, caseSensitive.dependencies)
    clock.advance(400)
    expect((await waiting).status).toBe('not_found')
  })

  test('等待预算用尽返回 not_found，且不再观察', async () => {
    const clock = createClock()
    const fake = createFakeVision([frame([region('加载中', 0, 0)])], clock)
    const originalPause = fake.dependencies.pause
    let pauses = 0
    fake.dependencies.pause = async () => {
      pauses++
      clock.advance(3_000)
      await originalPause()
    }

    const result = await readComputerUseText({ ...baseInput, waitForText: '完成' }, fake.dependencies)

    expect(result.status).toBe('not_found')
    expect(fake.observations).toHaveLength(2)
    expect(pauses).toBe(1)
    expect(result.elapsedMs).toBe(3_000)
  })

  test('预算充足但始终没命中时最多观察 10 次', async () => {
    const fake = createFakeVision([frame([region('加载中', 0, 0)])])
    const result = await readComputerUseText({ ...baseInput, waitForText: '完成', timeoutMs: 10_000 }, fake.dependencies)

    expect(result.status).toBe('not_found')
    expect(result.attempts).toBe(10)
    expect(fake.observations).toHaveLength(10)
    expect(fake.pauses).toBe(9)
  })

  test('目标行落在截断区之外仍能命中', async () => {
    const regions = Array.from({ length: 205 }, (_unused, index) => region(`行 ${index}`, 0, index))
    regions.push(region('目标', 0, 500, 0.9))
    const fake = createFakeVision([frame(regions)])
    const result = await readComputerUseText({ ...baseInput, waitForText: '目标' }, fake.dependencies)

    expect(result.status).toBe('matched')
    expect(result.regions).toHaveLength(200)
    expect(result.truncated).toBe(true)
    expect(result.matches.map((item) => item.text)).toEqual(['目标'])
  })
})

describe('ComputerUseReadText 工具定义', () => {
  test('helper 不存在时不提供工具', () => {
    expect(createComputerUseVisionTools('/nonexistent/proma-macos-vision-helper')).toEqual([])
  })

  test('本机存在 helper 时暴露单个工具且名称符合契约', () => {
    const tools = createComputerUseVisionTools('/bin/echo')
    if (process.platform !== 'darwin') {
      expect(tools).toEqual([])
      return
    }
    expect(tools).toHaveLength(1)
    expect(tools[0]!.name).toBe('ComputerUseReadText')
    expect(tools[0]!.label).toBe('识别窗口文字')
    expect(tools[0]!.promptSnippet).toContain('ComputerUseReadText')
  })

  test('Apple Vision 不可用后粘性禁用，不再调用 helper', async () => {
    let observations = 0
    const tool = buildComputerUseReadTextTool({
      now: () => 0,
      pause: async () => undefined,
      observe: async () => {
        observations++
        throw new VisionUnavailableError('本机 Apple Vision 暂不可用或识别超时')
      },
    })

    const first = await tool.execute('call-1', baseInput, undefined, undefined, TOOL_CONTEXT)
    expect(first.isError).toBe(true)
    expect((first.content[0] as { text: string }).text).toContain('本次文字观察失败：本机 Apple Vision 暂不可用或识别超时')

    const second = await tool.execute('call-2', baseInput, undefined, undefined, TOOL_CONTEXT)
    expect(second.isError).toBe(true)
    expect((second.content[0] as { text: string }).text).toBe(
      'Apple Vision 本轮不可用，请继续 Cua 截图观察，无需重装或再次检查。',
    )
    expect(observations).toBe(1)
  })

  test('普通失败不触发粘性禁用，下次仍会重试', async () => {
    let observations = 0
    const tool = buildComputerUseReadTextTool({
      now: () => 0,
      pause: async () => undefined,
      observe: async () => {
        observations++
        throw new Error('OCR 与 Cua 截图尺寸不一致，请重新观察')
      },
    })

    const first = await tool.execute('call-1', baseInput, undefined, undefined, TOOL_CONTEXT)
    expect((first.content[0] as { text: string }).text).toContain('请回退 Cua 截图观察，不要重复安装')
    await tool.execute('call-2', baseInput, undefined, undefined, TOOL_CONTEXT)
    expect(observations).toBe(2)
  })

  test('入参非法时先报参数错误，与不可用状态无关', async () => {
    const tool = buildComputerUseReadTextTool({
      now: () => 0,
      pause: async () => undefined,
      observe: async () => {
        throw new VisionUnavailableError('本机 Apple Vision 暂不可用或识别超时')
      },
    })

    await tool.execute('call-1', baseInput, undefined, undefined, TOOL_CONTEXT)
    await expect(tool.execute('call-2', { ...baseInput, pid: 0 }, undefined, undefined, TOOL_CONTEXT)).rejects.toThrow()
  })

  test('成功时把整帧以 JSON 文本交给模型', async () => {
    const tool = buildComputerUseReadTextTool({
      now: () => 0,
      pause: async () => undefined,
      observe: async () => frame([region('确定', 5, 5)]),
    })

    const result = await tool.execute('call-1', baseInput, undefined, undefined, TOOL_CONTEXT)
    const payload = JSON.parse((result.content[0] as { text: string }).text) as { status: string; regions: { text: string }[] }
    expect(result.isError).toBeUndefined()
    expect(payload.status).toBe('ok')
    expect(payload.regions[0]!.text).toBe('确定')
  })
})
