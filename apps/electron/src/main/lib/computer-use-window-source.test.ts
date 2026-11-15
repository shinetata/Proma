import { expect, test } from 'bun:test'
import { findComputerUseWindowSource } from './computer-use-window-source'

function source(id: string): Electron.DesktopCapturerSource {
  return { id, name: id } as Electron.DesktopCapturerSource
}

test('按 window_id 精确匹配窗口 source', () => {
  const sources = [source('window:11:0'), source('window:7:1'), source('window:42:0')]

  expect(findComputerUseWindowSource(sources, 7)?.id).toBe('window:7:1')
  expect(findComputerUseWindowSource(sources, 42)?.id).toBe('window:42:0')
  expect(findComputerUseWindowSource(sources, 8)).toBeUndefined()
})

test('忽略非窗口 source 与非 0/1 的 display 下标', () => {
  const sources = [source('screen:7:0'), source('window:7:2'), source('7'), source('window:7'), source('window::0')]

  expect(findComputerUseWindowSource(sources, 7)).toBeUndefined()
})

test('数字比较而非字符串比较', () => {
  // 驱动返回的 window_id 是数字，source id 里可能带前导零。
  expect(findComputerUseWindowSource([source('window:007:0')], 7)?.id).toBe('window:007:0')
  expect(findComputerUseWindowSource([source('window:70:0')], 7)).toBeUndefined()
})

test('空枚举结果返回 undefined', () => {
  expect(findComputerUseWindowSource([], 1)).toBeUndefined()
})
