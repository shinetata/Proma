import { describe, expect, test } from 'bun:test'
import { resolveBotCompactionSettings } from './bot-compaction'

describe('Bot 自动压缩设置', () => {
  test('Given 已开启且窗口已知 When 解析 Then 留出 20% 余量', () => {
    expect(resolveBotCompactionSettings(true, 272_000)).toEqual({ enabled: true, reserveTokens: 54_400 })
    expect(resolveBotCompactionSettings(undefined, 1_000_000)).toEqual({ enabled: true, reserveTokens: 200_000 })
  })

  test('Given 显式关闭 When 解析 Then 不启用压缩', () => {
    expect(resolveBotCompactionSettings(false, 272_000)).toEqual({ enabled: false })
  })

  test('Given 窗口缺失或非法 When 解析 Then 关闭而不是猜阈值', () => {
    for (const window of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveBotCompactionSettings(true, window)).toEqual({ enabled: false })
    }
  })
})
