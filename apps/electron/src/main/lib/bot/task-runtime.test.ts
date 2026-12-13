/**
 * 任务运行时集成测试
 *
 * 用脚本化的假会话代替模型：验证「派活 → 负责人写计划 → 派执行者 → 执行者交结果
 * → 负责人交付」这条主链路真的会落盘、写任务板、给 Main 投递汇报。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BotRecord } from '@proma/bot-core'
import type { BotStore, BotDirs, TaskDirs } from '../bot-store'
import { createTaskStore } from './task-store'
import { createTaskRuntime } from './task-runtime'
import type { BotPiSession, PiHistoryMessage } from './pi-session'

const OWNER = 'local'
const BOT: BotRecord = { id: 'bot_0000abcd', name: 'Proma Bot', color: 'teal', shape: 'cloud', createdAt: new Date().toISOString() }

interface ScriptedStep {
  /** 每次 send 之前可以调用工具，模拟模型的工具调用。 */
  tools?: (call: (name: string, params: unknown) => Promise<unknown>) => Promise<void>
  reply: string
}

function memoryStore(root: string): BotStore {
  const botDir = (botId: string): BotDirs => ({
    sessionDir: join(root, 'sessions', botId),
    workDir: join(root, 'work', botId),
    agentDir: join(root, 'agent', botId),
  })
  return {
    list: () => [BOT],
    get: () => BOT,
    ensureDefault: () => [BOT],
    create: () => BOT,
    updateProfile: () => BOT,
    updateIdentity: () => BOT,
    taskRoot: () => join(root, 'tasks'),
    libraryRoot: (_owner, botId) => join(root, 'library', botId),
    remove: async () => undefined,
    taskDirs: (owner, taskId): TaskDirs => {
      const base = join(root, 'tasks', taskId)
      const session = (name: string) => ({
        sessionDir: join(base, name, 'sessions'),
        workDir: join(base, name, 'work'),
        agentDir: join(base, name, 'agent'),
      })
      return {
        root: base,
        taskFile: join(base, 'task.json'),
        eventsFile: join(base, 'events.jsonl'),
        boardFile: join(base, 'board.jsonl'),
        organizer: session('organizer'),
        pacer: session('pacer'),
        sub: (agentId: string) => session(join('sub', agentId)),
      }
    },
    dirs: (_owner, botId) => botDir(botId),
  }
}

function scriptedSession(steps: ScriptedStep[], capture: { tools: Record<string, (params: unknown) => Promise<unknown>> }, history: PiHistoryMessage[] = []): BotPiSession {
  let index = 0
  return {
    async send(text: string) {
      history.push({ role: 'user', content: [{ type: 'text', text }] })
      const step = steps[index] ?? { reply: '（结束）' }
      index++
      if (step.tools) await step.tools(async (name, params) => {
        const tool = capture.tools[name]
        if (!tool) throw new Error(`未知工具 ${name}`)
        return tool(params)
      })
      history.push({ role: 'assistant', content: [{ type: 'text', text: step.reply }] })
    },
    async steer() {
      return false
    },
    messages: () => history,
    dispose() {},
  }
}

