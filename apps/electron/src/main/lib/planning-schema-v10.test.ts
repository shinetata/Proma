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
 * 共享 planning.db 的迁移回归：
 * 商业版会把库升到 v10（色板归一化）、v11（todos 增加 abandoned、新增 Bot 创建来源表）
 * 与 v12（Bot 创建来源与到期提醒拆表）。
 * 这里用独立 Electron Node 进程复现「库停在 v9 且 todos 还是 v10 形态」的真实状态，
 * 覆盖 9 → 12 迁移、v12 直接打开、以及更高版本仍被拒绝三条路径。
 */
test('Given 共享 planning.db 处于 v9/v10 形态 When Dev 打开 Then 迁移到 v12 且更高版本仍被拒绝', async () => {
  const home = mkdtempSync(join(tmpdir(), 'proma-planning-v10-'))
  const sourcePath = join(home, 'verify-planning-v10.ts')
  const outputPath = join(home, 'verify-planning-v10.mjs')
  const source = `
    import assert from 'node:assert/strict'
    import { mkdirSync } from 'node:fs'
    import { join } from 'node:path'
    import { DatabaseSync } from 'node:sqlite'
    import * as manager from ${JSON.stringify(managerModulePath)}

    const phase = process.argv[2]
    const configDir = join(process.env.HOME, '.proma-dev')
    const databasePath = join(configDir, 'planning.db')

    if (phase === 'seed') {
      mkdirSync(configDir, { recursive: true })
      const legacyTodo = manager.createPlanningGroup({ scope: 'todo', name: '旧蓝分组', color: '#2563eb' })
      const legacyCalendar = manager.createPlanningGroup({ scope: 'calendar', name: '旧紫分组', color: '#7c3aed' })
      manager.createPlanningGroup({ scope: 'todo', name: '自定义分组', color: '#123456' })
      const tag = manager.createPlanningTag({ name: '重要' })
      const todo = manager.createTodo({ title: '带标签的旧任务', priority: 'medium', tagIds: [tag.id] })
      manager.createCalendarEvent({ title: '关联日程', startAt: Date.now() + 3_600_000, todoId: todo.id })

      const db = new DatabaseSync(databasePath)
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA foreign_keys = OFF')
      db.exec('BEGIN IMMEDIATE')
      db.prepare('UPDATE calendar_groups SET color = ? WHERE id = ?').run('#7C3AED', legacyCalendar.id)
      // 还原成商业版 v10 形态：去掉 v11/v12 才有的 Bot 表，todos 的 status 只接受 open/completed，且没有 v11 的索引重建。
      db.exec(\`
        DROP TABLE IF EXISTS planning_bot_reminders;
        DROP TABLE IF EXISTS planning_bot_creators;
        CREATE TABLE todos_v10 (
          id TEXT PRIMARY KEY, title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 500), notes TEXT,
          status TEXT NOT NULL CHECK(status IN ('open', 'completed')), priority TEXT NOT NULL CHECK(priority IN ('low', 'medium', 'high')),
          due_at INTEGER, group_id TEXT REFERENCES planning_groups(id) ON DELETE SET NULL, workspace_id TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, native_connection_id TEXT
        );
        INSERT INTO todos_v10 SELECT id, title, notes, status, priority, due_at, group_id, workspace_id, created_at, updated_at, completed_at, native_connection_id FROM todos;
        DROP TABLE todos;
        ALTER TABLE todos_v10 RENAME TO todos;
        CREATE INDEX todos_status_due_at_idx ON todos(status, due_at);
        CREATE INDEX todos_group_id_idx ON todos(group_id);
        CREATE INDEX todos_native_connection_idx ON todos(native_connection_id);
        PRAGMA user_version = 9;
      \`)
      db.exec('COMMIT')
      db.exec('PRAGMA foreign_keys = ON')
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9)
      assert.equal(db.prepare('SELECT count(*) AS n FROM todo_tags').get().n, 1)
      db.close()
    } else {
      // 第一次打开执行 9 → 12；第二次打开验证「库已是 v12」的真实场景不再抛错、也不重建表。
      const todoGroups = manager.listPlanningGroups('todo')
      const calendarGroups = manager.listPlanningGroups('calendar')
      assert.equal(todoGroups.find((group) => group.name === '旧蓝分组').color, '#8dc5ef')
      assert.equal(todoGroups.find((group) => group.name === '自定义分组').color, '#123456')
      assert.equal(calendarGroups.find((group) => group.name === '旧紫分组').color, '#baa3e8')

      const todos = manager.listTodos()
      const todo = todos.find((item) => item.title === '带标签的旧任务')
      assert.ok(todo, '迁移后旧任务必须保留')
      assert.deepEqual(todo.tags.map((tag) => tag.name), ['重要'])
      // 重建 todos 时若外键未关闭，todo_tags 会被级联删除、日程的 todo_id 会被置空。
      assert.equal(manager.listCalendarEvents()[0].todoId, todo.id)

      const db = new DatabaseSync(databasePath)
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 12)
      assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='planning_bot_creators'").get(), 'v12 必须保留 Bot 创建来源表')
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='planning_bot_reminders'").get(), 'v12 必须建出 Bot 到期提醒表')
      const creatorColumns = db.prepare("PRAGMA table_info(planning_bot_creators)").all().map((column) => column.name)
      assert.ok(!creatorColumns.includes('lead_ms'), 'v12 的 planning_bot_creators 只记录创建来源，不再带 lead_ms')
      // v11 放开 abandoned，商业版 Bot 放弃的清单项才能存进同一份库。
      db.prepare("INSERT INTO todos (id,title,notes,status,priority,created_at,updated_at) VALUES ('abandoned-probe','已放弃样本',NULL,'abandoned','medium',1,1)").run()
      db.prepare("DELETE FROM todos WHERE id='abandoned-probe'").run()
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
    if (!compiledScript) throw new Error('未生成 planning v10 验证脚本')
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
    await runPhase('verify')

    // 边界：更高版本（v13）的库仍必须被拒绝，避免误把未知 schema 当成可用。
    const guardPath = join(home, 'verify-planning-future.ts')
    writeFileSync(guardPath, `
      import assert from 'node:assert/strict'
      import { join } from 'node:path'
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(join(process.env.HOME, '.proma-dev', 'planning.db'))
      db.exec('PRAGMA user_version = 13')
      db.close()
    `)
    const guardBuild = await Bun.build({
      entrypoints: [guardPath],
      target: 'node',
      format: 'esm',
      external: ['electron', 'node:sqlite'],
    })
    expect(guardBuild.success, guardBuild.logs.map((log) => log.message).join('\n')).toBe(true)
    const guardCompiled = guardBuild.outputs[0]
    if (!guardCompiled) throw new Error('未生成版本守卫脚本')
    await Bun.write(join(home, 'verify-planning-future.mjs'), guardCompiled)
    const guardSeed = spawnSync(electronBinary, [join(home, 'verify-planning-future.mjs')], {
      cwd: repoRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: home, PROMA_DEV: '1' },
      encoding: 'utf8',
    })
    expect(guardSeed.status, `${guardSeed.stdout}\n${guardSeed.stderr}`).toBe(0)

    const rejected = spawnSync(electronBinary, [outputPath, 'verify'], {
      cwd: repoRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: home, PROMA_DEV: '1' },
      encoding: 'utf8',
    })
    expect(rejected.status).not.toBe(0)
    expect(`${rejected.stdout}${rejected.stderr}`).toContain('任务/日程数据版本高于当前 Proma')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
