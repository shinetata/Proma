import { describe, expect, test } from 'bun:test'
import {
  PREVIEW_FINISHED_DISMISS_DELAY_MS,
  resolveBadgeAction,
  resolvePreviewPhase,
} from '../preview-activity'

describe('resolvePreviewPhase', () => {
  test('没有任何 run 标记时是 idle', () => {
    expect(resolvePreviewPhase(undefined, undefined)).toBe('idle')
    expect(resolvePreviewPhase({ running: false }, { running: false })).toBe('idle')
  })

  test('同 runGeneration 时按流状态判定，runGeneration 优先于 startedAt', () => {
    // startedAt 不同但代际相同（理论上不该出现）：代际优先，仍算同一轮
    const activity = { startedAt: 100, runGeneration: 7, running: true }
    expect(resolvePreviewPhase(activity, { running: true, startedAt: 999, runGeneration: 7 })).toBe('running')
    // 代际不同则视为上一轮，哪怕 startedAt 相同
    expect(resolvePreviewPhase(activity, { running: true, startedAt: 100, runGeneration: 8 })).toBe('finished')
  })

  test('没有代际时退回 startedAt 比较', () => {
    expect(resolvePreviewPhase({ startedAt: 100, running: true }, { running: true, startedAt: 100 })).toBe('running')
    expect(resolvePreviewPhase({ startedAt: 100, running: true }, { running: true, startedAt: 101 })).toBe('finished')
  })

  test('同一轮里后台等待也算在跑', () => {
    const activity = { startedAt: 1, running: true }
    expect(resolvePreviewPhase(activity, { running: false, backgroundWaiting: true, startedAt: 1 })).toBe('running')
    expect(resolvePreviewPhase(activity, { running: false, startedAt: 1 })).toBe('finished')
  })

  test('流状态缺失说明会话已不在流里，按完成处理', () => {
    expect(resolvePreviewPhase({ startedAt: 1, running: true }, undefined)).toBe('finished')
  })
})

describe('resolveBadgeAction', () => {
  test('running 阶段只做跟踪', () => {
    expect(resolveBadgeAction('running', true, false)).toBe('track')
    expect(resolveBadgeAction('running', false, true)).toBe('none')
  })

  test('idle 阶段不动', () => {
    expect(resolveBadgeAction('idle', true, true)).toBe('none')
  })

  test('finished 阶段：看过才播动画，否则直接收起', () => {
    expect(resolveBadgeAction('finished', true, true)).toBe('animate')
    expect(resolveBadgeAction('finished', true, false)).toBe('retire')
    expect(resolveBadgeAction('finished', false, true)).toBe('retire')
  })
})

describe('PREVIEW_FINISHED_DISMISS_DELAY_MS', () => {
  test('与商业版一致', () => {
    expect(PREVIEW_FINISHED_DISMISS_DELAY_MS).toBe(900)
  })
})
