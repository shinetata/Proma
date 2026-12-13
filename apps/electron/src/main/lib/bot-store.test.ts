import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BOT_DATA_KINDS, createPromaBotStore } from './bot-store'

const OWNER = 'local'

interface Fixture {
  root: string
  store: ReturnType<typeof createPromaBotStore>
  /** 账号根：<root>/users/<摘要>/bots */
  botsDir: () => string
  cleanup: () => void
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'proma-bot-store-'))
  let next = 0
  const store = createPromaBotStore(() => root, () => (++next).toString(16).padStart(8, '0'))
  return {
    root,
    store,
    // 通过 dirs() 反推账号根，避免测试里再算一遍哈希。
    botsDir: () => join(store.dirs(OWNER, store.list(OWNER)[0]!.id).sessionDir, '..', '..'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** 给 Bot 造一份「用过」的磁盘数据：每类目录里都有文件，并带一个归它的任务。 */
function populate(f: Fixture, botId: string, taskName: string): void {
  const dirs = f.store.dirs(OWNER, botId)
  for (const dir of [dirs.sessionDir, dirs.workDir, dirs.agentDir, f.store.libraryRoot(OWNER, botId)]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'data.txt'), botId)
  }
  const task = join(f.store.taskRoot(OWNER), taskName)
  mkdirSync(task, { recursive: true })
  writeFileSync(join(task, 'task.json'), JSON.stringify({ botId }))
}

describe('Bot 改名与换头像', () => {
  test('Given 已有 Bot When 改名并换头像 Then 持久化，职责与指令不变', () => {
    const f = fixture()
    try {
      const bot = f.store.create(OWNER, { name: '写作', color: 'rose' })
      f.store.updateProfile(OWNER, bot.id, { description: '写周报', instructions: '三段以内' })
      const updated = f.store.updateIdentity(OWNER, bot.id, { name: '周报机器人', color: 'navy', shape: 'star' })
      expect(updated).toMatchObject({ name: '周报机器人', color: 'navy', shape: 'star', description: '写周报', instructions: '三段以内' })
      expect(f.store.get(OWNER, bot.id)).toMatchObject({ name: '周报机器人', color: 'navy', shape: 'star' })
    } finally {
      f.cleanup()
    }
  })

  test('Given 非法颜色、外形或超长名称 When 更新身份 Then 拒绝且原样保留', () => {
    const f = fixture()
    try {
      const bot = f.store.create(OWNER, { name: '写作', color: 'rose' })
      expect(() => f.store.updateIdentity(OWNER, bot.id, { name: '写作', color: 'pink', shape: 'star' })).toThrow('颜色')
      expect(() => f.store.updateIdentity(OWNER, bot.id, { name: '写作', color: 'navy', shape: 'blob' })).toThrow('外形')
      expect(() => f.store.updateIdentity(OWNER, bot.id, { name: 'x'.repeat(200), color: 'navy', shape: 'star' })).toThrow('名称')
      expect(f.store.get(OWNER, bot.id)).toMatchObject({ name: '写作', color: 'rose' })
    } finally {
      f.cleanup()
    }
  })
})

