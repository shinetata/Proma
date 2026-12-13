import { describe, expect, test } from 'bun:test'
import type { BotChatRow, BotHistoryPage, BotSnapshot } from '../../types/proma-bot'
import { formatBytes, hasOlder, mergeSnapshot, previewOf, prependOlder, replaceWithLatest } from './bot-history'

const BOT = { id: 'bot_00000001', name: 'B', color: 'teal', shape: 'cloud' } as unknown as BotSnapshot['bot']

function rows(from: number, to: number): BotChatRow[] {
  return Array.from({ length: to - from }, (_, i) => ({ kind: 'message' as const, id: `msg_${from + i + 1}`, role: 'user', text: `第 ${from + i + 1} 条` }))
}

function snapshot(start: number, end: number, total = end, generation = 'g1', items = rows(start, end)): BotSnapshot {
  return { bot: BOT, items, page: { start, end, total, generation } }
}

const ids = (value: BotSnapshot) => value.items.map((row) => row.id)

describe('Bot 对话分页：快照合并', () => {
  test('Given 已向上翻过 When 推来同代的新一页 Then 保留更早的消息并接上新消息', () => {
    const loaded = snapshot(0, 120, 120)
    const next = snapshot(20, 125, 125)
    const merged = mergeSnapshot(loaded, next)
    expect(merged.page).toEqual({ start: 0, end: 125, total: 125, generation: 'g1' })
    expect(merged.items).toHaveLength(125)
    expect(ids(merged)[0]).toBe('msg_1')
    expect(ids(merged).at(-1)).toBe('msg_125')
    expect(new Set(ids(merged)).size).toBe(125)
  })

  test('Given 带着乐观插入的本地消息 When 推来快照 Then 本地行被真实行取代，位置仍对得上', () => {
    const loaded = snapshot(0, 100, 100)
    const withLocal: BotSnapshot = { ...loaded, items: [...loaded.items, { kind: 'message', id: 'local_1', role: 'user', text: '正在发' }] }
    const merged = mergeSnapshot(withLocal, snapshot(10, 101, 101))
    expect(merged.items).toHaveLength(101)
    expect(ids(merged).some((id) => id.startsWith('local_'))).toBe(false)
    expect(merged.page?.start).toBe(0)
  })

  test('Given 代号变了、没有分页信息或中间缺一段 When 推来快照 Then 以新快照为准', () => {
    const loaded = snapshot(0, 100, 100)
    expect(mergeSnapshot(loaded, snapshot(20, 120, 120, 'g2'))).toEqual(snapshot(20, 120, 120, 'g2'))
    const legacy: BotSnapshot = { bot: BOT, items: rows(0, 3) }
    expect(mergeSnapshot(loaded, legacy)).toBe(legacy)
    expect(mergeSnapshot(undefined, loaded)).toBe(loaded)
    const gap = snapshot(150, 250, 250)
    expect(mergeSnapshot(loaded, gap)).toBe(gap)
  })

  test('Given 新快照比已加载的窗口起点更早 When 推来 Then 直接用新的', () => {
    const loaded = snapshot(50, 150, 150)
    const next = snapshot(40, 151, 151)
    expect(mergeSnapshot(loaded, next)).toBe(next)
  })
})

describe('Bot 对话分页：向上翻页', () => {
  const older = (start: number, end: number, generation = 'g1', total = 200): BotHistoryPage => ({
    start, end, total, generation, items: rows(start, end),
  })

  test('Given 首尾相接的同代一页 When 接到前面 Then 窗口起点前移、行按序排列', () => {
    const current = snapshot(100, 200, 200)
    const merged = prependOlder(current, older(60, 100))!
    expect(merged.page).toEqual({ start: 60, end: 200, total: 200, generation: 'g1' })
    expect(ids(merged)[0]).toBe('msg_61')
    expect(merged.items).toHaveLength(140)
    expect(hasOlder(merged)).toBe(true)
    expect(hasOlder(prependOlder(merged, older(0, 60))!)).toBe(false)
  })

  test('Given 代号变了、位置对不上或行数与窗口不符 When 接页 Then 返回 null 让调用方重取', () => {
    const current = snapshot(100, 200, 200)
    expect(prependOlder(current, older(60, 100, 'g2'))).toBeNull()
    expect(prependOlder(current, older(60, 90))).toBeNull()
    expect(prependOlder(current, { ...older(60, 100), items: rows(60, 70) })).toBeNull()
    expect(prependOlder({ bot: BOT, items: [] }, older(0, 10))).toBeNull()
  })

  test('Given 需要整体重取 When 替换为最近一页 Then 保留档案、换成新窗口', () => {
    const next = replaceWithLatest(snapshot(0, 100, 100), { ...older(150, 250, 'g9', 250) })
    expect(next.page).toEqual({ start: 150, end: 250, total: 250, generation: 'g9' })
    expect(next.items).toHaveLength(100)
    expect(next.bot).toBe(BOT)
  })
})

describe('Bot 列表辅助', () => {
  test('Given 不同的最后一行 When 取预览 Then 文字、问题与文件各有说法', () => {
    expect(previewOf({ bot: BOT, items: [] })).toBe('开始对话')
    expect(previewOf({ bot: BOT, items: [{ kind: 'message', id: 'msg_1', role: 'assistant', text: '  你好\n世界 ' }] })).toBe('你好 世界')
    expect(previewOf({ bot: BOT, items: [{ kind: 'ask', id: 'msg_1:ask', question: '选哪个？', options: ['甲', '乙'] }] })).toBe('选哪个？')
    const card = { id: 'lib_00000001', name: 'a.png', title: 'a.png', size: 1, mimeType: 'image/png', uri: 'proma-bot://library/local/b/lib_00000001', date: '2026-12-13' }
    expect(previewOf({ bot: BOT, items: [{ kind: 'files', id: 'msg_1:files', items: [card, card] }] })).toBe('发送了 2 个文件')
  })

  test('Given 各种大小 When 格式化 Then 用 B / KB / MB', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(200 * 1024)).toBe('200 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
