/**
 * Bot 任务存储
 *
 * 每个任务一个目录：task.json 存状态，events.jsonl 存时间线，
 * board.jsonl 存只追加的任务板。全部原子写，坏了不影响别的任务。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  TASK_LIMITS,
  appendEntry,
  foldBoard,
  moveTask,
  parseBoard,
  parseTask,
  type BoardEntry,
  type BoardView,
  type BotTask,
  type TaskStep,
} from '@proma/bot-core'
import type { BotStore, TaskDirs } from '../bot-store'
import { appendTextFileAtomic, writePrivateFileAtomic } from '../safe-file'

const EVENT_TEXT = 800
const TASK_DIR = /^task_[0-9a-f]{8}$/

const INTAKE_STEP: TaskStep = {
  id: 'step_0',
  title: '读对话，弄清要做什么',
  status: 'todo',
  dependsOn: [],
}

export interface CreateTaskInput {
  goal?: string
  acceptance?: string
  title?: string
  mainCursor?: number
  contextStart?: number
  steps?: TaskStep[]
}

export interface TaskEvent {
  at: string
  kind: string
  text: string
  agentId?: string
}

export interface TaskStore {
  create(ownerId: string, botId: string, input: CreateTaskInput): BotTask
  get(ownerId: string, taskId: string): BotTask
  save(ownerId: string, task: BotTask): BotTask
  requestIntervention(ownerId: string, taskId: string, reason: string): BotTask
  resolveIntervention(ownerId: string, botId: string, taskId: string, requestId: string, allow: boolean): BotTask
  appendEvent(ownerId: string, taskId: string, event: { at: string; kind: string; text?: string; agentId?: string }): void
  events(ownerId: string, taskId: string): TaskEvent[]
  lastEventAt(ownerId: string, taskId: string): string | undefined
  appendBoard(ownerId: string, taskId: string, entry: BoardEntry): BoardView
  entries(ownerId: string, taskId: string): BoardEntry[]
  board(ownerId: string, taskId: string): BoardView
  list(ownerId: string, botId: string): BotTask[]
  recoverInterrupted(ownerId: string): BotTask[]
}

function iso(at = new Date().toISOString()): string {
  if (Number.isNaN(Date.parse(at))) throw new Error('事件时间无效。')
  return at
}

function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`
}

export function createTaskStore(store: BotStore): TaskStore {
  function ensureDirs(ownerId: string, taskId: string): TaskDirs {
    const dirs = store.taskDirs(ownerId, taskId)
    mkdirSync(dirs.root, { recursive: true, mode: 0o700 })
    return dirs
  }

  function allocateId(ownerId: string): string {
    for (let attempt = 0; attempt < 32; attempt++) {
      const id = randomId('task')
      if (!existsSync(join(store.taskRoot(ownerId), id))) return id
    }
    throw new Error('任务 ID 分配失败，请重试。')
  }

  function readTaskFile(path: string): BotTask | null {
    if (!existsSync(path)) return null
    return parseTask(JSON.parse(readFileSync(path, 'utf8')))
  }

  return {
    /** 新任务先在磁盘上落定 queued 状态，再交给运行时，避免「内存里有、磁盘上没有」。 */
    create(ownerId: string, botId: string, input: CreateTaskInput): BotTask {
      const id = allocateId(ownerId)
      const now = new Date().toISOString()
      const goal = input.goal?.trim() ?? ''
      const acceptance = input.acceptance?.trim() ?? ''
      const brief = goal ? 'ready' : 'pending'
      const steps = input.steps ?? [
        { ...INTAKE_STEP, ...(brief === 'ready' ? { title: goal.slice(0, 200) } : {}) },
      ]
      const task = parseTask({
        id,
        botId,
        goal,
        acceptance,
        brief,
        ...(input.title?.trim() ? { title: input.title.trim() } : {}),
        ...(input.mainCursor === undefined ? {} : { mainCursor: input.mainCursor }),
        ...(input.contextStart === undefined ? {} : { contextStart: input.contextStart }),
        status: 'queued',
        createdAt: now,
        updatedAt: now,
        steps,
        subagents: [],
        interventions: 0,
      })
      const dirs = ensureDirs(ownerId, id)
      writePrivateFileAtomic(dirs.taskFile, `${JSON.stringify(task, null, 2)}\n`)
      return task
    },
    get(ownerId: string, taskId: string): BotTask {
      const dirs = store.taskDirs(ownerId, taskId)
      const task = readTaskFile(dirs.taskFile)
      if (!task) throw new Error('找不到这个任务，它可能已被删除。')
      return task
    },
    /** 写回整个任务；调用方已经通过 moveTask 校验过迁移。 */
    save(ownerId: string, task: BotTask): BotTask {
      const parsed = parseTask(task)
      const dirs = ensureDirs(ownerId, parsed.id)
      writePrivateFileAtomic(dirs.taskFile, `${JSON.stringify(parsed, null, 2)}\n`)
      return parsed
    },
    requestIntervention(ownerId: string, taskId: string, reason: string): BotTask {
      const task = this.get(ownerId, taskId)
      if (task.interventions < (task.interventionLimit ?? TASK_LIMITS.interventions)) {
        throw new Error('仍有介入额度，无需申请。')
      }
      return this.save(ownerId, { ...moveTask(task, 'waiting'), interventionRequest: { id: crypto.randomUUID(), reason } })
    },
    /** 同步校验、消费请求、原子落盘；模型工具不暴露这个入口。 */
    resolveIntervention(ownerId, botId, taskId, requestId, allow): BotTask {
      const task = this.get(ownerId, taskId)
      if (
        task.botId !== botId
        || !task.interventionRequest
        || task.interventionRequest.id !== requestId
        || (task.status !== 'waiting' && task.status !== 'interrupted')
      ) {
        throw new Error('授权请求已失效。')
      }
      const limit = task.interventionLimit ?? TASK_LIMITS.interventions
      const next = moveTask(task, allow ? 'running' : 'stopped')
      delete next.interventionRequest
      if (allow) {
        next.interventionLimit = Math.max(limit, task.interventions) + TASK_LIMITS.interventions
      } else {
        next.subagents = next.subagents.map((agent) => (
          agent.status === 'running' ? { ...agent, status: 'stopped', endedAt: next.updatedAt } : agent
        ))
      }
      return this.save(ownerId, next)
    },
    appendEvent(ownerId, taskId, event): void {
      const dirs = store.taskDirs(ownerId, taskId)
      const text = typeof event.text === 'string' ? event.text.trim().slice(0, EVENT_TEXT) : ''
      const record: TaskEvent = {
        at: iso(event.at),
        kind: event.kind,
        text,
        ...(event.agentId ? { agentId: event.agentId } : {}),
      }
      appendTextFileAtomic(dirs.eventsFile, `${JSON.stringify(record)}\n`)
    },
    events(ownerId, taskId): TaskEvent[] {
      const dirs = store.taskDirs(ownerId, taskId)
      if (!existsSync(dirs.eventsFile)) return []
      return readFileSync(dirs.eventsFile, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as TaskEvent)
    },
    /** 最新一条事件的时间；Pacer 用它判断「多久没有新动静」。 */
    lastEventAt(ownerId, taskId): string | undefined {
      return this.events(ownerId, taskId).at(-1)?.at
    },
    appendBoard(ownerId, taskId, entry): BoardView {
      const dirs = store.taskDirs(ownerId, taskId)
      appendTextFileAtomic(dirs.boardFile, appendEntry(entry))
      return this.board(ownerId, taskId)
    },
    /** 调试面板要看到原始追加顺序，而不只是折叠后的视图。 */
    entries(ownerId, taskId): BoardEntry[] {
      const dirs = store.taskDirs(ownerId, taskId)
      if (!existsSync(dirs.boardFile)) return []
      return parseBoard(readFileSync(dirs.boardFile, 'utf8'))
    },
    board(ownerId, taskId): BoardView {
      const dirs = store.taskDirs(ownerId, taskId)
      if (!existsSync(dirs.boardFile)) return foldBoard([])
      return foldBoard(parseBoard(readFileSync(dirs.boardFile, 'utf8')))
    },
    /** 列出某个 Bot 的任务（新的在前）。单个任务损坏不影响其他任务。 */
    list(ownerId, botId): BotTask[] {
      const root = store.taskRoot(ownerId)
      if (!existsSync(root)) return []
      const tasks: BotTask[] = []
      for (const name of readdirSync(root)) {
        if (!TASK_DIR.test(name)) continue
        try {
          const task = readTaskFile(join(root, name, 'task.json'))
          if (task && task.botId === botId) tasks.push(task)
        } catch {
          // 单个任务坏掉不阻塞列表。
        }
      }
      return tasks.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    },
    /** App 启动时调用：上次退出时还在跑的任务一律标记为中断，不自动续跑。 */
    recoverInterrupted(ownerId): BotTask[] {
      const root = store.taskRoot(ownerId)
      if (!existsSync(root)) return []
      const changed: BotTask[] = []
      for (const name of readdirSync(root)) {
        if (!TASK_DIR.test(name)) continue
        try {
          const path = join(root, name, 'task.json')
          const task = readTaskFile(path)
          if (!task) continue
          const now = new Date().toISOString()
          if (task.status === 'done' || task.status === 'failed' || task.status === 'stopped') {
            if (!task.subagents.some((agent) => agent.status === 'running')) continue
            const subagents = task.subagents.map((agent) => (
              agent.status === 'running' ? { ...agent, status: 'interrupted' as const, endedAt: now } : agent
            ))
            writePrivateFileAtomic(path, `${JSON.stringify({ ...task, subagents }, null, 2)}\n`)
            continue
          }
          if (task.status !== 'running' && task.status !== 'queued' && task.status !== 'waiting') continue
          const subagents = task.subagents.map((agent) => (
            agent.status === 'running' ? { ...agent, status: 'interrupted' as const, endedAt: now } : agent
          ))
          const next: BotTask = { ...task, subagents, status: 'interrupted', updatedAt: now }
          writePrivateFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`)
          changed.push(next)
        } catch {
          // 坏掉的任务跳过，下次启动还有机会恢复。
        }
      }
      return changed
    },
  }
}