describe('删除 Bot 的磁盘数据', () => {
  test('Given 一个用过的 Bot When 删除 Then 各类目录、任务与档案都清掉，其他 Bot 原样保留', async () => {
    const f = fixture()
    try {
      const doomed = f.store.create(OWNER, { name: '要删的', color: 'rose' })
      const keeper = f.store.create(OWNER, { name: '要留的', color: 'teal' })
      populate(f, doomed.id, 'task_aaaaaaaa')
      populate(f, keeper.id, 'task_bbbbbbbb')

      await f.store.remove(OWNER, doomed.id)

      expect(f.store.list(OWNER).map((bot) => bot.id)).toEqual([keeper.id])
      const bots = join(f.store.dirs(OWNER, keeper.id).sessionDir, '..', '..')
      for (const kind of BOT_DATA_KINDS) expect(existsSync(join(bots, kind, doomed.id))).toBe(false)
      expect(existsSync(join(f.store.taskRoot(OWNER), 'task_aaaaaaaa'))).toBe(false)
      // 另一个 Bot 的数据与任务完全不动。
      expect(readFileSync(join(f.store.dirs(OWNER, keeper.id).sessionDir, 'data.txt'), 'utf8')).toBe(keeper.id)
      expect(readFileSync(join(f.store.libraryRoot(OWNER, keeper.id), 'data.txt'), 'utf8')).toBe(keeper.id)
      expect(existsSync(join(f.store.taskRoot(OWNER), 'task_bbbbbbbb', 'task.json'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('Given 从没产生过数据的新 Bot When 删除 Then 正常删除，不创建任何目录', async () => {
    const f = fixture()
    try {
      const bot = f.store.create(OWNER, { name: '新的', color: 'teal' })
      await f.store.remove(OWNER, bot.id)
      expect(f.store.list(OWNER)).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 删到空列表 When 再次进入 Then 不会重新建出默认 Bot', async () => {
    const f = fixture()
    try {
      const [first] = f.store.ensureDefault(OWNER)
      await f.store.remove(OWNER, first!.id)
      expect(f.store.ensureDefault(OWNER)).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 任务目录里有读不出归属的坏任务和别人的任务 When 删除 Then 只删归属明确的', async () => {
    const f = fixture()
    try {
      const doomed = f.store.create(OWNER, { name: '要删的', color: 'rose' })
      populate(f, doomed.id, 'task_aaaaaaaa')
      const broken = join(f.store.taskRoot(OWNER), 'task_cccccccc')
      mkdirSync(broken, { recursive: true })
      writeFileSync(join(broken, 'task.json'), '{not json')
      const foreign = join(f.store.taskRoot(OWNER), 'task_dddddddd')
      mkdirSync(foreign, { recursive: true })
      writeFileSync(join(foreign, 'task.json'), JSON.stringify({ botId: 'bot_99999999' }))

      await f.store.remove(OWNER, doomed.id)

      expect(existsSync(join(f.store.taskRoot(OWNER), 'task_aaaaaaaa'))).toBe(false)
      expect(existsSync(join(broken, 'task.json'))).toBe(true)
      expect(existsSync(join(foreign, 'task.json'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })

  test('Given 会话目录被换成指向外部的符号链接 When 删除 Then 只删链接，外部文件不受影响', async () => {
    const f = fixture()
    try {
      const doomed = f.store.create(OWNER, { name: '要删的', color: 'rose' })
      const outside = join(f.root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'precious.txt'), 'keep')
      const sessionDir = f.store.dirs(OWNER, doomed.id).sessionDir
      mkdirSync(join(sessionDir, '..'), { recursive: true })
      symlinkSync(outside, sessionDir)

      await f.store.remove(OWNER, doomed.id)

      expect(existsSync(sessionDir)).toBe(false)
      expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('keep')
      expect(f.store.list(OWNER)).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 数据目录的上级被换成普通文件 When 删除 Then 拒绝且档案保留以便重试', async () => {
    const f = fixture()
    try {
      const doomed = f.store.create(OWNER, { name: '要删的', color: 'rose' })
      populate(f, doomed.id, 'task_aaaaaaaa')
      const sessions = join(f.store.dirs(OWNER, doomed.id).sessionDir, '..')
      rmSync(sessions, { recursive: true, force: true })
      writeFileSync(sessions, 'not a directory')

      await expect(f.store.remove(OWNER, doomed.id)).rejects.toThrow('不是普通目录')
      expect(f.store.list(OWNER).map((bot) => bot.id)).toEqual([doomed.id])
    } finally {
      f.cleanup()
    }
  })

  test('Given 不存在的 Bot 或非法 id When 删除 Then 报错且不碰任何目录', async () => {
    const f = fixture()
    try {
      const keeper = f.store.create(OWNER, { name: '要留的', color: 'teal' })
      populate(f, keeper.id, 'task_bbbbbbbb')
      await expect(f.store.remove(OWNER, 'bot_00000000')).rejects.toThrow('找不到这个 Bot')
      await expect(f.store.remove(OWNER, '../../etc')).rejects.toThrow('Bot ID 无效')
      expect(existsSync(join(f.store.libraryRoot(OWNER, keeper.id), 'data.txt'))).toBe(true)
    } finally {
      f.cleanup()
    }
  })
})
