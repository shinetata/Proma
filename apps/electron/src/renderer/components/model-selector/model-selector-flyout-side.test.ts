import { describe, expect, test } from 'bun:test'

import { resolveEffortFlyoutSide } from './ModelSelector'

const BASE = {
  viewportWidth: 1440,
  flyoutWidth: 212,
  gap: 6,
  padding: 12,
}

describe('推理深度浮层方向', () => {
  test('右侧空间足够时向右展开', () => {
    // 1440 - 700 - 12 = 728 >= 218
    expect(resolveEffortFlyoutSide({ ...BASE, anchor: { left: 200, right: 700 } })).toBe('right')
  })

  test('右侧空间不足时翻到左侧', () => {
    // 1440 - 1300 - 12 = 128 < 218，左侧 900 - 12 >= 218
    expect(resolveEffortFlyoutSide({ ...BASE, anchor: { left: 900, right: 1300 } })).toBe('left')
  })

  test('两侧都不够时向下展开', () => {
    // 窄窗口：左右都放不下 218，避免遮住会话正文
    expect(
      resolveEffortFlyoutSide({
        ...BASE,
        viewportWidth: 700,
        anchor: { left: 200, right: 500 },
      }),
    ).toBe('bottom')
  })

  test('拿不到入口行位置时默认向右', () => {
    expect(resolveEffortFlyoutSide({ ...BASE, anchor: null })).toBe('right')
  })

  test('刚好容纳时仍向右（边界含等号）', () => {
    // 1440 - 1222 - 12 = 206? 让 right 使差值正好等于 218
    const right = BASE.viewportWidth - BASE.padding - (BASE.flyoutWidth + BASE.gap)
    expect(resolveEffortFlyoutSide({ ...BASE, anchor: { left: 100, right } })).toBe('right')
  })
})
