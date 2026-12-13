import { describe, expect, test } from 'bun:test'
import type { BotSnapshot } from '../../types/proma-bot'
import { deleteBlockedReason, nextActiveAfterRemoval, validateBotName, withoutBot } from './bot-list'

const bot = (id: string) => ({ bot: { id, name: id, color: 'teal', shape: 'cloud' }, items: [] }) as unknown as BotSnapshot

describe('Bot 列表：删除', () => {
  test('Given Bot 正在跑 When 判断能否删除 Then 给出原因；空闲或别的 Bot 在跑时可以删', () => {
    expect(deleteBlockedReason('bot_a', ['bot_a'])).toContain('还有对话或任务在进行')
    expect(deleteBlockedReason('bot_a', ['bot_b'])).toBeNull()
    expect(deleteBlockedReason('bot_a', [])).toBeNull()
  })

  test('Given 删的是当前 Bot When 选下一个 Then 取原位置的下一个，到末尾取上一个，删光为空', () => {
    const ids = ['a', 'b', 'c']
    expect(nextActiveAfterRemoval(ids, 'a', 'a')).toBe('b')
    expect(nextActiveAfterRemoval(ids, 'b', 'b')).toBe('c')
    expect(nextActiveAfterRemoval(ids, 'c', 'c')).toBe('b')
    expect(nextActiveAfterRemoval(['a'], 'a', 'a')).toBeNull()
  })

  test('Given 删的不是当前 Bot 或没有选中 When 选下一个 Then 保持不变', () => {
    expect(nextActiveAfterRemoval(['a', 'b', 'c'], 'a', 'c')).toBe('a')
    expect(nextActiveAfterRemoval(['a', 'b'], null, 'a')).toBeNull()
  })

  test('Given 删除成功 When 更新列表与排序 Then 只去掉那一个', () => {
    const next = withoutBot([bot('a'), bot('b')], ['b', 'a', 'x'], 'a')
    expect(next.bots.map((item) => item.bot.id)).toEqual(['b'])
    expect(next.order).toEqual(['b', 'x'])
  })
})

describe('Bot 列表：改名校验', () => {
  test('Given 空白、超长或正常名称 When 校验 Then 给出对应提示', () => {
    expect(validateBotName('   ', 20)).toBe('名称不能为空。')
    expect(validateBotName('x'.repeat(21), 20)).toBe('名称不能超过 20 字。')
    expect(validateBotName('  周报  ', 20)).toBeNull()
  })
})
