import { describe, expect, test } from 'bun:test'
import {
  PREVIEW_DEFAULT_WIDTH,
  PREVIEW_MAX_WIDTH,
  PREVIEW_MIN_WIDTH,
  clampPreviewPosition,
  computeResizedPreviewWidth,
  normalizePreviewLayout,
} from '../floating-preview-layout'

const VIEWPORT = { width: 1200, height: 900 }

describe('normalizePreviewLayout', () => {
  test('持久化为空时回落到默认宽度与无位置', () => {
    expect(normalizePreviewLayout(undefined, 'browser')).toEqual({ width: PREVIEW_DEFAULT_WIDTH, position: null })
    expect(normalizePreviewLayout(null, 'browser')).toEqual({ width: PREVIEW_DEFAULT_WIDTH, position: null })
    expect(normalizePreviewLayout({}, 'browser')).toEqual({ width: PREVIEW_DEFAULT_WIDTH, position: null })
  })

  test('该 kind 的值不是对象时回落到默认值', () => {
    expect(normalizePreviewLayout({ browser: 'oops' }, 'browser')).toEqual({
      width: PREVIEW_DEFAULT_WIDTH,
      position: null,
    })
    expect(normalizePreviewLayout({ browser: 42 }, 'browser')).toEqual({
      width: PREVIEW_DEFAULT_WIDTH,
      position: null,
    })
  })

  test('宽度只按 kind 取，不串到其他浮层', () => {
    const stored = { browser: { width: 400, position: { x: 10, y: 20 } } }
    expect(normalizePreviewLayout(stored, 'browser')).toEqual({ width: 400, position: { x: 10, y: 20 } })
    expect(normalizePreviewLayout(stored, 'terminal')).toEqual({ width: PREVIEW_DEFAULT_WIDTH, position: null })
  })

  test('超大宽度夹到上限，非法宽度回落默认', () => {
    expect(normalizePreviewLayout({ browser: { width: 9999 } }, 'browser').width).toBe(PREVIEW_MAX_WIDTH)
    for (const invalid of ['400', 0, -100, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      expect(normalizePreviewLayout({ browser: { width: invalid } }, 'browser').width).toBe(PREVIEW_DEFAULT_WIDTH)
    }
  })

  test('位置任一轴非法就整体丢弃，负坐标夹到 0', () => {
    expect(normalizePreviewLayout({ browser: { position: 'nope' } }, 'browser').position).toBeNull()
    expect(normalizePreviewLayout({ browser: { position: { x: 5 } } }, 'browser').position).toBeNull()
    expect(normalizePreviewLayout({ browser: { position: { x: Number.NaN, y: 5 } } }, 'browser').position).toBeNull()
    expect(normalizePreviewLayout({ browser: { position: { x: 5, y: '6' } } }, 'browser').position).toBeNull()
    expect(normalizePreviewLayout({ browser: { position: { x: -30, y: -40 } } }, 'browser').position).toEqual({
      x: 0,
      y: 0,
    })
  })

  test('正常位置原样保留', () => {
    expect(normalizePreviewLayout({ 'computer-use': { width: 300, position: { x: 12, y: 34 } } }, 'computer-use'))
      .toEqual({ width: 300, position: { x: 12, y: 34 } })
  })
})

describe('clampPreviewPosition', () => {
  const size = { width: 320, height: 200 }

  test('视口内保持不变', () => {
    expect(clampPreviewPosition({ x: 100, y: 100 }, size, VIEWPORT)).toEqual({ x: 100, y: 100 })
  })

  test('超出右下时贴边', () => {
    expect(clampPreviewPosition({ x: 1150, y: 880 }, size, VIEWPORT)).toEqual({ x: 880, y: 700 })
  })

  test('负坐标夹到 0', () => {
    expect(clampPreviewPosition({ x: -50, y: -20 }, size, VIEWPORT)).toEqual({ x: 0, y: 0 })
  })

  test('卡片比视口还大时退化为 0，不产生负坐标', () => {
    expect(clampPreviewPosition({ x: 50, y: 50 }, { width: 2000, height: 2000 }, VIEWPORT)).toEqual({ x: 0, y: 0 })
  })
})

describe('computeResizedPreviewWidth', () => {
  const anchor = { width: 320, height: 200, right: 1000, bottom: 800 }

  test('目标宽度在范围内时精确等于目标宽度', () => {
    expect(computeResizedPreviewWidth(anchor, 400, VIEWPORT)).toEqual({ x: 600, y: 550, width: 400 })
  })

  test('右下角固定：x + width 与 y + width * ratio 保持锚点值', () => {
    const ratio = anchor.height / anchor.width
    for (const desired of [250, 300, 400, 550]) {
      const result = computeResizedPreviewWidth(anchor, desired, VIEWPORT)
      expect(result.x + result.width).toBeCloseTo(anchor.right, 5)
      expect(result.y + result.width * ratio).toBeCloseTo(anchor.bottom, 5)
    }
  })

  test('超过最大宽度时夹到上限，右下角仍然固定', () => {
    const result = computeResizedPreviewWidth(anchor, 900, VIEWPORT)
    expect(result.width).toBe(PREVIEW_MAX_WIDTH)
    expect(result.x).toBe(anchor.right - PREVIEW_MAX_WIDTH)
  })

  test('低于最小宽度时夹到下限', () => {
    expect(computeResizedPreviewWidth(anchor, 100, VIEWPORT).width).toBe(PREVIEW_MIN_WIDTH)
  })

  test('高宽比很大时由 70vh 反推宽度上限', () => {
    // ratio = 2：可用高度 min(bottom-12, 900*0.7)=630，折算宽度 315
    const tall = { width: 200, height: 400, right: 1000, bottom: 890 }
    expect(computeResizedPreviewWidth(tall, 500, VIEWPORT).width).toBeCloseTo(315, 5)
  })

  test('锚点超出视口时先夹到视口留边内', () => {
    const offscreen = { width: 320, height: 200, right: 5000, bottom: 5000 }
    const result = computeResizedPreviewWidth(offscreen, 400, VIEWPORT)
    expect(result.width).toBe(400)
    expect(result.x + result.width).toBe(VIEWPORT.width - 12)
    expect(result.y + result.width * (200 / 320)).toBe(VIEWPORT.height - 12)
  })

  test('可用空间小于最小宽度时以可用空间为准，不越界', () => {
    // 视口只有 260 宽：减去两侧留边后只剩 212，已经低于 PREVIEW_MIN_WIDTH
    const narrowViewport = { width: 260, height: 400 }
    const result = computeResizedPreviewWidth(
      { width: 200, height: 200, right: 260, bottom: 400 },
      400,
      narrowViewport,
    )
    expect(result.width).toBe(212)
    expect(result.width).toBeLessThan(PREVIEW_MIN_WIDTH)
    expect(result.x).toBeGreaterThanOrEqual(0)
    expect(result.y).toBeGreaterThanOrEqual(0)
  })

  test('退化锚点不产生 NaN 或负坐标', () => {
    const result = computeResizedPreviewWidth({ width: 0, height: 0, right: 20, bottom: 20 }, 320, VIEWPORT)
    expect(Number.isFinite(result.width)).toBe(true)
    expect(Number.isFinite(result.x)).toBe(true)
    expect(Number.isFinite(result.y)).toBe(true)
    expect(result.x).toBeGreaterThanOrEqual(0)
    expect(result.y).toBeGreaterThanOrEqual(0)
  })

  test('宽高比变化后仍满足右下角固定', () => {
    for (const ratio of [0.5, 0.875, 1.5]) {
      const source = { width: 400, height: 400 * ratio, right: 900, bottom: 850 }
      const result = computeResizedPreviewWidth(source, 420, VIEWPORT)
      expect(result.x + result.width).toBeCloseTo(900, 5)
      expect(result.y + result.width * ratio).toBeCloseTo(850, 5)
    }
  })
})
