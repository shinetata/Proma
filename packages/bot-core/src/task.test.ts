import { describe, expect, test } from 'bun:test'
import {
  addInquiry,
  allStepsSettled,
  moveTask,
  parseTask,
  progressFromSteps,
  queueReport,
  reopenTask,
  settleInquiry,
  type BotTask,
} from './task'

const NOW = '2026-12-10T08:00:00.000Z'

function baseTask(overrides: Partial<BotTask> = {}): BotTask {
  return {
    id: 'task_0000abcd',
    botId: 'bot_0000abcd',
    goal: '核对 SQLite 最新版本',
    acceptance: '',
    brief: 'ready',
    status: 'queued',
    createdAt: NOW,
    updatedAt: NOW,
    steps: [{ id: 'step_0', title: '查官网', status: 'todo', dependsOn: [] }],
    subagents: [],
    interventions: 0,
    ...overrides,
  }
}

describe('任务状态', () => {
  test('非法迁移被拒绝，合法迁移带更新时间', () => {
    const task = baseTask()
    const running = moveTask(task, 'running', NOW)
    expect(running.status).toBe('running')
    expect(() => moveTask(running, 'queued', NOW)).toThrow('任务状态不能从 running 变为 queued')
  })

  test('停掉的任务不能重开；交付过的可以', () => {
    const stopped = baseTask({ status: 'stopped' })
    expect(() => reopenTask(stopped, NOW)).toThrow()

    const done = moveTask(baseTask({ status: 'running' }), 'done', NOW)
    const reopened = reopenTask(done, NOW)
    expect(reopened.status).toBe('running')
    expect(reopened.interventionLimit).toBe(5)
  })

  test('步骤进度按完成与进行中各算一半', () => {
    expect(progressFromSteps([])).toBe(0)
    expect(progressFromSteps([
      { id: 'step_0', title: 'a', status: 'done', dependsOn: [] },
      { id: 'step_1', title: 'b', status: 'ongoing', dependsOn: [] },
      { id: 'step_2', title: 'c', status: 'todo', dependsOn: [] },
      { id: 'step_3', title: 'd', status: 'failed', dependsOn: [] },
    ])).toBe(38)
    expect(allStepsSettled([
      { id: 'step_0', title: 'a', status: 'done', dependsOn: [] },
      { id: 'step_1', title: 'b', status: 'failed', dependsOn: [] },
    ])).toBe(true)
  })

  test('落盘校验：策略字段非法时整份拒绝', () => {
    expect(() => parseTask({ ...baseTask(), status: 'unknown' })).toThrow()
    expect(() => parseTask({ ...baseTask(), id: 'task_xx' })).toThrow()
    expect(() => parseTask({ ...baseTask(), interventions: -1 })).toThrow()
    expect(parseTask(baseTask()).goal).toBe('核对 SQLite 最新版本')
  })

  test('待送达汇报超出上限时只留最近的 20 条', () => {
    let task = baseTask()
    for (let index = 0; index < 25; index++) {
      task = queueReport(task, `汇报 ${index}`, NOW, 'progress').task
    }
    expect(task.outbox).toHaveLength(20)
    expect(task.outbox?.at(-1)?.prompt).toBe('汇报 24')
  })

  test('问题最多挂 5 个，答完一个就移除', () => {
    let task = baseTask()
    for (let index = 0; index < 5; index++) {
      task = addInquiry(task, `问题 ${index}`, NOW).task
    }
    expect(() => addInquiry(task, '第六个', NOW)).toThrow('已经有 5 个问题在等答案')

    const first = task.inquiries?.[0]
    expect(first).toBeDefined()
    const settled = settleInquiry(task, first!.id)
    expect(settled.inquiries).toHaveLength(4)
  })
})