describe('任务运行时主链路', () => {
  let root = ''
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    root = ''
  })

  /** 派活与执行者都是后台任务：等它跑完再断言。 */
  async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
    const started = Date.now()
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error('等待超时')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  test('Main 派活后负责人写计划、派执行者，结果回灌并交付', async () => {
    root = mkdtempSync(join(tmpdir(), 'proma-bot-runtime-'))
    const store = memoryStore(root)
    const tasks = createTaskStore(store)
    const notices: string[] = []
    const delivered: string[] = []
    let organizerTools: Record<string, (params: unknown) => Promise<unknown>> = {}
    let subagentTools: Record<string, (params: unknown) => Promise<unknown>> = {}
    let organizerTurnIndex = 0

    const runtime = createTaskRuntime({
      store,
      tasks,
      runExclusive: (_key, task) => task(),
      notifyMain: async (_owner, _bot, _task, report) => {
        delivered.push(report.prompt)
      },
      web: { search: async () => ({ ok: true, query: '', results: [] }), fetch: async () => ({ ok: true, url: '', title: '', content: '' }) },
      botName: () => BOT.name,
      onApproval: () => notices.push('approval'),
      now: () => Date.parse('2026-12-10T08:00:00.000Z'),
      readMessages: async () => [
        { role: 'user', content: [{ type: 'text', text: '帮我对比三家 SQLite GUI 的价格' }] },
        { role: 'assistant', content: [{ type: 'text', text: '好，我去查。' }] },
      ],
      openSession: async (deps) => {
        const capture = { tools: {} as Record<string, (params: unknown) => Promise<unknown>> }
        for (const tool of deps.customTools ?? []) {
          capture.tools[tool.name] = (params) => tool.execute('t', params as never, undefined, undefined, {} as never)
        }
        if (deps.purpose === 'organizer') {
          organizerTools = capture.tools
          // 负责人每次唤醒都是同一个会话：第一轮写计划并派活，第二轮收到结果后交付。
          const history: PiHistoryMessage[] = []
          return {
            async send(text: string) {
              history.push({ role: 'user', content: [{ type: 'text', text }] })
              organizerTurnIndex++
              const call = (name: string, params: unknown) => capture.tools[name]!(params)
              if (organizerTurnIndex === 1) {
                await call('submit_plan', {
                  goal: '对比三家 SQLite GUI 的价格',
                  steps: [{ id: 'step_0', title: '查官网价格' }],
                  // 轻量任务：预计 5 分钟，不必先交方案给用户。
                  estimateMinutes: 5,
                })
                await call('spawn_subagent', {
                  label: '查价员',
                  stepId: 'step_0',
                  task: '查 A、B、C 三家的官方价格',
                })
              } else if (organizerTurnIndex === 2) {
                await call('finish_task', { result: 'A 99 元，B 199 元，C 免费。' })
              } else {
                await call('update_board', { kind: 'decision', text: '收到' })
              }
              history.push({ role: 'assistant', content: [{ type: 'text', text: `第 ${organizerTurnIndex} 轮` }] })
            },
            async steer() { return false },
            messages: () => history,
            dispose() {},
          }
        }
        subagentTools = capture.tools
        const history: PiHistoryMessage[] = [{ role: 'user', content: [{ type: 'text', text: '开工' }] }]
        return {
          async send() {
            history.push({
              role: 'assistant',
              content: [{ type: 'text', text: 'A 99 元，B 199 元，C 免费。' }],
            })
          },
          async steer() { return false },
          messages: () => history,
          dispose() {},
        }
      },
    })

    const mainTools = runtime.mainTools(OWNER, BOT.id)
    const start = mainTools.find((tool) => tool.name === 'start_task')
    expect(start).toBeDefined()
    const created = await start!.execute('t', { kind: 'work', title: '对比 SQLite GUI 价格' } as never, undefined, undefined, {} as never)
    expect((created.content[0] as { text: string }).text).toMatch(/^task_/)

    // 负责人一轮完整跑完（含派出的执行者）之后，任务应已交付。
    const taskId = (created.content[0] as { text: string }).text.trim()
    await waitFor(() => tasks.get(OWNER, taskId).status === 'done')
    const task = tasks.get(OWNER, taskId)
    expect(task.status).toBe('done')
    expect(task.goal).toBe('对比三家 SQLite GUI 的价格')
    expect(task.steps[0]?.status).toBe('done')
    expect(task.subagents[0]?.label).toBe('查价员')
    expect(task.result).toContain('A 99 元')

    const board = readFileSync(join(root, 'tasks', taskId, 'board.jsonl'), 'utf8')
    expect(board).toContain('"kind":"plan"')
    expect(board).toContain('"kind":"member"')
    expect(delivered.some((prompt) => prompt.includes('完成了'))).toBe(true)

    expect(runtime.activeTasks(OWNER, BOT.id)).toContain(taskId)
    expect(runtime.activity(OWNER, BOT.id)).toBeArray()
  })
})
