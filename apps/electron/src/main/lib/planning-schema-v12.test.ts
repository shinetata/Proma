import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const managerModulePath = join(import.meta.dir, 'planning-manager.ts')
const repoRoot = dirname(dirname(dirname(dirname(dirname(import.meta.dir)))))
const electronBinary = createRequire(import.meta.url)('electron') as string

/**
 * 共享 planning.db 的 v11 → v12 迁移回归：
 * 旧版 Dev 与商业版共用 v11 库，Bot 创建来源与到期提醒同存在 planning_bot_creators 一张表；
 * 商业版 0.25.x 升到 v12 后把提醒拆到 planning_bot_reminders，并新建只存创建来源的 planning_bot_creators。
 * 这里复现「库停在 v11 且已有 Bot 创建的带提醒数据」，验证升级后两条数据都保留、提醒照常命中。
 */
test('Given 共享 planning.db 是带数据的 v11 形态 When Dev 打开 Then 迁移到 v12 且 Bot 提醒数据保留', async () => {
  const home = mkdtempSync(join(tmpdir(), 'proma-planning-v12-'))
  const sourcePath = join(home, 'verify-planning-v12.ts')
  const outputPath = join(home, 'verify-planning-v12.mjs')
  const source = `
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    import { DatabaseSync } from 'node:sqlite'
    import * as manager from ${JSON.stringify(managerModulePath)}

    const phase = process.argv[2]
    const databasePath = join(process.env.HOME, '.proma-dev', 'planning.db')
    const owner = 'owner-1'
    const bot = 'bot-1'
    const now = 1_800_000_000_000

    if (phase === 'seed') {
      // 先用当前版本建库写入数据，再改回 v11 的旧表形态：提醒字段与创建来源同在一张 planning_bot_creators。
      const todo = manager.createTodo({ title: '交房租', dueAt: now + 5 * 60_000 }, { ownerId: owner, botId: bot })
      const db = new DatabaseSync(databasePath)
      db.exec('PRAGMA foreign_keys = OFF')
      db.exec('BEGIN IMMEDIATE')
      db.exec(\`
        DROP TABLE planning_bot_creators;
        ALTER TABLE planning_bot_reminders RENAME TO planning_bot_creators;
        PRAGMA user_version = 11;
      \`)
      db.exec('COMMIT')
      db.exec('PRAGMA foreign_keys = ON')
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 11)
      const oldRow = db.prepare('SELECT * FROM planning_bot_creators').get()
      assert.equal(oldRow.todo_id, todo.id)
      assert.equal(oldRow.notified_for, null)
      db.close()
    } else {
      // 任意一次 manager 调用都会打开数据库并触发迁移。
      const todos = manager.listTodos()
      assert.equal(todos.length, 1, '旧任务本体必须保留')
      const db = new DatabaseSync(databasePath)
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 12)
      const creatorColumns = db.prepare('PRAGMA table_info(planning_bot_creators)').all().map((column) => column.name)
      assert.ok(!creatorColumns.includes('lead_ms'), 'v12 的 planning_bot_creators 不再带提醒字段')
      assert.ok(!creatorColumns.includes('notified_for'), 'v12 的 planning_bot_creators 不再带通知字段')
      const reminderColumns = db.prepare('PRAGMA table_info(planning_bot_reminders)').all().map((column) => column.name)
      assert.ok(reminderColumns.includes('lead_ms') && reminderColumns.includes('notified_for'), '提醒表必须保留旧字段')
      assert.equal(db.prepare('SELECT count(*) AS n FROM planning_bot_reminders').get().n, 1, '旧提醒记录必须迁到 planning_bot_reminders')
      assert.equal(db.prepare('SELECT count(*) AS n FROM planning_bot_creators').get().n, 1, '旧创建来源必须复制到新的 planning_bot_creators')
      const creatorRow = db.prepare('SELECT * FROM planning_bot_creators').get()
      assert.equal(creatorRow.owner_id, owner)
      assert.equal(creatorRow.bot_id, bot)

      // 迁移后 Bot 到期提醒照常工作：5 分钟后到期，默认提前 10 分钟，现在就该命中一次。
      const due = manager.listDueBotPlanningReminders(owner, now)
      assert.equal(due.length, 1, '迁移后旧数据应命中 Bot 到期提醒')
      assert.equal(due[0].deadline, now + 5 * 60_000)
      const claimed = manager.claimBotPlanningReminder(due[0], now)
      assert.equal(claimed.title, '交房租')
      assert.equal(manager.listDueBotPlanningReminders(owner, now).length, 0, '认领后不重复提醒')
      assert.notEqual(db.prepare('SELECT notified_for FROM planning_bot_reminders').get().notified_for, null, '认领后必须更新 planning_bot_reminders.notified_for')
      db.close()
    }
  `
  writeFileSync(sourcePath, source)

  const runPhase = async (phase: string): Promise<void> => {
    const build = await Bun.build({
      entrypoints: [sourcePath],
      target: 'node',
      format: 'esm',
      external: ['electron', 'node:sqlite'],
    })
    expect(build.success, build.logs.map((log) => log.message).join('\n')).toBe(true)
    const compiledScript = build.outputs[0]
    if (!compiledScript) throw new Error('未生成 planning v12 验证脚本')
    await Bun.write(outputPath, compiledScript)

    const result = spawnSync(electronBinary, [outputPath, phase], {
      cwd: repoRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: home, PROMA_DEV: '1' },
      encoding: 'utf8',
    })
    expect(result.status, `${phase}: ${result.stdout}\n${result.stderr}`).toBe(0)
  }

  try {
    await runPhase('seed')
    await runPhase('verify')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
