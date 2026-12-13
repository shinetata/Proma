import { describe, expect, test } from 'bun:test'
import { createBotCatalog, type BotCatalogStorage } from './catalog'

function memoryStorage(initial: Record<string, string> = {}): BotCatalogStorage & { data: Record<string, string> } {
  const data = { ...initial }
  return {
    data,
    read: (owner) => data[owner] ?? null,
    write: (owner, text) => {
      data[owner] = text
    },
  }
}

const FIXED = (): string => 'deadbeef'

describe('Bot 档案目录', () => {
  test('首次进入只创建一个默认 Bot，重复调用不写盘', () => {
    const storage = memoryStorage()
    const catalog = createBotCatalog(storage, FIXED)

    const first = catalog.ensureDefault('local')
    expect(first).toHaveLength(1)
    expect(first[0]?.name).toBe('Proma Bot')
    expect(first[0]?.id).toBe('bot_deadbeef')

    const writes = storage.data['local']
    catalog.ensureDefault('local')
    expect(storage.data['local']).toBe(writes)
    expect(catalog.list('local')).toHaveLength(1)
  })

  test('新建时校验名称与颜色，合法输入落到列表里', () => {
    const catalog = createBotCatalog(memoryStorage(), FIXED)
    expect(() => catalog.create('local', { name: '', color: 'teal' })).toThrow()
    expect(() => catalog.create('local', { name: '调研助手', color: 'pink' })).toThrow()

    const bot = catalog.create('local', { name: '调研助手', color: 'teal' })
    expect(bot.name).toBe('调研助手')
    expect(bot.shape).toBe('cloud')
    expect(catalog.get('local', bot.id).name).toBe('调研助手')
  })

  test('档案与身份分开更新，互不覆盖', () => {
    const catalog = createBotCatalog(memoryStorage(), FIXED)
    const bot = catalog.create('local', { name: '写作', color: 'rose' })

    catalog.updateProfile('local', bot.id, { description: '写周报', instructions: '三段以内' })
    const renamed = catalog.updateIdentity('local', bot.id, { name: '周报机器人', color: 'navy', shape: 'star' })

    expect(renamed.name).toBe('周报机器人')
    expect(renamed.shape).toBe('star')
    expect(renamed.description).toBe('写周报')
    expect(renamed.instructions).toBe('三段以内')
  })

  test('删除档案只去掉那一个 Bot，删到空列表也不重建默认 Bot', () => {
    let next = 0
    const catalog = createBotCatalog(memoryStorage(), () => ['aaaaaaaa', 'bbbbbbbb'][next++] ?? 'cccccccc')
    const [first] = catalog.ensureDefault('local')
    const second = catalog.create('local', { name: '写作', color: 'rose' })

    catalog.remove('local', first!.id)
    expect(catalog.list('local').map((bot) => bot.id)).toEqual([second.id])
    expect(() => catalog.get('local', first!.id)).toThrow('找不到这个 Bot')

    catalog.remove('local', second.id)
    expect(catalog.list('local')).toEqual([])
    expect(catalog.ensureDefault('local')).toEqual([])
  })

  test('删除不存在的 Bot 报错且不写盘', () => {
    const storage = memoryStorage()
    const catalog = createBotCatalog(storage, FIXED)
    catalog.ensureDefault('local')
    const before = storage.data['local']
    expect(() => catalog.remove('local', 'bot_00000000')).toThrow('找不到这个 Bot')
    expect(storage.data['local']).toBe(before)
  })

  test('目录属于别的账号时拒绝读取，不覆盖已有数据', () => {
    const storage = memoryStorage()
    const catalog = createBotCatalog(storage, FIXED)
    catalog.ensureDefault('local')

    const foreign = createBotCatalog(memoryStorage({ local: storage.data['local']!.replace('"ownerId": "local"', '"ownerId": "someone"') }), FIXED)
    expect(() => foreign.list('local')).toThrow('Bot 目录与当前账号不匹配')
  })

  test('坏掉的目录文件不会静默修复', () => {
    const catalog = createBotCatalog(memoryStorage({ local: '{not json' }), FIXED)
    expect(() => catalog.list('local')).toThrow('Bot 目录与当前账号不匹配')
  })
})
