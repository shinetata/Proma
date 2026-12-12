import { describe, expect, test } from 'bun:test'
import { appendEntry, foldBoard, makeEntry, parseBoard, renderBoardForAgent, renderBoardForMain } from './board'
import { describeTaskActivity } from './activity'
import { dueTimeAlert } from './schedule'
import type { BotTask } from './task'

const NOW = '2026-12-10T08:00:00.000Z'
const AT = '2026-12-10T08:01:00.000Z'

function task(overrides: Partial<BotTask> = {}): BotTask {
  return {
    id: 'task_0000abcd',
    botId: 'bot_0000abcd',
    goal: '对比三家价格',
    acceptance: '',
    brief: 'ready',
    status: 'running',
    createdAt: NOW,
    updatedAt: NOW,
    steps: [
      { id: 'step_0', title: '查官方价格', status: 'ongoing', dependsOn: [] },
      { id: 'step_1', title: '整理对比表', status: 'todo', dependsOn: ['step_0'] },
    ],
    subagents: [],
    interventions: 0,
    ...overrides,
  }
}

describe('任务板', () => {
  test('折叠出最新计划、成员、发现与进度，阻塞可被解除', () => {
    const entries = [
      makeEntry('plan', 'organizer', { steps: task().steps }, AT),
      makeEntry('member', 'system', { agentId: 'sub_0000abcd', label: '查价员', status: 'running', stepId: 'step_0' }, AT),
      makeEntry('finding', 'sub_0000abcd', { agentId: 'sub_0000abcd', text: 'A 家 99 元' }, AT),
      makeEntry('blocker', 'sub_0000abcd', { agentId: 'sub_0000abcd', text: 'B 家要登录' }, AT),
      makeEntry('blocker', 'sub_0000abcd', { agentId: 'sub_0000abcd', text: 'B 家要登录', resolved: true }, AT),
      makeEntry('progress', 'pacer', { percent: 40, note: '查了两家' }, AT),
    ]

    const view = foldBoard(entries)
    expect(view.plan).toHaveLength(2)
    expect(view.members[0]?.label).toBe('查价员')
    expect(view.findings).toHaveLength(1)
    expect(view.blockers).toHaveLength(0)
    expect(view.progress?.percent).toBe(40)

    const forMain = renderBoardForMain(view, { goal: '对比三家价格' })
    expect(forMain).toContain('进度：40%')
    expect(forMain).toContain('查价员')
    expect(renderBoardForAgent(view)).toContain('[plan]')
  })

  test('JSONL 坏一行直接报错，不猜内容', () => {
    expect(() => parseBoard('{"kind":"plan"')).toThrow('任务板有一行不是合法 JSON')
    const line = appendEntry(makeEntry('decision', 'organizer', { text: '先查官方渠道' }, AT))
    expect(parseBoard(line)[0]?.kind).toBe('decision')
  })
})

describe('活动播报', () => {
  test('逐步推进时给出第几步，收尾时给收尾文案', () => {
    const first = describeTaskActivity(task())
    expect(first.phase).toBe('planning')

    const running = describeTaskActivity(task({
      subagents: [{
        id: 'sub_0000abcd',
        label: '查价员',
        stepId: 'step_0',
        status: 'running',
        startedAt: NOW,
      }],
    }))
    expect(running.line).toContain('第 1/2 步')

    const finishing = describeTaskActivity(task({
      steps: task().steps.map((step) => ({ ...step, status: 'done' as const })),
    }))
    expect(finishing.phase).toBe('finishing')

    const waiting = describeTaskActivity(task({ status: 'waiting' }))
    expect(waiting.line).toBe('停下来等你定一件事')
  })

  test('步骤变了之后，旧的 forUser 不再显示', () => {
    const stale = describeTaskActivity(task({
      forUser: { text: '正在查 A 家', by: 'organizer', stepsKey: 'step_0:todo|step_1:todo', at: NOW },
    }))
    expect(stale.line).not.toBe('正在查 A 家')
  })
})

describe('时间提醒', () => {
  test('截止已过只提醒一次', () => {
    const due = task({ deadline: '2026-12-10T08:00:00.000Z' })
    const alert = dueTimeAlert(due, { now: new Date('2026-12-10T09:00:00.000Z') })
    expect(alert?.kind).toBe('deadline')

    const marked = { ...due, timeAlerts: [alert!.key] }
    expect(dueTimeAlert(marked, { now: new Date('2026-12-10T09:30:00.000Z') })).toBeUndefined()
  })

  test('步骤都结束的任务不再提醒', () => {
    const settled = task({
      deadline: '2026-12-10T08:00:00.000Z',
      steps: task().steps.map((step) => ({ ...step, status: 'done' as const })),
    })
    expect(dueTimeAlert(settled, { now: new Date('2026-12-10T09:00:00.000Z') })).toBeUndefined()
  })
})
