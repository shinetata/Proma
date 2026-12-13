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
 * Bot 到期提醒的回归：创建时记录来源，窗口到了才命中，认领后不重复，
 * 改期按新时间重算，完成或放弃的清单不再提醒。
 */
test('Given Bot 创建的清单与日程 When 扫描到期 Then 只在窗口内提醒一次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'proma-bot-reminder-'))
  const sourcePath = join(home, 'verify-bot-reminder.ts')
  const outputPath = join(home, 'verify-bot-reminder.mjs')
  const source = `
    import assert from 'node:assert/strict'
    import * as manager from ${JSON.stringify(managerModulePath)}

    const owner = 'owner-1'
    const bot = 'bot-1'
    const now = Date.now()
    const creator = { ownerId: owner, botId: bot }

    // 默认提前 10 分钟：5 分钟后到期，现在就该命中。
    const dueSoon = manager.createTodo({ title: '交房租', dueAt: now + 5 * 60_000 }, creator)
    manager.createTodo({ title: '下周整理', dueAt: now + 7 * 86_400_000 }, creator)
    const meeting = manager.createCalendarEvent({ title: '站会', startAt: now + 3 * 3_600_000 }, creator)

    let due = manager.listDueBotPlanningReminders(owner, now)
    assert.deepEqual(due.map((item) => item.targetId), [dueSoon.id], '两小时后的日程还不到窗口')
    assert.equal(manager.listDueBotPlanningReminders('other-owner', now).length, 0, '别的账号看不到')

    const todoDue = due.find((item) => item.targetId === dueSoon.id)
    const claimed = manager.claimBotPlanningReminder(todoDue, now)
    assert.equal(claimed.title, '交房租')
    assert.equal(manager.listDueBotPlanningReminders(owner, now).length, 0, '认领后不重复提醒')
    assert.ok(meeting.id, '日程本体仍保留')

    // 已完成的清单即使还在窗口内也不再提醒。
    const done = manager.createTodo({ title: '早课', dueAt: now + 5 * 60_000 }, creator)
    manager.updateTodo({ id: done.id, status: 'completed', expectedUpdatedAt: done.updatedAt })
    assert.equal(manager.listDueBotPlanningReminders(owner, now).filter((item) => item.targetId === done.id).length, 0)
  `
  writeFileSync(sourcePath, source)
  const build = await Bun.build({
    entrypoints: [sourcePath],
    target: 'node',
    format: 'esm',
    external: ['electron', 'node:sqlite'],
  })
  expect(build.success, build.logs.map((log) => log.message).join('\n')).toBe(true)
  const compiled = build.outputs[0]
  if (!compiled) throw new Error('未生成 Bot 提醒验证脚本')
  await Bun.write(outputPath, compiled)
  try {
    const result = spawnSync(electronBinary, [outputPath], {
      cwd: repoRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: home, PROMA_DEV: '1' },
      encoding: 'utf8',
    })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
