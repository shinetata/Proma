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
 * v10 迁移的回归：商业版会把共享的 planning.db 升级到 user_version = 10 并归一化分组色板。
 * 这里用独立 Electron Node 进程复现「库停在 v9」与「库已是 v10」两种真实状态，
 * 覆盖 9 → 10 迁移、v10 直接打开、以及更高版本仍被拒绝三条路径。
 */
test('Given 共享 planning.db 处于 v9 或 v10 When Dev 打开 Then 色板完成归一化且更高版本仍被拒绝', async () => {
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

      // 回退成商业版升级前的样子：schema 停在 v9，日历分组用大写旧色值验证比较不区分大小写。
      const db = new DatabaseSync(databasePath)
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('BEGIN IMMEDIATE')
      db.prepare('UPDATE calendar_groups SET color = ? WHERE id = ?').run('#7C3AED', legacyCalendar.id)
      db.exec('PRAGMA user_version = 9')
      db.exec('COMMIT')
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9)
      db.close()
    } else {
      // 第一次打开会执行 9 → 10；第二次打开验证「库已是 v10」的真实场景不再抛错。
      const todoGroups = manager.listPlanningGroups('todo')
      const calendarGroups = manager.listPlanningGroups('calendar')
      assert.equal(todoGroups.find((group) => group.name === '旧蓝分组').color, '#8dc5ef')
      assert.equal(todoGroups.find((group) => group.name === '自定义分组').color, '#123456')
      assert.equal(calendarGroups.find((group) => group.name === '旧紫分组').color, '#baa3e8')

      const db = new DatabaseSync(databasePath)
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 10)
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

    // 边界：更高版本的库仍必须被拒绝，避免误把未知 schema 当成可用。
    const guardPath = join(home, 'verify-planning-future.ts')
    writeFileSync(guardPath, `
      import assert from 'node:assert/strict'
      import { join } from 'node:path'
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(join(process.env.HOME, '.proma-dev', 'planning.db'))
      db.exec('PRAGMA user_version = 11')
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
