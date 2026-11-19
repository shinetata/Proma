import { describe, expect, test } from 'bun:test'
import {
  getMarqueeMetrics,
  MARQUEE_MIN_DURATION_SECONDS,
  MARQUEE_MIN_SHIFT_PX,
  MARQUEE_PX_PER_SECOND,
} from './marquee-text'

describe('getMarqueeMetrics', () => {
  test('does not scroll when the text fits', () => {
    expect(getMarqueeMetrics(120, 120)).toBeNull()
    expect(getMarqueeMetrics(120, 80)).toBeNull()
  })

  test('ignores sub-pixel overflow', () => {
    expect(getMarqueeMetrics(120, 120 + MARQUEE_MIN_SHIFT_PX)).toBeNull()
    expect(getMarqueeMetrics(120, 120 + MARQUEE_MIN_SHIFT_PX + 0.5)).toMatchObject({
      shift: MARQUEE_MIN_SHIFT_PX + 0.5,
    })
  })

  test('scrolls by the overflow distance at the configured speed', () => {
    // 280px 内容放进 120px 容器 → 160px 位移 → 160/140 ≈ 1.14s
    expect(getMarqueeMetrics(120, 280)).toEqual({
      shift: 160,
      durationSeconds: 160 / MARQUEE_PX_PER_SECOND,
    })
  })

  test('keeps the minimum duration for tiny overflows', () => {
    expect(getMarqueeMetrics(120, 130)?.durationSeconds).toBe(MARQUEE_MIN_DURATION_SECONDS)
  })

  test('caps the duration for extremely long titles', () => {
    expect(getMarqueeMetrics(100, 10_000)?.durationSeconds).toBe(14)
  })

  test('returns null for unusable measurements', () => {
    expect(getMarqueeMetrics(0, 100)).toBeNull()
    expect(getMarqueeMetrics(100, 0)).toBeNull()
    expect(getMarqueeMetrics(Number.NaN, 100)).toBeNull()
    expect(getMarqueeMetrics(Number.POSITIVE_INFINITY, 100)).toBeNull()
  })
})
