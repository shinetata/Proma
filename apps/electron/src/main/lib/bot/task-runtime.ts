/**
 * Bot 任务运行时
 *
 * Main Bot 派活、负责人（Organizer）拆解与调度、执行者（Subagent）干活、
 * 巡检者（Pacer / Supervisor）兜底，都收敛在这里：
 * - 所有会话都是 Pi 会话，按角色分目录，有上下文就续做，不重复摸一遍；
 * - 所有状态写进 task.json 与任务板，进程重启后能接着跑；
 * - 每个任务一把串行锁，同一任务里不会有两个负责人同时醒来。
 */

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Type, type TSchema } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  FOR_USER_HINT,
  HIDDEN_TURN_MARK,
  INQUIRY_STEP,
  ORGANIZER_TOOLS,
  SUBAGENT_TOOLS,
  SUPERVISOR_TOOLS,
  TASK_LIMITS,
  TASK_TOOLS,
  ackReport,
  activeTaskActivities,
  addInquiry,
  allStepsSettled,
  askLaneTask,
  confirmBrief,
  defaultContextStart,
  dueTimeAlert,
  escalateWake,
  findContextStart,
  formatClock,
  formatDuration,
  inquiryAnswerWake,
  intakeWake,
  isTerminal,
  makeEntry,
  markTimeAlert,
  moveTask,
  organizerStateBlock,
  organizerSystemPrompt,
  parseLocalMinute,
  pacerStallWake,
  planReportReason,
  planWake,
  progressFromSteps,
  pulseProgress,
  queueReport,
  reopenTask,
  reopenWake,
  renderBoardForAgent,
  renderBoardForMain,
  renderConversationExcerpt,
  resumeWake,
  settleInquiry,
  spawnBlockReason,
  stallFlagText,
  stalledAgents,
  subagentAskWake,
  subagentOpening,
  subagentResultWake,
  subagentSystemPrompt,
  supervisorSystemPrompt,
  supervisorWake,
  taskIsSlow,
  taskResultWake,
  timeAlertWake,
  unattendedFlagText,
  unattendedSteps,
  userInterjectWake,
  userQuestionWake,
  withForUser,
  type BoardEntry,
  type BotTask,
  type TaskActivity,
  type TaskReport,
} from '@proma/bot-core'
import type { BotStore } from '../bot-store'
import type { TaskEvent, TaskStore } from './task-store'
import type { openPiSession, readSessionMessages, BotPiSession, PiHistoryMessage } from './pi-session'
import { createWebResearchTools, WEB_TOOL_NAMES } from './tools/web-research'
import type { WebCapabilities } from './tools/proma-web-capabilities'

const PACER_INTERVAL_MS = 30_000
const TRAIL_MESSAGES = 12
const ASK_ORGANIZER_TIMEOUT_MS = 120_000
const REPORT_RETRY_MS = 2 * 60_000
const REPORT_MAX_ATTEMPTS = 3
/** 执行者能直接用的内置工具：只读。Bot 不改用户的文件，也不替他跑命令。 */
const SUBAGENT_TOOL_NAMES = ['read', 'grep', 'find', 'ls']
const MAIN_CONTEXT_MESSAGES = 8
const MAIN_CONTEXT_LIMIT = 24
const INTAKE_EXCERPT_CHARS = 6000
const ASK_EXCERPT_CHARS = 3000

const CAPABILITY_CATALOG = [
  '· 需求研究（role 用 research）：只在需求说不清时用。工具齐全（文件、命令、联网），也能读 Main 的对话；确认用户真正要什么、交付物形态与验收，交回方案，不产出成品。',
  '· 研究类：检索公开资料、读网页、整理成结论。适合查资料、对比方案。',
  '· 本地类：读写文件、运行命令、看代码。适合改代码、处理数据、跑测试。',
  '· 文档类：读写文档与表格，产出可交付文件。适合整理与撰写。',
].join('\n')

const TOOL_RESULT = (text: string, terminate = false) => ({
  content: [{ type: 'text' as const, text }],
  details: {},
  ...(terminate ? { terminate: true } : {}),
})

const randomAgentId = (): string => `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`

type BotTool = ToolDefinition<TSchema>

function clipTail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(text.length - max + 1)}`
}

function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** 监督者看到的执行轨迹：只有「它说了什么、调了什么」，不含工具返回内容。 */
function renderTrail(messages: PiHistoryMessage[]): string {
  const lines: string[] = []
  for (const message of messages.slice(-TRAIL_MESSAGES)) {
    for (const part of message.content) {
      if (part.type === 'text' && part.text?.trim()) {
        lines.push(`${message.role === 'user' ? '收到' : '它说'}：${clipLine(part.text, 400)}`)
      } else if (part.type === 'toolCall') {
        lines.push(`调用 ${part.name ?? ''}：${clipLine(JSON.stringify(part.arguments ?? {}), 300)}`)
      }
    }
  }
  return lines.join('\n') || '它的会话里还没有任何记录，可能连第一轮模型调用都没回来。'
}

function runningKey(task: BotTask): string {
  return task.subagents
    .filter((agent) => agent.status === 'running')
    .map((agent) => agent.id)
    .sort()
    .join(',')
}

/** 直接面向用户回答的执行者：问答快车道，或已交付任务上的追问。 */
function isDirect(task: BotTask, agentId: string): boolean {
  const agent = task.subagents.find((item) => item.id === agentId)
  return !!agent?.inquiryId && (task.lane === 'ask' || isTerminal(task.status))
}

/** 执行者会话目录里最新一次写入的时间；用来判断它多久没动静。 */
function defaultLastWriteAt(sessionDir: string): number | undefined {
  try {
    let latest: number | undefined
    for (const name of readdirSync(sessionDir)) {
      if (!name.endsWith('.jsonl')) continue
      const time = statSync(join(sessionDir, name)).mtimeMs
      if (latest === undefined || time > latest) latest = time
    }
    return latest
  } catch {
    return undefined
  }
}

export interface TaskRuntimeDeps {
  store: BotStore
  tasks: TaskStore
  /** 每个键一把串行锁；负责人、监督者、Main 轮次共用同一实现。 */
  runExclusive: <T>(key: string, task: () => Promise<T>) => Promise<T>
  /** 把汇报交给 Main；Main 收下才 resolve，失败就留在待送达队列里补投。 */
  notifyMain: (ownerId: string, botId: string, taskId: string, report: TaskReport) => Promise<unknown>
  onApproval?: (ownerId: string, botId: string, requestId: string) => void
  web: WebCapabilities
  botName: (ownerId: string, botId: string) => string
  onActivity?: (ownerId: string, botId: string) => void
  now?: () => number
  openSession?: typeof openPiSession
  readMessages?: typeof readSessionMessages
  lastWriteAt?: (sessionDir: string) => number | undefined
  currentOwner?: () => Promise<string | undefined>
}

export interface TaskRuntime {
  mainTools(ownerId: string, botId: string, turn?: { userSpoke: () => boolean }): BotTool[]
  resolveIntervention(ownerId: string, botId: string, taskId: string, requestId: string, allow: boolean): void
  activeTasks(ownerId: string, botId: string): string
  activity(ownerId: string, botId: string): TaskActivity[]
  start(): void
  stop(): void
  tick(): Promise<void>
  recover(ownerId: string): void
  resume(ownerId: string, botId: string, taskId: string): Promise<void>
}

export function createTaskRuntime(deps: TaskRuntimeDeps): TaskRuntime {
  const { store } = deps
  /** 包一层 save：任何一次状态变化都顺手通知界面刷新活动播报。 */
  const tasks: TaskStore = {
    ...deps.tasks,
    save(ownerId, task) {
      const saved = deps.tasks.save(ownerId, task)
      try {
        deps.onActivity?.(ownerId, saved.botId)
      } catch {
        // 活动推送失败不影响状态落盘。
      }
      return saved
    },
  }
  const clock = deps.now ?? Date.now
  // Pi 会话按需加载：任务运行时本身不依赖 Electron，单元测试可以直接跑主链路。
  const openSession: typeof openPiSession = deps.openSession
    ?? (async (input) => (await import('./pi-session')).openPiSession(input))
  const readMessages: typeof readSessionMessages = deps.readMessages
    ?? (async (dirs) => (await import('./pi-session')).readSessionMessages(dirs))
  const lastWriteAt = deps.lastWriteAt ?? defaultLastWriteAt

  const live = new Map<string, BotPiSession>()
  const runs = new Map<string, symbol>()
  const pulseCache = new Map<string, { writeAt: number; lastTool?: string }>()
  const flagged = new Set<string>()
  const slowState = new Map<string, { key: string; slow: boolean }>()
  const inflight = new Set<string>()
  const attempts = new Map<string, number>()
  let timer: ReturnType<typeof setInterval> | undefined
  let ticking = false

  const orgKey = (taskId: string): string => `org:${taskId}`
  const supKey = (taskId: string): string => `sup:${taskId}`

  function endRun(agentId: string): void {
    runs.delete(agentId)
    const session = live.get(agentId)
    live.delete(agentId)
    session?.dispose()
  }

  function noteForUser(ownerId: string, taskId: string, text: string | undefined, agentId?: string): void {
    const value = text?.trim()
    if (!value) return
    try {
      const task = load(ownerId, taskId)
      // 执行者已经收尾时，这句进度不再代表现场，丢掉。
      if (agentId && !task.subagents.some((agent) => agent.id === agentId && agent.status === 'running')) return
      tasks.save(ownerId, withForUser(task, {
        text: value,
        by: agentId ? 'subagent' : 'organizer',
        ...(agentId ? { agentId } : {}),
      }))
    } catch (error) {
      console.warn('[Proma Bot] 记录进度失败', taskId, error)
    }
  }

  function load(ownerId: string, taskId: string): BotTask {
    const task = tasks.get(ownerId, taskId)
    if (!task) throw new Error('找不到这个任务。')
    return task
  }

  function boardClock(task: BotTask): { now: Date; task: BotTask } {
    return { now: new Date(), task }
  }

  function agentBoard(ownerId: string, taskId: string, excludeAgent?: string): string {
    return renderBoardForAgent(tasks.board(ownerId, taskId), {
      ...(excludeAgent ? { excludeAgent } : {}),
      clock: boardClock(load(ownerId, taskId)),
    })
  }

  function planEntry(task: BotTask, by: string): BoardEntry {
    return makeEntry('plan', by, { steps: task.steps })
  }

  async function mainContextExcerpt(
    ownerId: string,
    botId: string,
    task: BotTask,
    before?: number,
  ): Promise<string> {
    const history = await readMessages(store.dirs(ownerId, botId)).catch(() => [])
    const end = Math.min(before ?? task.mainCursor ?? history.length, history.length)
    const start = before !== undefined
      ? Math.max(0, end - MAIN_CONTEXT_MESSAGES)
      : Math.max(0, Math.min(task.contextStart ?? end - MAIN_CONTEXT_MESSAGES, end), end - MAIN_CONTEXT_LIMIT)
    const excerpt = renderConversationExcerpt(history.slice(start, end))
    if (!excerpt) return '这段之前没有用户和 Main 的文字对话；只能按任务卡现有信息判断。'
    return [
      `Main 对话第 ${start + 1}–${end} 条（共 ${history.length} 条，越往后越新）：`,
      excerpt,
      ...(start > 0 ? [`更早还有 ${start} 条，用 before=${start} 继续往前翻。`] : []),
    ].join('\n')
  }

  function deliverReport(ownerId: string, botId: string, taskId: string, report: TaskReport): void {
    const key = `${ownerId}:${botId}:${taskId}:${report.id}`
    if (inflight.has(key)) return
    inflight.add(key)
    attempts.set(key, (attempts.get(key) ?? 0) + 1)
    void deps.notifyMain(ownerId, botId, taskId, report)
      .then(() => {
        attempts.delete(key)
        try {
          tasks.save(ownerId, ackReport(load(ownerId, taskId), report.id))
        } catch {
          // 任务已被删掉时，这条汇报随之作废。
        }
      })
      .catch((error) => console.warn('[Proma Bot] 汇报投递失败，稍后补投', taskId, error))
      .finally(() => inflight.delete(key))
  }

  function report(
    ownerId: string,
    botId: string,
    taskId: string,
    kind: 'progress' | 'reply' | 'question' | 'completed' | 'failed',
    prompt: string,
  ): void {
    const { task, report: queued } = queueReport(load(ownerId, taskId), prompt, undefined, kind)
    tasks.save(ownerId, task)
    deliverReport(ownerId, botId, taskId, queued)
  }

  /** 启动时把没送达的汇报重投一次；运行中只补投超时且未超次数的那部分。 */
  function flushOutbox(ownerId: string, startup: boolean): void {
    const now = Date.now()
    for (const bot of store.list(ownerId)) {
      for (const task of tasks.list(ownerId, bot.id)) {
        for (const item of task.outbox ?? []) {
          const key = `${ownerId}:${bot.id}:${task.id}:${item.id}`
          if (inflight.has(key)) continue
          if (
            !startup
            && (now - Date.parse(item.at) < REPORT_RETRY_MS || (attempts.get(key) ?? 0) >= REPORT_MAX_ATTEMPTS)
          ) {
            continue
          }
          deliverReport(ownerId, bot.id, task.id, item)
        }
      }
    }
  }

  function spawnInquiryAgent(
    ownerId: string,
    botId: string,
    task: BotTask,
    inquiryId: string,
    label: string,
    text: string,
  ): string {
    const agentId = randomAgentId()
    const now = new Date().toISOString()
    tasks.save(ownerId, {
      ...task,
      updatedAt: now,
      subagents: [
        ...task.subagents,
        {
          id: agentId,
          label,
          stepId: INQUIRY_STEP,
          inquiryId,
          status: 'running',
          role: 'research',
          task: text.slice(0, 4000),
          startedAt: now,
        },
      ],
    })
    tasks.appendBoard(ownerId, task.id, makeEntry('member', 'system', {
      agentId,
      label,
      status: 'running',
      stepId: INQUIRY_STEP,
    }))
    tasks.appendEvent(ownerId, task.id, { at: now, kind: 'subagent', text: `派出「${label}」回答用户问题`, agentId })
    void runSubagent(ownerId, botId, task.id, agentId, { kind: 'fresh' }).catch(() => undefined)
    return agentId
  }

  function reviveAgent(
    ownerId: string,
    botId: string,
    task: BotTask,
    agentId: string,
    change: { stepId?: string; inquiryId?: string },
    opening: { kind: 'continue'; text: string; from: 'user' | 'organizer' },
  ): void {
    const now = new Date().toISOString()
    const agent = task.subagents.find((item) => item.id === agentId)
    if (!agent) throw new Error('没有这个执行者。')
    const stepId = change.stepId ?? agent.stepId
    const endedAt = agent.endedAt ? Date.parse(agent.endedAt) : Number.NaN
    // 续做时告诉它上次到现在隔了多久：久了就要先核对文件有没有被改过。
    const timed = !Number.isNaN(endedAt)
      ? { ...opening, idleMinutes: (Date.now() - endedAt) / 60_000 }
      : opening
    const subagents = task.subagents.map((item) => {
      if (item.id !== agentId) return item
      const { endedAt: _ended, inquiryId: _inquiry, ...rest } = item
      return {
        ...rest,
        stepId,
        status: 'running' as const,
        ...(change.inquiryId ? { inquiryId: change.inquiryId } : {}),
      }
    })
    const steps = change.inquiryId || isTerminal(task.status)
      ? task.steps
      : task.steps.map((step) => (step.id === stepId ? { ...step, status: 'ongoing' as const } : step))
    const next = tasks.save(ownerId, { ...task, subagents, steps, updatedAt: now })
    if (steps !== task.steps) tasks.appendBoard(ownerId, task.id, planEntry(next, 'organizer'))
    tasks.appendBoard(ownerId, task.id, makeEntry('member', 'system', {
      agentId,
      label: agent.label,
      status: 'running',
      stepId: change.inquiryId ? INQUIRY_STEP : stepId,
    }))
    tasks.appendEvent(ownerId, task.id, { at: now, kind: 'subagent', text: `「${agent.label}」接着做`, agentId })
    void runSubagent(ownerId, botId, task.id, agentId, timed).catch(() => undefined)
  }


  interface SubmitPlanArgs {
    goal?: string
    acceptance?: string
    deadline?: string
    steps: { id?: string; title: string; dependsOn?: string[] }[]
    estimateMinutes?: number
    estimateReason?: string
    forUser?: string
  }
  interface SpawnArgs {
    label: string
    task: string
    stepId?: string
    role?: 'research' | 'work'
    inquiryId?: string
    forUser?: string
  }
  interface ContinueArgs { agentId: string; text: string; stepId?: string; forUser?: string }
  interface ReplyArgs { inquiryId: string; answer: string }
  interface SendArgs { agentId: string; text: string }
  interface StopArgs { agentId: string }
  interface BoardArgs {
    kind: 'decision' | 'step'
    text?: string
    stepId?: string
    status?: 'todo' | 'ongoing' | 'done' | 'failed'
    forUser?: string
  }
  interface AskMainArgs { extendInterventions?: boolean; question: string; options?: string[] }
  interface FinishArgs { result: string }
  interface MainContextArgs { before?: number }
  interface WakeMainArgs { need: string; deliverable: string; questions?: string[] }

  function organizerTools(ownerId: string, botId: string, taskId: string): BotTool[] {
    const forUserField = Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: FOR_USER_HINT }))
    const submitPlanSchema = Type.Object({
      goal: Type.Optional(Type.String({ minLength: 1, maxLength: TASK_LIMITS.goal, description: '一句话：这件事要交付什么。第一次写计划时必填。' })),
      acceptance: Type.Optional(Type.String({ maxLength: TASK_LIMITS.acceptance, description: '可选：有可检查的交付物或用户明确提了要求才写，看到什么就算完成；轻量任务不写，传空串表示去掉。' })),
      deadline: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: '用户明确说的截止时刻，本地时间 YYYY-MM-DD HH:mm；用户没说就不填。' })),
      steps: Type.Array(Type.Object({
        id: Type.Optional(Type.String({ pattern: '^step_\\d+$', maxLength: 20 })),
        title: Type.String({ minLength: 1, maxLength: 200 }),
        dependsOn: Type.Optional(Type.Array(Type.String({ maxLength: 40 }))),
      }), { minItems: 1, maxItems: 20 }),
      estimateMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 7 * 24 * 60 })),
      estimateReason: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      forUser: forUserField,
    }, { additionalProperties: false })
    const spawnSchema = Type.Object({
      label: Type.String({ minLength: 1, maxLength: 80 }),
      task: Type.String({ minLength: 1, maxLength: 4000 }),
      stepId: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
      role: Type.Optional(Type.Union([Type.Literal('research'), Type.Literal('work')])),
      inquiryId: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
      forUser: forUserField,
    }, { additionalProperties: false })
    const continueSchema = Type.Object({
      agentId: Type.String({ minLength: 1, maxLength: 40 }),
      text: Type.String({ minLength: 1, maxLength: 4000, description: '这次要它做什么、差在哪；它记得之前的上下文，不用重复背景。' }),
      stepId: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
      forUser: forUserField,
    }, { additionalProperties: false })
    const replySchema = Type.Object({
      inquiryId: Type.String({ minLength: 1, maxLength: 40 }),
      answer: Type.String({ minLength: 1, maxLength: 4000 }),
    }, { additionalProperties: false })
    const sendSchema = Type.Object({
      agentId: Type.String({ minLength: 1, maxLength: 40 }),
      text: Type.String({ minLength: 1, maxLength: 800 }),
    }, { additionalProperties: false })
    const stopSchema = Type.Object({ agentId: Type.String({ minLength: 1, maxLength: 40 }) }, { additionalProperties: false })
    const boardSchema = Type.Object({
      kind: Type.Union([Type.Literal('decision'), Type.Literal('step')]),
      text: Type.Optional(Type.String({ minLength: 1, maxLength: 800 })),
      stepId: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
      status: Type.Optional(Type.Union([
        Type.Literal('todo'), Type.Literal('ongoing'), Type.Literal('done'), Type.Literal('failed'),
      ])),
      forUser: forUserField,
    }, { additionalProperties: false })
    const askSchema = Type.Object({
      extendInterventions: Type.Optional(Type.Boolean({ description: '仅在已达介入上限、需要用用户允许追加 5 次时设为 true。' })),
      question: Type.String({ minLength: 1, maxLength: 500 }),
      options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { minItems: 2, maxItems: 4 })),
    }, { additionalProperties: false })
    const finishSchema = Type.Object({ result: Type.String({ minLength: 1, maxLength: 8000 }) }, { additionalProperties: false })
    const mainContextSchema = Type.Object({ before: Type.Optional(Type.Number({ minimum: 0 })) }, { additionalProperties: false })
    const wakeMainSchema = Type.Object({
      need: Type.String({ minLength: 1, maxLength: 800 }),
      deliverable: Type.String({ minLength: 1, maxLength: 800 }),
      questions: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 3 })),
    }, { additionalProperties: false })
    // 同一轮最多把方案交给用户一次：交完等回复，避免自己刷屏。
    let reportedThisTurn = false

    return [
      {
        name: ORGANIZER_TOOLS.submitPlan,
        label: '提交计划',
        description: '写下一句话目标和计划（验收可选）；读完对话、知道要做什么就写。',
        parameters: submitPlanSchema,
        async execute(_id, params) {
          const args = params as SubmitPlanArgs
          let task = load(ownerId, taskId)
          if (isTerminal(task.status)) throw new Error('任务已经结束，不能再改计划。')
          if (!args.goal?.trim() && task.brief !== 'ready') {
            throw new Error('第一次写计划要带上 goal：一句话说清这件事要交付什么。')
          }
          const deadline = args.deadline?.trim() ? parseLocalMinute(args.deadline) : undefined
          if (args.deadline?.trim() && !deadline) {
            throw new Error('deadline 要写成当地时间 YYYY-MM-DD HH:mm，例如 2026-12-07 18:00。')
          }
          if (deadline && deadline.getTime() <= Date.now()) {
            throw new Error('这个截止时间已经过去了；确认用户说的是哪一天，拿不准就不填或问用户。')
          }
          const goalChanged = !!args.goal?.trim() && args.goal.trim() !== task.goal
          const acceptanceChanged = args.acceptance !== undefined && args.acceptance.trim() !== task.acceptance
          if (goalChanged || acceptanceChanged) {
            task = confirmBrief(task, {
              goal: args.goal?.trim() || task.goal,
              ...(args.acceptance !== undefined ? { acceptance: args.acceptance } : {}),
            })
            tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'organizer', {
              text: `目标：${task.goal}${task.acceptance ? `；验收：${task.acceptance}` : ''}${deadline ? `；用户截止：${formatClock(deadline, new Date())}` : ''}`,
            }))
            tasks.appendEvent(ownerId, taskId, {
              at: new Date().toISOString(),
              kind: 'brief',
              text: `写下目标：${task.goal.slice(0, 120)}`,
            })
          }
          if (deadline) task = { ...task, deadline: deadline.toISOString() }
          const previous = new Map(task.steps.map((step) => [step.id, step.status]))
          const usedIds = new Set(args.steps.map((step) => step.id).filter((id): id is string => !!id))
          let autoIndex = 0
          const freshId = (): string => {
            while (usedIds.has(`step_${autoIndex}`)) autoIndex++
            const id = `step_${autoIndex++}`
            usedIds.add(id)
            return id
          }
          const assignedIds = args.steps.map((step) => step.id ?? freshId())
          const steps = args.steps.map((step, index) => {
            const id = assignedIds[index] as string
            return {
              id,
              title: step.title.trim(),
              status: previous.get(id) ?? 'todo',
              // 只保留指向更早步骤的依赖：前向依赖是笔误，直接丢掉。
              dependsOn: (step.dependsOn ?? []).filter((dep) => (
                /^step_\d+$/.test(dep) && assignedIds.slice(0, index).includes(dep)
              )),
            }
          })
          const kept = new Set(steps.map((step) => step.id))
          const orphaned = [...new Set(
            task.subagents.filter((agent) => agent.stepId !== INQUIRY_STEP).map((agent) => agent.stepId),
          )].filter((id) => !kept.has(id))
          if (orphaned.length) {
            throw new Error(`计划里不能删掉已有执行者的步骤（${orphaned.join('、')}）。需求研究保持在 step_0。`)
          }
          const now = new Date()
          const expectedDoneAt = args.estimateMinutes
            ? new Date(now.getTime() + args.estimateMinutes * 60_000).toISOString()
            : task.expectedDoneAt
          const next = tasks.save(ownerId, {
            ...task,
            steps,
            updatedAt: now.toISOString(),
            ...(expectedDoneAt ? { expectedDoneAt } : {}),
          })
          tasks.appendBoard(ownerId, taskId, planEntry(next, 'organizer'))
          if (args.estimateMinutes && expectedDoneAt) {
            const when = formatClock(new Date(expectedDoneAt), now)
            tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'organizer', {
              text: `${task.expectedDoneAt ? '重新预估' : '预估'}约 ${formatDuration(args.estimateMinutes * 60_000)}，${when} 前完成${args.estimateReason?.trim() ? `：${args.estimateReason.trim()}` : ''}`,
            }))
          }
          noteForUser(ownerId, taskId, args.forUser)
          const estimateHint = expectedDoneAt ? '' : '还没有预估完成时间，下次写计划时带上 estimateMinutes。'
          const formal = planReportReason({
            workers: 0,
            ...(expectedDoneAt ? { minutesLeft: (Date.parse(expectedDoneAt) - now.getTime()) / 60_000 } : {}),
          })
          const reported = tasks.events(ownerId, taskId).some((event) => event.kind === 'reported')
          const nextHint = formal && !reported
            ? `${formal}，属于正式交付：先用 ${ORGANIZER_TOOLS.wakeMain} 把方案交给用户，再派执行者。`
            : '可以直接派执行者；互不依赖的步骤一起派。'
          return TOOL_RESULT(`计划已写进任务板，共 ${steps.length} 步。${estimateHint}${nextHint}`)
        },
      },
      {
        name: ORGANIZER_TOOLS.updateBoard,
        label: '更新任务板',
        description: '记一条决定，或改某个步骤的状态；决定要写清为什么这样做。',
        parameters: boardSchema,
        async execute(_id, params) {
          const args = params as BoardArgs
          const task = load(ownerId, taskId)
          if (args.kind === 'decision') {
            if (!args.text?.trim()) throw new Error('决定需要一句话说明。')
            tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'organizer', { text: args.text.trim() }))
            noteForUser(ownerId, taskId, args.forUser)
            return TOOL_RESULT('已记录。')
          }
          if (!args.stepId || !args.status) throw new Error('改步骤状态需要 stepId 与 status。')
          if (!task.steps.some((step) => step.id === args.stepId)) throw new Error('没有这个步骤。')
          const steps = task.steps.map((step) => (step.id === args.stepId ? { ...step, status: args.status as NonNullable<BoardArgs['status']> } : step))
          const next = tasks.save(ownerId, { ...task, steps, updatedAt: new Date().toISOString() })
          tasks.appendBoard(ownerId, taskId, planEntry(next, 'organizer'))
          noteForUser(ownerId, taskId, args.forUser)
          return TOOL_RESULT(`步骤 ${args.stepId} 已标记为 ${args.status}。`)
        },
      },
      {
        name: ORGANIZER_TOOLS.spawnSubagent,
        label: '派执行者',
        description: '派一个新的执行者去做某个步骤；同一轮可以连派几个互不依赖的。结果会唤醒你下一轮。已经有人做过相关的事时，优先用 continue_subagent。',
        parameters: spawnSchema,
        async execute(_id, params) {
          const args = params as SpawnArgs
          const task = load(ownerId, taskId)
          if (isTerminal(task.status)) throw new Error('任务已经结束，不能再派执行者。')
          if (args.inquiryId) {
            const inquiry = task.inquiries?.find((item) => item.id === args.inquiryId)
            if (!inquiry) throw new Error('没有这个待回答的问题，可能已经答过了。')
            if (task.subagents.some((agent) => agent.inquiryId === args.inquiryId && agent.status === 'running')) {
              throw new Error('这个问题已经有执行者在查了。')
            }
            const agentId = spawnInquiryAgent(ownerId, botId, task, inquiry.id, args.label.trim(), args.task.trim())
            noteForUser(ownerId, taskId, args.forUser)
            return TOOL_RESULT(`已派出「${args.label.trim()}」（${agentId}）。它的答案会直接给 Main 并抄在任务板上，你不用转述。`)
          }
          if (!args.stepId) throw new Error('派执行者要指明 stepId；回答用户问题时改用 inquiryId。')
          const stepId = args.stepId
          const role = args.role ?? 'work'
          if (role === 'work' && task.brief !== 'ready') {
            throw new Error(`先用 ${ORGANIZER_TOOLS.submitPlan} 写下目标和计划，再派干活的执行者。`)
          }
          const blocked = spawnBlockReason({
            role,
            reportedToMain: tasks.events(ownerId, taskId).some((event) => event.kind === 'reported'),
            // 只统计正在跑的干活执行者：已收尾的不阻止追加并发，用户追加新要求时不必再走一遍方案流程。
            workers: task.subagents.filter((agent) => (
              !agent.inquiryId
              && agent.stepId !== INQUIRY_STEP
              && (agent.role ?? 'work') === 'work'
              && agent.status === 'running'
            )).length,
            ...(task.expectedDoneAt ? { minutesLeft: (Date.parse(task.expectedDoneAt) - Date.now()) / 60_000 } : {}),
          })
          if (blocked) throw new Error(blocked)
          if (role === 'research' && task.subagents.some((agent) => agent.stepId === stepId)) {
            throw new Error('这一步已经有执行者了；需求研究只需要一个。')
          }
          if (
            task.interventions >= (task.interventionLimit ?? TASK_LIMITS.interventions)
            && task.subagents.some((agent) => agent.stepId === stepId)
          ) {
            throw new Error('介入次数已到上限，不能再给这一步换人；要继续请用 ask_main(extendInterventions=true) 申请追加 5 次。')
          }
          if (!task.steps.some((step) => step.id === stepId)) throw new Error('没有这个步骤。')
          if (task.subagents.some((agent) => agent.stepId === stepId && agent.status === 'running')) {
            throw new Error('这个步骤已经有执行者在跑，先停掉它再换人。')
          }
          const agentId = randomAgentId()
          const now = new Date().toISOString()
          const steps = task.steps.map((step) => (step.id === stepId ? { ...step, status: 'ongoing' as const } : step))
          const subagents = [
            ...task.subagents,
            {
              id: agentId,
              label: args.label.trim(),
              stepId,
              status: 'running' as const,
              role,
              task: args.task.trim(),
              startedAt: now,
            },
          ]
          const next = tasks.save(ownerId, { ...task, steps, subagents, updatedAt: now })
          tasks.appendBoard(ownerId, taskId, planEntry(next, 'organizer'))
          tasks.appendBoard(ownerId, taskId, makeEntry('member', 'system', {
            agentId,
            label: args.label.trim(),
            status: 'running',
            stepId,
          }))
          tasks.appendEvent(ownerId, taskId, { at: now, kind: 'subagent', text: `派出「${args.label.trim()}」`, agentId })
          noteForUser(ownerId, taskId, args.forUser)
          void runSubagent(ownerId, botId, taskId, agentId, { kind: 'fresh' }).catch(() => undefined)
          return TOOL_RESULT(`已派出「${args.label.trim()}」（${agentId}，${role}）。它完成后会叫醒你。`
            + (role === 'research'
              ? '拿到研究结论后先写计划，再决定要不要用 wake_main 把方案交给用户，然后才派执行者。'
              : '还有互不依赖的步骤就接着派，派完这一轮就结束。'))
        },
      },
      {
        name: ORGANIZER_TOOLS.continueSubagent,
        label: '让执行者接着做',
        description: '让一个已经交了结果（或失败、被停）的执行者在自己的会话里接着做：补漏、返工、做下一步。它记得读过的文件和结论，比派新人快。',
        parameters: continueSchema,
        async execute(_id, params) {
          const args = params as ContinueArgs
          const task = load(ownerId, taskId)
          if (isTerminal(task.status)) throw new Error('任务已经结束，不能再安排执行者。')
          const agent = task.subagents.find((item) => item.id === args.agentId)
          if (!agent) throw new Error('没有这个执行者。')
          if (agent.status === 'running') throw new Error(`它还在跑；要补一句用 ${ORGANIZER_TOOLS.sendToSubagent}。`)
          const stepId = args.stepId ?? (agent.stepId === INQUIRY_STEP ? undefined : agent.stepId)
          if (!stepId) throw new Error('它原来在回答用户的问题，没有挂在步骤上；接着做要指定 stepId。')
          if (!task.steps.some((step) => step.id === stepId)) throw new Error('没有这个步骤。')
          const occupant = task.subagents.find((item) => item.stepId === stepId && item.status === 'running' && item.id !== agent.id)
          if (occupant) throw new Error(`这个步骤已经有「${occupant.label}」在跑。`)
          reviveAgent(ownerId, botId, task, agent.id, { stepId }, {
            kind: 'continue',
            text: args.text.trim(),
            from: 'organizer',
          })
          noteForUser(ownerId, taskId, args.forUser)
          return TOOL_RESULT(`已让「${agent.label}」（${agent.id}）在原上下文里接着做 ${stepId}。完成后会叫醒你。`)
        },
      },
      {
        name: ORGANIZER_TOOLS.sendToSubagent,
        label: '补充指令',
        description: '往还在跑的执行者里插一句话，它在下次调用模型前读到。已经收尾的用 continue_subagent。',
        parameters: sendSchema,
        async execute(_id, params) {
          const args = params as SendArgs
          const task = load(ownerId, taskId)
          const agent = task.subagents.find((item) => item.id === args.agentId)
          if (!agent) throw new Error('没有这个执行者。')
          if (agent.status !== 'running') throw new Error(`它已经结束了；要它接着做就用 ${ORGANIZER_TOOLS.continueSubagent}。`)
          const session = live.get(args.agentId)
          if (!session) {
            throw new Error(`它刚结束或还没起来；看结果再决定，要它接着做就用 ${ORGANIZER_TOOLS.continueSubagent}。`)
          }
          const steered = await session.steer(args.text)
          tasks.appendEvent(ownerId, taskId, {
            at: new Date().toISOString(),
            kind: 'intervention',
            text: steered ? `给「${agent.label}」补充指令` : `给「${agent.label}」的指令未送达，它已收尾`,
            agentId: agent.id,
          })
          return TOOL_RESULT(steered
            ? '已插话，它下一步就能看到。'
            : `它这一轮已经收尾，指令没有送到。看结果再决定是否用 ${ORGANIZER_TOOLS.continueSubagent}。`)
        },
      },
      {
        name: ORGANIZER_TOOLS.stopSubagent,
        label: '停止执行者',
        description: '停掉一个执行者；要换人重做时先用它。',
        parameters: stopSchema,
        async execute(_id, params) {
          const args = params as StopArgs
          const task = load(ownerId, taskId)
          const agent = task.subagents.find((item) => item.id === args.agentId)
          if (!agent) throw new Error('没有这个执行者。')
          if (agent.status === 'stopped') return TOOL_RESULT('已停止。')
          live.get(args.agentId)?.dispose()
          live.delete(args.agentId)
          const now = new Date().toISOString()
          const subagents = task.subagents.map((item) => (
            item.id === args.agentId ? { ...item, status: 'stopped' as const, endedAt: now } : item
          ))
          const interventions = task.interventions + 1
          tasks.save(ownerId, { ...task, subagents, interventions, updatedAt: now })
          tasks.appendBoard(ownerId, taskId, makeEntry('member', 'system', {
            agentId: agent.id,
            label: agent.label,
            status: 'stopped',
            stepId: agent.stepId,
          }))
          tasks.appendEvent(ownerId, taskId, {
            at: now,
            kind: 'intervention',
            text: `停止「${agent.label}」（第 ${interventions} 次介入）`,
            agentId: agent.id,
          })
          if (interventions >= (task.interventionLimit ?? TASK_LIMITS.interventions)) {
            return TOOL_RESULT(`已停止。这是第 ${interventions} 次介入，已到上限：不要再重派，需要继续则用 ask_main(extendInterventions=true) 申请追加 5 次。`)
          }
          return TOOL_RESULT('已停止。要重做就再派一个执行者，记得在说明里带上已经完成的结论。')
        },
      },
      {
        name: ORGANIZER_TOOLS.readBoard,
        label: '读任务板',
        description: '重读最新任务板：执行者刚写下的发现、卡点和进度。',
        parameters: Type.Object({}, { additionalProperties: false }),
        async execute() {
          return TOOL_RESULT(agentBoard(ownerId, taskId))
        },
      },
      {
        name: ORGANIZER_TOOLS.readMainContext,
        label: '读 Main 的对话',
        description: '接手消息附带的对话不够时，往前翻 Main 和用户的对话；这是目标与验收条件的唯一原始来源。',
        parameters: mainContextSchema,
        async execute(_id, params) {
          const args = params as MainContextArgs
          return TOOL_RESULT(await mainContextExcerpt(ownerId, botId, load(ownerId, taskId), args.before))
        },
      },
      {
        name: ORGANIZER_TOOLS.wakeMain,
        label: '把处理方案交给用户',
        description: '计划成形后调用：说明你理解的核心需求、会交付什么、需要用户拍板什么。用户会从 Main 那里听到这段话。',
        parameters: wakeMainSchema,
        async execute(_id, params) {
          const args = params as WakeMainArgs
          const task = load(ownerId, taskId)
          if (task.brief !== 'ready') throw new Error(`还没写目标和计划，先用 ${ORGANIZER_TOOLS.submitPlan} 写下来。`)
          if (reportedThisTurn) throw new Error('这一轮已经交过方案了；等用户回复或下次唤醒再更新。')
          const need = args.need.trim()
          const deliverable = args.deliverable.trim()
          const questions = args.questions?.map((question) => question.trim()).filter(Boolean)
          const plan = task.steps
            .map((step, index) => `${index + 1}. ${step.title}${step.dependsOn.length ? `（依赖 ${step.dependsOn.join('、')}）` : ''}`)
            .join('\n')
          reportedThisTurn = true
          tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'organizer', {
            text: `处理方案：${need} → 交付 ${deliverable}`,
          }))
          tasks.appendEvent(ownerId, taskId, {
            at: new Date().toISOString(),
            kind: 'reported',
            text: `已向用户说明处理方案：${deliverable.slice(0, 200)}`,
          })
          report(
            ownerId,
            botId,
            taskId,
            questions?.length ? 'question' : 'progress',
            planWake({ goal: task.goal, need, deliverable, plan, ...(questions?.length ? { questions } : {}) }),
          )
          return TOOL_RESULT('已交给 Main，用户会从它那里听到处理方案。接下来派干活执行者；这一轮结束前不要再叫它。')
        },
      },
      {
        name: ORGANIZER_TOOLS.askMain,
        label: '请用户决定',
        description: '遇到必须用户决定的事才用；会把任务挂起并把问题交给用户。',
        parameters: askSchema,
        async execute(_id, params) {
          const args = params as AskMainArgs
          const task = load(ownerId, taskId)
          if (args.extendInterventions) {
            const next = tasks.requestIntervention(ownerId, taskId, args.question.trim())
            tasks.appendEvent(ownerId, taskId, {
              at: next.updatedAt,
              kind: 'intervention',
              text: '等待用户授权追加 5 次介入',
            })
            if (next.interventionRequest) deps.onApproval?.(ownerId, botId, next.interventionRequest.id)
            return TOOL_RESULT('等待授权。', true)
          }
          tasks.save(ownerId, moveTask(task, 'waiting'))
          tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'organizer', {
            text: `等用户决定：${args.question.trim()}${args.options?.length ? `（${args.options.join(' / ')}）` : ''}`,
          }))
          const prompt = `${HIDDEN_TURN_MARK}你派出去的「${task.goal || '这件事'}」需要用户决定：${args.question.trim()}`
            + (args.options?.length ? `\n可以给出的选项：${args.options.join(' / ')}` : '')
            + '\n用你自己的话问用户，可以用 ask_user 给选项。不要提「组织者」或「任务」这些内部说法。'
          report(ownerId, botId, taskId, 'question', prompt)
          return TOOL_RESULT('已把问题交给用户，任务先挂起。', true)
        },
      },
      {
        name: ORGANIZER_TOOLS.replyMain,
        label: '回答用户的问题',
        description: '用户中途的问题，板上已经能答时直接回给 Main；不占 wake_main 的次数，也不改计划。',
        parameters: replySchema,
        async execute(_id, params) {
          const args = params as ReplyArgs
          const task = load(ownerId, taskId)
          const inquiry = task.inquiries?.find((item) => item.id === args.inquiryId)
          if (!inquiry) throw new Error('没有这个待回答的问题，可能已经答过了。')
          const answer = args.answer.trim()
          tasks.save(ownerId, settleInquiry(task, inquiry.id))
          tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'organizer', {
            text: `回答用户「${inquiry.quote.slice(0, 120)}」：${answer.slice(0, 600)}`,
          }))
          tasks.appendEvent(ownerId, taskId, {
            at: new Date().toISOString(),
            kind: 'answered',
            text: `回答用户问题：${inquiry.quote.slice(0, 120)}`,
          })
          report(ownerId, botId, taskId, 'reply', inquiryAnswerWake({ quote: inquiry.quote, answer, ok: true }))
          return TOOL_RESULT('已回给 Main。')
        },
      },
      {
        name: ORGANIZER_TOOLS.finishTask,
        label: '交付结果',
        description: '做完时调用：有验收就对照验收，没有就看用户问的事答到没有；结果要含实质内容。',
        parameters: finishSchema,
        async execute(_id, params) {
          const args = params as FinishArgs
          const task = load(ownerId, taskId)
          if (isTerminal(task.status)) return TOOL_RESULT('任务已结束，不会重复交付。', true)
          const now = new Date().toISOString()
          const next = tasks.save(ownerId, {
            ...moveTask(task, 'done', now),
            result: args.result.trim(),
            progress: { percent: 100, note: '已完成', at: now },
          })
          tasks.appendBoard(ownerId, taskId, makeEntry('progress', 'organizer', { percent: 100, note: '已完成' }))
          tasks.appendEvent(ownerId, taskId, { at: now, kind: 'finished', text: '任务完成' })
          report(ownerId, botId, taskId, 'completed', taskResultWake({
            goal: next.goal,
            status: 'done',
            result: args.result.trim(),
          }))
          return TOOL_RESULT('已交付，任务结束。', true)
        },
      },
    ]
  }

  async function deliverInquiryAnswer(
    ownerId: string,
    botId: string,
    taskId: string,
    agentId: string,
    inquiryId: string,
    outcome: 'done' | 'failed',
    result: string,
  ): Promise<void> {
    const current = load(ownerId, taskId)
    const agent = current.subagents.find((item) => item.id === agentId)
    const inquiry = current.inquiries?.find((item) => item.id === inquiryId)
    const now = new Date().toISOString()
    const ok = outcome === 'done'
    const status = ok ? 'done' as const : 'failed' as const
    let next: BotTask = {
      ...settleInquiry(current, inquiryId),
      subagents: current.subagents.map((item) => (
        item.id === agentId ? { ...item, status, endedAt: now, result: result.slice(0, 8000) } : item
      )),
      updatedAt: now,
    }
    // 问答快车道的执行者回答完，整个任务就算交付，不再留一个悬空任务。
    if (next.lane === 'ask' && !isTerminal(next.status)) {
      next = {
        ...moveTask(next, ok ? 'done' : 'failed', now),
        steps: next.steps.map((step) => ({ ...step, status: ok ? 'done' as const : 'failed' as const })),
        progress: { percent: 100, note: ok ? '已答复' : '没查出结果', at: now },
        ...(ok ? { result: result.slice(0, 8000) } : { error: result.slice(0, 400) || '没查出结果' }),
      }
    }
    tasks.save(ownerId, next)
    const label = agent?.label ?? agentId
    tasks.appendBoard(ownerId, taskId, makeEntry('member', 'system', { agentId, label, status, stepId: INQUIRY_STEP }))
    tasks.appendBoard(ownerId, taskId, makeEntry('finding', agentId, {
      agentId,
      text: `回答用户「${(inquiry?.quote ?? '').slice(0, 120)}」：${result.slice(0, 600)}`,
    }))
    tasks.appendEvent(ownerId, taskId, {
      at: now,
      kind: 'answered',
      text: `${label} ${ok ? '答复已送给 Main' : '没查出结果'}`,
      agentId,
    })
    if (next.lane === 'ask' && isTerminal(next.status)) {
      tasks.appendEvent(ownerId, taskId, { at: now, kind: 'finished', text: ok ? '问答完成' : '问答失败' })
    }
    if (!inquiry) return
    const askDone = next.lane === 'ask' && isTerminal(next.status)
    report(
      ownerId,
      botId,
      taskId,
      askDone ? (ok ? 'completed' : 'failed') : 'reply',
      inquiryAnswerWake({ quote: inquiry.quote, answer: result.slice(0, 4000), ok }),
    )
  }

  /** 问答快车道发现事情其实多步才能做完：把答案交回负责人，改由它统筹。 */
  async function escalate(
    ownerId: string,
    botId: string,
    taskId: string,
    agentId: string,
    reason: string,
    findings: string,
  ): Promise<void> {
    const current = load(ownerId, taskId)
    const agent = current.subagents.find((item) => item.id === agentId)
    const quote = current.inquiries?.find((item) => item.id === agent?.inquiryId)?.quote ?? current.goal
    const now = new Date().toISOString()
    const { lane: _lane, ...base } = agent?.inquiryId ? settleInquiry(current, agent.inquiryId) : current
    const summary = (findings || reason).slice(0, 8000)
    tasks.save(ownerId, {
      ...base,
      subagents: base.subagents.map((item) => (
        item.id === agentId ? { ...item, status: 'done' as const, endedAt: now, result: summary } : item
      )),
      updatedAt: now,
    })
    tasks.appendBoard(ownerId, taskId, makeEntry('member', 'system', {
      agentId,
      label: agent?.label ?? agentId,
      status: 'done',
      stepId: INQUIRY_STEP,
    }))
    tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'system', {
      text: `问答升级为完整任务：${reason.slice(0, 600)}`,
    }))
    if (findings.trim()) {
      tasks.appendBoard(ownerId, taskId, makeEntry('finding', agentId, { agentId, text: findings.trim().slice(0, 800) }))
    }
    tasks.appendEvent(ownerId, taskId, {
      at: now,
      kind: 'brief',
      text: `问答升级为完整任务：${reason.slice(0, 200)}`,
      agentId,
    })
    await organizerTurn(ownerId, botId, taskId, escalateWake({ question: quote, reason, findings, agentId }))
  }

  /** 进程重启后接着跑：有中断的执行者就恢复它们，没有就把现场交给负责人。 */
  async function resume(ownerId: string, botId: string, taskId: string): Promise<void> {
    const task = load(ownerId, taskId)
    if (task.status !== 'interrupted' || task.interventionRequest) return
    const orphans = task.subagents.filter((agent) => agent.status === 'interrupted')
    const done = task.steps.filter((step) => step.status === 'done').length
    const next = tasks.save(ownerId, moveTask(task, 'running'))
    tasks.appendEvent(ownerId, taskId, {
      at: new Date().toISOString(),
      kind: 'resumed',
      text: orphans.length
        ? `重启后继续跑：${orphans.map((agent) => agent.label).join('、')}`
        : '重启后交给负责人接着安排',
    })
    for (const agent of orphans) {
      const current = load(ownerId, taskId)
      tasks.save(ownerId, {
        ...current,
        subagents: current.subagents.map((item) => {
          if (item.id !== agent.id) return item
          const { endedAt: _ended, ...rest } = item
          return { ...rest, status: 'running' as const }
        }),
      })
      void runSubagent(ownerId, botId, taskId, agent.id, { kind: 'resume' }).catch(() => undefined)
    }
    if (!orphans.length) {
      await organizerTurn(ownerId, botId, taskId, resumeWake({ agents: [], done, total: next.steps.length }))
    }
  }

  async function organizerTurn(ownerId: string, botId: string, taskId: string, wake: string): Promise<string> {
    return deps.runExclusive(orgKey(taskId), async () => {
      let task = load(ownerId, taskId)
      if (isTerminal(task.status) || task.interventionRequest) return ''
      if (task.status === 'queued' || task.status === 'interrupted' || task.status === 'waiting') {
        task = tasks.save(ownerId, moveTask(task, 'running'))
        tasks.appendEvent(ownerId, taskId, { at: new Date().toISOString(), kind: 'started', text: '组织者接手' })
      }
      const dirs = store.taskDirs(ownerId, taskId)
      const botName = deps.botName(ownerId, botId)
      const session = await openSession({
        ownerId,
        botId,
        agentId: taskId,
        purpose: 'organizer',
        sessionDir: dirs.organizer.sessionDir,
        workDir: dirs.organizer.workDir,
        agentDir: dirs.organizer.agentDir,
        // 系统提示只有角色与原则，每次唤醒都一样，会话历史才能命中提示缓存；现场随唤醒消息给出。
        systemPrompt: () => organizerSystemPrompt({ botName, catalog: CAPABILITY_CATALOG }),
        customTools: organizerTools(ownerId, botId, taskId),
        noTools: 'all',
        allowTools: Object.values(ORGANIZER_TOOLS),
      })
      live.set(orgKey(taskId), session)
      try {
        tasks.appendEvent(ownerId, taskId, {
          at: new Date().toISOString(),
          kind: 'woken',
          text: wake.slice(0, 200),
        })
        const current = load(ownerId, taskId)
        const state = organizerStateBlock({
          goal: current.goal,
          acceptance: current.acceptance,
          brief: current.brief,
          board: agentBoard(ownerId, taskId),
          interventions: current.interventions,
          interventionLimit: current.interventionLimit ?? TASK_LIMITS.interventions,
          reportedToMain: tasks.events(ownerId, taskId).some((event) => event.kind === 'reported'),
          ...(current.inquiries?.length ? { inquiries: current.inquiries } : {}),
        })
        await session.send(`${state}\n\n${wake}`)
        return lastAssistantText(session)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const failed = load(ownerId, taskId)
        if (!isTerminal(failed.status)) {
          tasks.save(ownerId, { ...moveTask(failed, 'failed'), error: message.slice(0, 400) })
          tasks.appendEvent(ownerId, taskId, {
            at: new Date().toISOString(),
            kind: 'finished',
            text: `失败：${message}`,
          })
          report(ownerId, botId, taskId, 'failed', taskResultWake({ goal: failed.goal, status: 'failed', result: message }))
        }
        return ''
      } finally {
        live.delete(orgKey(taskId))
        session.dispose()
      }
    })
  }

  interface PostArgs { kind: 'finding' | 'blocker'; text: string; forUser?: string }
  interface AskOrganizerArgs { question: string }
  interface EscalateArgs { reason: string; findings: string }

  function subagentTools(
    ownerId: string,
    botId: string,
    taskId: string,
    agentId: string,
    onEscalate: ((reason: string, findings: string) => void) | undefined,
    direct = false,
  ): BotTool[] {
    const mainContextSchema = Type.Object({ before: Type.Optional(Type.Number({ minimum: 0 })) }, { additionalProperties: false })
    const askOrganizerSchema = Type.Object({ question: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false })
    const postSchema = Type.Object({
      kind: Type.Union([Type.Literal('finding'), Type.Literal('blocker')]),
      text: Type.String({ minLength: 1, maxLength: 800 }),
      ...(direct
        ? { forUser: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: FOR_USER_HINT })) }
        : {}),
    }, { additionalProperties: false })
    const escalateSchema = Type.Object({
      reason: Type.String({ minLength: 1, maxLength: 800, description: '为什么这不是一问一答能解决的：要改什么、要交付什么、要几个人做。' }),
      findings: Type.String({ maxLength: 4000, description: '你已经查到的东西：文件位置、结论、证据，负责人不必再查一遍。' }),
    }, { additionalProperties: false })

    const tools: BotTool[] = [
      {
        name: SUBAGENT_TOOLS.readBoard,
        label: '读任务板',
        description: '重读最新的任务板：计划、其他执行者的发现与卡点。开工消息里已经附了一份。',
        parameters: Type.Object({}, { additionalProperties: false }),
        async execute() {
          return TOOL_RESULT(agentBoard(ownerId, taskId, agentId))
        },
      },
      {
        name: SUBAGENT_TOOLS.readMainContext,
        label: '读 Main 的对话',
        description: '读用户和 Main 的原话（从派发那一刻往前），用来自行判断真正的问题，不必只信任务说明。',
        parameters: mainContextSchema,
        async execute(_id, params) {
          const args = params as MainContextArgs
          return TOOL_RESULT(await mainContextExcerpt(ownerId, botId, load(ownerId, taskId), args.before))
        },
      },
      {
        name: SUBAGENT_TOOLS.askOrganizer,
        label: '问负责人',
        description: '遇到方向、取舍或要不要继续这类拿不准的事时问负责人；它会用一两句话答复，你随后继续。',
        parameters: askOrganizerSchema,
        async execute(_id, params) {
          const args = params as AskOrganizerArgs
          const task = load(ownerId, taskId)
          const agent = task.subagents.find((item) => item.id === agentId)
          if (isTerminal(task.status)) {
            return TOOL_RESULT('任务已经结束，不用再问；直接收尾报告现状。')
          }
          const question = args.question.trim()
          tasks.appendBoard(ownerId, taskId, makeEntry('finding', agentId, {
            agentId,
            text: `问负责人：${question}`,
          }))
          const answer = await Promise.race([
            organizerTurn(ownerId, botId, taskId, subagentAskWake({ label: agent?.label ?? agentId, question })),
            new Promise<string>((resolve) => setTimeout(() => resolve(''), ASK_ORGANIZER_TIMEOUT_MS)),
          ])
          return TOOL_RESULT(answer.trim()
            ? `负责人：${answer.trim()}`
            : '负责人暂时没空答复。先按你判断最合理的方式继续，把不确定的地方写进报告。')
        },
      },
      {
        name: SUBAGENT_TOOLS.postBoard,
        label: '写任务板',
        description: '把有用的发现或卡住的原因写到板上，其他执行者能看到。',
        parameters: postSchema,
        async execute(_id, params) {
          const args = params as PostArgs
          const task = load(ownerId, taskId)
          const agent = task.subagents.find((item) => item.id === agentId)
          if (!agent) throw new Error('找不到这个执行者。')
          if (direct) noteForUser(ownerId, taskId, args.forUser, agentId)
          const now = new Date().toISOString()
          if (args.kind === 'finding') {
            tasks.appendBoard(ownerId, taskId, makeEntry('finding', agentId, { agentId, text: args.text.trim() }))
            return TOOL_RESULT('已记录，其他执行者和组织者都能看到。')
          }
          tasks.appendBoard(ownerId, taskId, makeEntry('blocker', agentId, { agentId, text: args.text.trim() }))
          tasks.appendEvent(ownerId, taskId, { at: now, kind: 'subagent', text: `卡住：${args.text.trim()}`, agentId })
          void organizerTurn(ownerId, botId, taskId, subagentResultWake({
            label: agent.label,
            agentId,
            status: 'failed',
            result: `执行者报告卡住了：${args.text.trim()}`,
          })).catch(() => undefined)
          return TOOL_RESULT('已记成阻塞，负责人会被叫醒。')
        },
      },
    ]

    if (onEscalate) {
      tools.push({
        name: SUBAGENT_TOOLS.escalate,
        label: '交给负责人统筹',
        description: '发现用户要的是多步才能做完的事（改文件、出交付物、要几个人做）时用：说明原因、附上已查到的东西，本轮随即结束。',
        parameters: escalateSchema,
        async execute(_id, params) {
          const args = params as EscalateArgs
          onEscalate(args.reason.trim(), args.findings.trim())
          return TOOL_RESULT('已交给负责人，你这一轮到此结束。', true)
        },
      })
    }

    return tools
  }

  type SubagentOpening =
    | { kind: 'fresh' }
    | { kind: 'resume' }
    | { kind: 'continue'; text: string; from: 'user' | 'organizer'; idleMinutes?: number }

  async function runSubagent(
    ownerId: string,
    botId: string,
    taskId: string,
    agentId: string,
    opening: SubagentOpening,
  ): Promise<void> {
    const dirs = store.taskDirs(ownerId, taskId)
    const task = load(ownerId, taskId)
    const agent = task.subagents.find((item) => item.id === agentId)
    if (!agent) return
    const botName = deps.botName(ownerId, botId)
    const inquiryQuote = agent.inquiryId
      ? task.inquiries?.find((item) => item.id === agent.inquiryId)?.quote
      : undefined
    const askLane = task.lane === 'ask' && !!agent.inquiryId
    const direct = isDirect(task, agentId)
    const role = agent.role ?? 'work'
    // 每次跑用一个 token 标记：被停掉或重派之后，旧的那次返回时不能再写状态。
    const run = Symbol(agentId)
    runs.set(agentId, run)
    slowState.delete(taskId)
    const taskText = agent.task ?? '（继续完成之前交给你的这件事）'

    let escalation: { reason: string; findings: string } | undefined
    let session: BotPiSession | undefined
    let outcome: 'done' | 'failed' = 'failed'
    let result = ''

    try {
      session = await openSession({
        ownerId,
        botId,
        agentId,
        purpose: 'sub',
        sessionDir: dirs.sub(agentId).sessionDir,
        workDir: dirs.sub(agentId).workDir,
        agentDir: dirs.sub(agentId).agentDir,
        // 系统提示只含这个执行者自己的说明，续做时不变；任务板随开工消息给出。
        systemPrompt: () => subagentSystemPrompt({
          botName,
          label: agent.label,
          task: taskText,
          role,
          ...(inquiryQuote ? { inquiry: inquiryQuote } : {}),
          ...(askLane ? { lane: 'ask' } : {}),
          ...(direct ? { direct: true } : {}),
        }),
        customTools: [
          ...subagentTools(
            ownerId,
            botId,
            taskId,
            agentId,
            askLane ? (reason, findings) => { escalation = { reason, findings } } : undefined,
            direct,
          ),
          ...(deps.web
            ? createWebResearchTools(deps.web, direct
              ? { onForUser: (text) => noteForUser(ownerId, taskId, text, agentId) }
              : {})
            : []),
        ],
        noTools: 'all',
        allowTools: [
          ...SUBAGENT_TOOL_NAMES,
          ...Object.values(SUBAGENT_TOOLS).filter((name) => askLane || name !== SUBAGENT_TOOLS.escalate),
          ...(deps.web ? WEB_TOOL_NAMES : []),
        ],
      })
      if (runs.get(agentId) !== run) return
      live.set(agentId, session)

      const board = agentBoard(ownerId, taskId, agentId)
      await session.send(
        opening.kind === 'fresh'
          ? subagentOpening({ kind: 'fresh', task: taskText, board })
          : opening.kind === 'resume'
            ? subagentOpening({ kind: 'resume', board })
            : subagentOpening({
                kind: 'continue',
                text: opening.text,
                board,
                from: opening.from,
                ...(opening.idleMinutes === undefined ? {} : { idleMinutes: opening.idleMinutes }),
              }),
      )
      result = lastAssistantText(session) || '（执行者没有输出文字，可能只改了文件）'
      outcome = 'done'
    } catch (error) {
      result = error instanceof Error ? error.message : String(error)
      outcome = 'failed'
    } finally {
      if (live.get(agentId) === session) live.delete(agentId)
      session?.dispose()
    }

    if (runs.get(agentId) !== run) return
    runs.delete(agentId)

    const current = load(ownerId, taskId)
    // 执行者被用户停掉了：结果作废，不写状态，也不叫醒负责人。
    if (current.subagents.find((item) => item.id === agentId)?.status === 'stopped') return
    if (escalation) {
      await escalate(ownerId, botId, taskId, agentId, escalation.reason, escalation.findings)
      return
    }
    const latest = current.subagents.find((item) => item.id === agentId)
    if (latest?.inquiryId) {
      await deliverInquiryAnswer(ownerId, botId, taskId, agentId, latest.inquiryId, outcome, result)
      return
    }
    if (isTerminal(current.status)) return

    const now = new Date().toISOString()
    const subagents = current.subagents.map((item) => (
      item.id === agentId
        ? { ...item, status: outcome === 'done' ? 'done' as const : 'failed' as const, endedAt: now, result: result.slice(0, 8000) }
        : item
    ))
    const stepId = latest?.stepId ?? agent.stepId
    const steps = current.steps.map((step) => (
      step.id === stepId && outcome === 'done' ? { ...step, status: 'done' as const } : step
    ))
    const next = tasks.save(ownerId, {
      ...current,
      subagents,
      steps,
      updatedAt: now,
      progress: {
        percent: progressFromSteps(steps),
        note: `${agent.label} ${outcome === 'done' ? '完成' : '失败'}`,
        at: now,
      },
    })
    tasks.appendBoard(ownerId, taskId, makeEntry('member', 'system', {
      agentId,
      label: agent.label,
      status: next.subagents.find((item) => item.id === agentId)?.status ?? 'failed',
      stepId,
    }))
    if (outcome === 'done') {
      tasks.appendBoard(ownerId, taskId, makeEntry('done', agentId, { agentId, result: result.slice(0, 8000) }))
    }
    tasks.appendEvent(ownerId, taskId, {
      at: now,
      kind: 'subagent',
      text: `${agent.label} ${outcome === 'done' ? '完成' : '失败'}`,
      agentId,
    })
    if (allStepsSettled(next.steps)) {
      tasks.appendBoard(ownerId, taskId, makeEntry('decision', 'system', { text: '所有步骤已结束，等组织者交付' }))
    }
    await organizerTurn(ownerId, botId, taskId, subagentResultWake({
      label: agent.label,
      agentId,
      status: outcome,
      result: result.slice(0, 4000),
    }))
  }

  function lastAssistantText(session: BotPiSession): string {
    const messages = session.messages()
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (!message || message.role !== 'assistant') continue
      const text = message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('\n')
        .trim()
      if (text) return text
    }
    return ''
  }

  function lastUserText(history: PiHistoryMessage[]): string {
    for (let index = history.length - 1; index >= 0; index--) {
      const message = history[index]
      if (!message || message.role !== 'user') continue
      const text = message.content
        .flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []))
        .join(' ')
        .trim()
      if (text && !text.startsWith(HIDDEN_TURN_MARK)) return text
    }
    return ''
  }

  async function pulsesOf(ownerId: string, task: BotTask) {
    const dirs = store.taskDirs(ownerId, task.id)
    const pulses: {
      agentId: string
      label: string
      stepId: string
      startedAt: string
      lastActiveAt?: number
      lastTool?: string
    }[] = []
    for (const agent of task.subagents) {
      if (agent.status !== 'running') continue
      const sessionDirs = dirs.sub(agent.id)
      const writeAt = lastWriteAt(sessionDirs.sessionDir)
      let cached = pulseCache.get(agent.id)
      // 会话文件变了才重读历史：巡检每 30 秒跑一次，不能每次都把 JSONL 全读一遍。
      if (writeAt !== undefined && cached?.writeAt !== writeAt) {
        const messages = await readMessages(sessionDirs).catch(() => [])
        const lastTool = messages
          .flatMap((message) => message.content)
          .filter((part) => part.type === 'toolCall')
          .at(-1)?.name
        cached = { writeAt, ...(lastTool ? { lastTool } : {}) }
        pulseCache.set(agent.id, cached)
      }
      pulses.push({
        agentId: agent.id,
        label: agent.label,
        stepId: agent.stepId,
        startedAt: agent.startedAt,
        ...(cached ? { lastActiveAt: cached.writeAt } : {}),
        ...(cached?.lastTool ? { lastTool: cached.lastTool } : {}),
      })
    }
    return pulses
  }

  function lastActivityAt(task: BotTask): string | undefined {
    const times = task.subagents
      .flatMap((agent) => [agent.startedAt, agent.endedAt ?? ''])
      .map((time) => Date.parse(String(time)))
      .filter((time) => !Number.isNaN(time))
    for (const agent of task.subagents) {
      const cached = pulseCache.get(agent.id)
      if (cached) times.push(cached.writeAt)
    }
    return times.length ? new Date(Math.max(...times)).toISOString() : undefined
  }

  function checkTime(ownerId: string, botId: string, listed: BotTask): void {
    const task = load(ownerId, listed.id)
    const alert = dueTimeAlert(task, { now: new Date(), lastActivityAt: lastActivityAt(task) })
    if (!alert) return
    tasks.save(ownerId, markTimeAlert(task, alert.key))
    tasks.appendEvent(ownerId, task.id, {
      at: new Date().toISOString(),
      kind: 'intervention',
      text: `时间提醒：${alert.text}`,
    })
    void organizerTurn(ownerId, botId, task.id, timeAlertWake(alert)).catch(() => undefined)
  }

  function raiseFlag(ownerId: string, botId: string, taskId: string, key: string, text: string): void {
    if (flagged.has(key)) return
    flagged.add(key)
    tasks.appendBoard(ownerId, taskId, makeEntry('blocker', 'pacer', { agentId: 'pacer', text: text.slice(0, 800) }))
    tasks.appendEvent(ownerId, taskId, {
      at: new Date().toISOString(),
      kind: 'intervention',
      text: `巡检报告停滞：${text}`,
    })
    void organizerTurn(ownerId, botId, taskId, pacerStallWake(text)).catch(() => undefined)
  }

  function superviseFlag(
    ownerId: string,
    botId: string,
    taskId: string,
    agentId: string,
    key: string,
    text: string,
  ): void {
    if (flagged.has(key)) return
    flagged.add(key)
    tasks.appendBoard(ownerId, taskId, makeEntry('blocker', 'pacer', { agentId: 'pacer', text: text.slice(0, 800) }))
    tasks.appendEvent(ownerId, taskId, {
      at: new Date().toISOString(),
      kind: 'intervention',
      text: `巡检报告停滞，交给监督者：${text}`,
      agentId,
    })
    void superviseTurn(ownerId, botId, taskId, agentId, text)
      .catch((error) => console.warn('[Proma Bot] 监督者处理失败', taskId, error))
  }

  function supervisorTools(ownerId: string, botId: string, taskId: string, agentId: string): BotTool[] {
    const textSchema = Type.Object({ text: Type.String({ minLength: 1, maxLength: 800 }) }, { additionalProperties: false })
    const reasonSchema = Type.Object({ reason: Type.String({ minLength: 1, maxLength: 800 }) }, { additionalProperties: false })
    const escalateSchema = Type.Object({
      reason: Type.String({ minLength: 1, maxLength: 800 }),
      findings: Type.String({ maxLength: 4000 }),
    }, { additionalProperties: false })

    /** 每次动手前重读：执行者可能刚刚自己收尾了，那就不该再介入。 */
    const current = (): { task: BotTask; agent: BotTask['subagents'][number] } => {
      const task = load(ownerId, taskId)
      const agent = task.subagents.find((item) => item.id === agentId)
      if (!agent || agent.status !== 'running') {
        throw new Error('它已经结束了，不需要再处理；直接结束这一轮。')
      }
      return { task, agent }
    }

    const tools: BotTool[] = [
      {
        name: SUPERVISOR_TOOLS.readTrail,
        label: '看执行轨迹',
        description: '看这个执行者最后说了什么、调用了哪些工具（不含工具返回的内容）。',
        parameters: Type.Object({}, { additionalProperties: false }),
        async execute() {
          const messages = await readMessages(store.taskDirs(ownerId, taskId).sub(agentId)).catch(() => [])
          return TOOL_RESULT(renderTrail(messages))
        },
      },
      {
        name: SUPERVISOR_TOOLS.nudge,
        label: '插一句指示',
        description: '往还在跑的执行者里插一句具体指示，它下次调用模型前读到。',
        parameters: textSchema,
        async execute(_id, params) {
          const args = params as { text: string }
          const { agent } = current()
          const steered = await live.get(agent.id)?.steer(`负责盯进度的人提醒你：${args.text.trim()}`) ?? false
          tasks.appendEvent(ownerId, taskId, {
            at: new Date().toISOString(),
            kind: 'intervention',
            agentId,
            text: steered ? `监督者插话：${args.text.trim().slice(0, 200)}` : '监督者插话未送达',
          })
          return TOOL_RESULT(
            steered ? '已插话。' : `没送到，它的会话可能已经卡死；考虑用 ${SUPERVISOR_TOOLS.restart}。`,
            steered,
          )
        },
      },
      {
        name: SUPERVISOR_TOOLS.restart,
        label: '停掉后接着做',
        description: '停掉它当前这一轮，让它在原会话里接着做；它记得之前查到的东西。计入介入次数。',
        parameters: textSchema,
        async execute(_id, params) {
          const args = params as { text: string }
          const { task, agent } = current()
          const limit = task.interventionLimit ?? TASK_LIMITS.interventions
          if (task.interventions >= limit) {
            throw new Error(`介入次数已用完，不能再重来；插话或用 ${SUPERVISOR_TOOLS.giveUp} 交代清楚。`)
          }
          endRun(agent.id)
          const now = new Date().toISOString()
          const next = tasks.save(ownerId, { ...task, interventions: task.interventions + 1, updatedAt: now })
          tasks.appendEvent(ownerId, taskId, {
            at: now,
            kind: 'intervention',
            text: `监督者让「${agent.label}」重来（第 ${next.interventions} 次介入）`,
            agentId,
          })
          reviveAgent(
            ownerId,
            botId,
            next,
            agent.id,
            { ...(agent.inquiryId ? { inquiryId: agent.inquiryId } : {}) },
            { kind: 'continue', text: args.text.trim(), from: 'organizer' },
          )
          return TOOL_RESULT('已让它接着做。', true)
        },
      },
      {
        name: SUPERVISOR_TOOLS.giveUp,
        label: '交代查不出来',
        description: '确实查不出来时用：停掉它，把卡在哪交给 Main 如实告诉用户。',
        parameters: reasonSchema,
        async execute(_id, params) {
          const args = params as { reason: string }
          const { agent } = current()
          if (!agent.inquiryId) throw new Error('它不是回答用户的问题，不能这样交代。')
          endRun(agent.id)
          await deliverInquiryAnswer(ownerId, botId, taskId, agent.id, agent.inquiryId, 'failed', args.reason.trim())
          return TOOL_RESULT('已交给 Main。', true)
        },
      },
    ]

    const task = load(ownerId, taskId)
    if (task.lane === 'ask' && !isTerminal(task.status)) {
      tools.push({
        name: SUPERVISOR_TOOLS.escalate,
        label: '转成完整任务',
        description: '用户要的其实是多步才能做完的事：停掉它，把已经查到的东西交给负责人统筹。',
        parameters: escalateSchema,
        async execute(_id, params) {
          const args = params as EscalateArgs
          const { agent } = current()
          endRun(agent.id)
          void escalate(ownerId, botId, taskId, agent.id, args.reason.trim(), args.findings.trim())
            .catch(() => undefined)
          return TOOL_RESULT('已交给负责人。', true)
        },
      })
    }
    return tools
  }

  async function superviseTurn(
    ownerId: string,
    botId: string,
    taskId: string,
    agentId: string,
    flag: string,
  ): Promise<void> {
    await deps.runExclusive(supKey(taskId), async () => {
      const task = load(ownerId, taskId)
      const agent = task.subagents.find((item) => item.id === agentId)
      if (!agent || agent.status !== 'running') return
      const dirs = store.taskDirs(ownerId, taskId)
      const tools = supervisorTools(ownerId, botId, taskId, agentId)
      const session = await openSession({
        ownerId,
        botId,
        agentId: taskId,
        purpose: 'pacer',
        sessionDir: dirs.pacer.sessionDir,
        workDir: dirs.pacer.workDir,
        agentDir: dirs.pacer.agentDir,
        systemPrompt: () => supervisorSystemPrompt({ botName: deps.botName(ownerId, botId) }),
        customTools: tools,
        noTools: 'all',
        allowTools: tools.map((tool) => tool.name),
      })
      live.set(supKey(taskId), session)
      try {
        const question = task.inquiries?.find((item) => item.id === agent.inquiryId)?.quote ?? task.goal
        const limit = task.interventionLimit ?? TASK_LIMITS.interventions
        await session.send(supervisorWake({
          flag,
          question,
          agentId,
          interventionsLeft: Math.max(0, limit - task.interventions),
        }))
      } finally {
        if (live.get(supKey(taskId)) === session) live.delete(supKey(taskId))
        session.dispose()
      }
    })
  }

  function slowOf(task: BotTask): boolean {
    const state = slowState.get(task.id)
    return !!state?.slow && state.key === runningKey(task) && !live.has(orgKey(task.id)) && !live.has(supKey(task.id))
  }

  function updateSlow(ownerId: string, botId: string, task: BotTask, slow: boolean): void {
    const key = runningKey(task)
    const previous = slowState.get(task.id)
    if (previous?.key === key && previous.slow === slow) return
    slowState.set(task.id, { key, slow })
    if (previous?.slow !== slow) {
      try {
        deps.onActivity?.(ownerId, botId)
      } catch {
        // 推送失败不影响巡检。
      }
    }
  }

  async function watchAgents(ownerId: string, botId: string, task: BotTask, now: number, seen: Set<string>): Promise<void> {
    const pulses = await pulsesOf(ownerId, task)
    for (const pulse of pulses) seen.add(pulse.agentId)
    if (!isTerminal(task.status)) {
      const progress = pulseProgress(task, pulses, now)
      if (progress.note !== task.progress?.note || progress.percent !== task.progress?.percent) {
        const fresh = load(ownerId, task.id)
        tasks.save(ownerId, { ...fresh, progress: { ...progress, at: new Date(now).toISOString() } })
        if (progress.percent !== task.progress?.percent) {
          tasks.appendBoard(ownerId, task.id, makeEntry('progress', 'pacer', progress))
        }
      }
    }
    const busy = live.has(orgKey(task.id)) || live.has(supKey(task.id))
    updateSlow(ownerId, botId, task, !busy && taskIsSlow(pulses, now))
    if (busy) return
    for (const pulse of stalledAgents(pulses, now)) {
      const key = `stall:${pulse.agentId}@${pulse.lastActiveAt ?? pulse.startedAt}`
      // Main 直派的执行者由监督者处理；任务里的执行者交给负责人。
      if (isDirect(task, pulse.agentId)) {
        superviseFlag(ownerId, botId, task.id, pulse.agentId, key, stallFlagText(pulse, now))
      } else {
        raiseFlag(ownerId, botId, task.id, key, stallFlagText(pulse, now))
      }
    }
  }

  async function tick(): Promise<void> {
    if (ticking) return
    ticking = true
    try {
      const ownerId = deps.currentOwner
        ? await deps.currentOwner()
        : (await import('../bot-owner')).getBotOwnerId()
      if (!ownerId) return
      flushOutbox(ownerId, false)
      const now = clock()
      const seen = new Set<string>()
      const watched = new Set<string>()
      const hasRunning = (task: BotTask): boolean => task.subagents.some((agent) => agent.status === 'running')

      for (const bot of store.list(ownerId)) {
        for (const listed of tasks.list(ownerId, bot.id)) {
          // 已交付但还有追问的应答者在跑：也算在跑，只是不再检查时间与步骤。
          if (isTerminal(listed.status)) {
            if (!hasRunning(listed)) continue
            watched.add(listed.id)
            await watchAgents(ownerId, bot.id, listed, now, seen)
            continue
          }
          if (listed.status !== 'running' && listed.status !== 'waiting') continue
          checkTime(ownerId, bot.id, listed)
          const task = load(ownerId, listed.id)
          if (task.status !== 'running') continue
          if (!hasRunning(task)) {
            const steps = unattendedSteps(task, { organizerBusy: live.has(orgKey(task.id)), now })
            if (steps.length) {
              raiseFlag(ownerId, bot.id, task.id, `idle:${task.id}@${task.updatedAt}`, unattendedFlagText(steps))
            }
            continue
          }
          watched.add(task.id)
          await watchAgents(ownerId, bot.id, task, now, seen)
        }
      }

      // 已经不存在的执行者/任务，缓存一并清掉。
      for (const id of [...pulseCache.keys()]) if (!seen.has(id)) pulseCache.delete(id)
      for (const id of [...slowState.keys()]) if (!watched.has(id)) slowState.delete(id)
    } finally {
      ticking = false
    }
  }

  interface StartTaskArgs { context?: string; kind: 'question' | 'work'; title: string }
  interface SendToTaskArgs { taskId: string; text: string; userQuote?: string; kind?: 'question' | 'change'; title?: string }
  interface TaskIdArgs { taskId: string }

  function mainTools(
    ownerId: string,
    botId: string,
    turn: { userSpoke: () => boolean } = { userSpoke: () => true },
  ): BotTool[] {
    // 用户没说话（汇报回灌进来的那一轮）时，工具返回带 terminate，模型不必再组织语言。
    const relayResult = (text: string) => TOOL_RESULT(text, !turn.userSpoke())
    const startSchema = Type.Object({
      context: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: '用户提出这件事的那句原话片段，原样复制，不要改写。' })),
      kind: Type.Union([Type.Literal('question'), Type.Literal('work')], {
        description: 'question：用户只想知道一个答案（看代码、查资料、看文件里写了什么），不改东西、不出文件，一个执行者直接查完答你，快得多；work：要改代码、做交付物、多步完成的事。拿不准就选 question，执行者发现事情变大会自己转成 work。',
      }),
      title: Type.String({ minLength: 1, maxLength: 40, description: '给用户看的短标题：动词 + 对象，不超过 20 字，如「核对 SQLite 最新版本」。界面状态栏会显示它。' }),
    }, { additionalProperties: false })
    const sendSchema = Type.Object({
      taskId: Type.String({ minLength: 1, maxLength: 40 }),
      text: Type.String({ minLength: 1, maxLength: 2000 }),
      userQuote: Type.Optional(Type.String({ minLength: 1, maxLength: 600 })),
      kind: Type.Optional(Type.Union([Type.Literal('question'), Type.Literal('change')])),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
    }, { additionalProperties: false })
    const stopSchema = Type.Object({ taskId: Type.String({ minLength: 1, maxLength: 40 }) }, { additionalProperties: false })
    const boardSchema = Type.Object({ taskId: Type.String({ minLength: 1, maxLength: 40 }) }, { additionalProperties: false })

    function owned(taskId: string): BotTask {
      const task = load(ownerId, taskId)
      if (task.botId !== botId) throw new Error('这个任务不属于当前 Bot。')
      return task
    }

    /** 任务还在跑：把问题挂上去，负责人来答。 */
    async function askRunning(task: BotTask, note: string, quote: string | undefined, title: string | undefined) {
      const { task: next, inquiry } = addInquiry(task, quote ?? note, undefined, title)
      tasks.save(ownerId, next)
      tasks.appendBoard(ownerId, task.id, makeEntry('decision', 'system', {
        text: `用户问（${inquiry.id}）：${inquiry.quote}`,
      }))
      tasks.appendEvent(ownerId, task.id, {
        at: inquiry.askedAt,
        kind: 'intervention',
        text: `用户提问：${inquiry.quote.slice(0, 200)}`,
      })
      const wake = userQuestionWake({ inquiryId: inquiry.id, note, ...(quote ? { quote } : {}) })
      if (task.interventionRequest) {
        return relayResult('已记下；任务在等授权，授权后负责人会处理这个问题。')
      }
      const session = live.get(orgKey(task.id))
      const steered = session ? await session.steer(wake) : false
      if (!steered) void organizerTurn(ownerId, botId, task.id, wake).catch(() => undefined)
      return relayResult('已转给负责人；有答案会叫醒你。')
    }

    /** 任务已经交付：交给做过这件事的执行者带着原上下文回答。 */
    function askFinished(task: BotTask, note: string, quote: string | undefined, title: string | undefined) {
      const question = quote ?? note
      const text = quote && quote !== note ? `${quote}\n\n（Main 的理解：${note}）` : question
      const answering = task.subagents.find((agent) => agent.status === 'running' && agent.inquiryId && live.has(agent.id))
      if (answering) {
        return live.get(answering.id)!.steer(`用户又补了一个问题，在同一份答案里一并回答：\n${text}`)
          .then((steered) => {
            if (!steered) return askFinishedFresh(load(ownerId, task.id), question, text, title)
            tasks.appendEvent(ownerId, task.id, {
              at: new Date().toISOString(),
              kind: 'intervention',
              text: `用户补充追问：${question.slice(0, 200)}`,
              agentId: answering.id,
            })
            return relayResult(`已补给正在回答的「${answering.label}」，它会在同一份答案里一并回答。`)
          })
      }
      return askFinishedFresh(task, question, text, title)
    }

    function askFinishedFresh(task: BotTask, question: string, text: string, title: string | undefined) {
      const { task: next, inquiry } = addInquiry(task, question, undefined, title)
      tasks.save(ownerId, next)
      tasks.appendEvent(ownerId, task.id, {
        at: inquiry.askedAt,
        kind: 'intervention',
        text: `用户追问：${inquiry.quote.slice(0, 200)}`,
      })
      const veteran = [...next.subagents]
        .filter((agent) => agent.status === 'done')
        .sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''))[0]
      if (veteran) {
        reviveAgent(ownerId, botId, next, veteran.id, { inquiryId: inquiry.id }, {
          kind: 'continue',
          text,
          from: 'user',
        })
        return relayResult(`已交给做过这件事的「${veteran.label}」带着原上下文回答；答案到了会叫醒你。`)
      }
      const previous = (task.result ?? task.error ?? '').slice(0, 2400)
      spawnInquiryAgent(ownerId, botId, next, inquiry.id, '回答追问', [
        askLaneTask({ question: text }),
        ...(previous ? ['', '这个任务之前的交付结果：', '<previous_result>', previous, '</previous_result>'] : []),
      ].join('\n'))
      return relayResult('已派人带着上次的结果去查；答案到了会叫醒你。')
    }

    /** 纯问答的开新任务：一个执行者直接查完回答，比走完整任务快得多。 */
    function startAsk(history: PiHistoryMessage[], context: string | undefined, title: string | undefined) {
      const cursor = history.length
      const previous = tasks.list(ownerId, botId)
        .find((task) => task.mainCursor !== undefined && task.mainCursor <= cursor)?.mainCursor
      const contextStart = findContextStart(history, context) ?? defaultContextStart(cursor, previous)
      const question = (lastUserText(history) || context || '（见对话）').slice(0, 600)
      const created = tasks.create(ownerId, botId, {
        goal: `回答：${question.slice(0, 200)}`,
        steps: [{ id: 'step_0', title: title ?? '查清并回答', status: 'ongoing', dependsOn: [] }],
        mainCursor: cursor,
        contextStart,
        ...(title ? { title } : {}),
      })
      const running = { ...moveTask(created, 'running'), lane: 'ask' as const }
      const { task, inquiry } = addInquiry(running, question, undefined, title)
      tasks.save(ownerId, task)
      tasks.appendEvent(ownerId, task.id, {
        at: new Date().toISOString(),
        kind: 'created',
        text: `用户提问：${question.slice(0, 200)}`,
      })
      tasks.appendBoard(ownerId, task.id, makeEntry('plan', 'system', { steps: task.steps }))
      const excerpt = clipTail(renderConversationExcerpt(history.slice(contextStart, cursor)), ASK_EXCERPT_CHARS)
      spawnInquiryAgent(ownerId, botId, task, inquiry.id, title ?? '查清并回答', askLaneTask({
        question,
        ...(excerpt ? { excerpt } : {}),
      }))
      return TOOL_RESULT(`${task.id}（问答：一个执行者正在直接查，答案到了会叫醒你；它发现事情变大会自己转成完整任务）`)
    }

    return [
      {
        name: TASK_TOOLS.startTask,
        label: '派一个任务',
        description: '把需要查、需要做的事交出去，每次都要选 kind：question 是纯问答，一个执行者直接查完答你；work 交给负责人统筹。它不接收目标和验收条件：负责人会读你和用户的对话再确认。',
        parameters: startSchema,
        async execute(_id, params) {
          const args = params as StartTaskArgs
          const history = await readMessages(store.dirs(ownerId, botId)).catch(() => [])
          const title = args.title.trim() || undefined
          if (args.kind === 'question') return startAsk(history, args.context?.trim(), title)
          const cursor = history.length
          const previous = tasks.list(ownerId, botId)
            .find((task) => task.mainCursor !== undefined && task.mainCursor <= cursor)?.mainCursor
          const contextStart = findContextStart(history, args.context) ?? defaultContextStart(cursor, previous)
          const task = tasks.create(ownerId, botId, {
            mainCursor: cursor,
            contextStart,
            ...(title ? { title } : {}),
          })
          tasks.appendEvent(ownerId, task.id, {
            at: new Date().toISOString(),
            kind: 'created',
            text: '用户提出任务',
          })
          tasks.appendBoard(ownerId, task.id, makeEntry('plan', 'system', { steps: task.steps }))
          const excerpt = clipTail(renderConversationExcerpt(history.slice(contextStart, cursor)), INTAKE_EXCERPT_CHARS)
          void organizerTurn(ownerId, botId, task.id, intakeWake({
            excerpt,
            from: contextStart + 1,
            to: cursor,
            earlier: contextStart,
          })).catch(() => undefined)
          return TOOL_RESULT(task.id)
        },
      },
      {
        name: TASK_TOOLS.sendToTask,
        label: '给任务补充要求',
        description: '用户的新要求或追问与某个任务有关时用它：在跑的会转给负责人；已交付的任务追问（kind=question）由做过的执行者带着原上下文回答，要修改则重新打开。不相关就自己处理。',
        parameters: sendSchema,
        async execute(_id, params) {
          const args = params as SendToTaskArgs
          const task = owned(args.taskId)
          const note = args.text.trim()
          const quote = args.userQuote?.trim()
          const title = args.title?.trim() || undefined

          if (args.kind === 'question') {
            return isTerminal(task.status)
              ? askFinished(task, note, quote, title)
              : askRunning(task, note, quote, title)
          }

          if (task.status === 'stopped') {
            throw new Error('这个任务被用户停掉了，不能重开；需要的话用 start_task 开新任务。')
          }

          // 已交付/失败的任务：带着原上下文重开，比另开一个准。
          if (task.status === 'done' || task.status === 'failed') {
            const previous = (task.result ?? task.error)?.slice(0, 2000)
            const now = new Date().toISOString()
            const history = await readMessages(store.dirs(ownerId, botId)).catch(() => [])
            const contextStart = findContextStart(history, quote) ?? task.contextStart
            const { lane: _lane, ...reopened } = reopenTask(task, now)
            tasks.save(ownerId, {
              ...reopened,
              mainCursor: history.length,
              ...(contextStart === undefined ? {} : { contextStart }),
            })
            tasks.appendEvent(ownerId, task.id, {
              at: now,
              kind: 'reopened',
              text: `用户要修改：${note.slice(0, 200)}`,
            })
            tasks.appendBoard(ownerId, task.id, makeEntry('decision', 'system', {
              text: `重新打开，用户要修改：${(quote ?? note).slice(0, 600)}`,
            }))
            void organizerTurn(ownerId, botId, task.id, reopenWake({
              note,
              ...(quote ? { quote } : {}),
              ...(previous ? { previous } : {}),
            })).catch(() => undefined)
            return relayResult('已交回原负责人重新打开，它会带着上次的上下文改。')
          }

          if (task.interventionRequest) {
            tasks.appendBoard(ownerId, task.id, makeEntry('decision', 'system', { text: `用户补充：${note.slice(0, 600)}` }))
            return relayResult('已记录；追加额度需在授权卡上确认。')
          }

          const quoted = quote ? `${quote}\n（Main 的理解：${note}）` : note

          if (task.lane === 'ask') {
            const agent = task.subagents.find((item) => item.status === 'running' && live.has(item.id))
            const steered = agent ? await live.get(agent.id)!.steer(`用户补充：${quoted}`) : false
            if (steered) {
              tasks.appendEvent(ownerId, task.id, {
                at: new Date().toISOString(),
                kind: 'intervention',
                text: `用户补充：${note.slice(0, 200)}`,
              })
              return relayResult('已插给正在查的执行者。')
            }
          }

          // 汇报回灌回来的那一轮里，Main 的补充是它自己的判断：先给负责人，再给执行者。
          if (!turn.userSpoke()) {
            tasks.appendBoard(ownerId, task.id, makeEntry('decision', 'system', { text: `Main 补充：${note.slice(0, 600)}` }))
            tasks.appendEvent(ownerId, task.id, {
              at: new Date().toISOString(),
              kind: 'intervention',
              text: `Main 补充：${note.slice(0, 200)}`,
            })
            const organizer = live.get(orgKey(task.id))
            if (organizer && await organizer.steer(userInterjectWake({ note, ...(quote ? { quote } : {}) }))) {
              return relayResult('ok')
            }
            let delivered = false
            for (const agent of task.subagents.filter((item) => item.status === 'running' && live.has(item.id))) {
              delivered = await live.get(agent.id)!.steer(`Main 转来与用户需求相关的补充：${quoted}`) || delivered
            }
            if (delivered) return relayResult('ok')
          }

          const wake = userInterjectWake({ note, ...(quote ? { quote } : {}) })
          const session = live.get(orgKey(task.id))
          const steered = session ? await session.steer(wake) : false
          if (!steered) void organizerTurn(ownerId, botId, task.id, wake).catch(() => undefined)
          tasks.appendEvent(ownerId, task.id, {
            at: new Date().toISOString(),
            kind: 'intervention',
            text: `用户补充：${note.slice(0, 200)}`,
          })
          return relayResult('ok')
        },
      },
      {
        name: TASK_TOOLS.stopTask,
        label: '停止任务',
        description: '用户要求停下时用它；停止后不再继续，也不自动重跑。',
        parameters: stopSchema,
        async execute(_id, params) {
          const args = params as TaskIdArgs
          const task = owned(args.taskId)
          if (isTerminal(task.status)) return TOOL_RESULT('这个任务已经结束了。')
          for (const agent of task.subagents) {
            if (agent.status !== 'running') continue
            live.get(agent.id)?.dispose()
            live.delete(agent.id)
          }
          live.get(orgKey(task.id))?.dispose()
          live.delete(orgKey(task.id))
          const now = new Date().toISOString()
          const subagents = task.subagents.map((agent) => (
            agent.status === 'running' ? { ...agent, status: 'stopped' as const, endedAt: now } : agent
          ))
          tasks.save(ownerId, { ...moveTask(task, 'stopped', now), subagents })
          tasks.appendEvent(ownerId, task.id, { at: now, kind: 'stopped', text: '用户停止' })
          return TOOL_RESULT('已停止。')
        },
      },
      {
        name: TASK_TOOLS.listTasks,
        label: '列出任务',
        description: '看这个 Bot 有哪些任务、各自什么状态。',
        parameters: Type.Object({}, { additionalProperties: false }),
        async execute() {
          const all = tasks.list(ownerId, botId)
          if (!all.length) return TOOL_RESULT('目前没有任务。')
          const lines = all.slice(0, 10).map((task) => (
            `· ${task.id} ${task.status}${task.lane === 'ask' ? ' 问答' : ''} ${(task.goal || '需求研究中').slice(0, 40)}`
          ))
          return TOOL_RESULT(lines.join('\n'))
        },
      },
      {
        name: TASK_TOOLS.readBoard,
        label: '看任务进度',
        description: '用户问「做到哪了」或问已交付任务的细节时先看它：在跑的给进度，结束的附完整交付结果。',
        parameters: boardSchema,
        async execute(_id, params) {
          const args = params as TaskIdArgs
          const task = owned(args.taskId)
          const view = tasks.board(ownerId, task.id)
          const status = task.status === 'interrupted'
            ? '\n状态：上次退出时被打断。重启后会自动按原会话接着跑；如果它停在原地，让负责人重派。'
            : ''
          const outcome = task.result
            ? `\n\n交付结果：\n${task.result.slice(0, 4000)}`
            : task.error
              ? `\n\n失败原因：${task.error}`
              : ''
          return TOOL_RESULT(renderBoardForMain(view, { goal: task.goal, clock: boardClock(task) }) + status + outcome)
        },
      },
    ]
  }

  function activeTasks(ownerId: string, botId: string): string {
    const all = tasks.list(ownerId, botId)
    const open = all.filter((task) => !isTerminal(task.status))
    const recent = all.filter((task) => isTerminal(task.status)).slice(0, 2)
    return [...open, ...recent]
      .slice(0, 5)
      .map((task) => `· ${task.id}「${(task.goal || '需求研究中').slice(0, 40)}」· ${task.status}${task.lane === 'ask' ? ' · 问答' : ''}`)
      .join('\n')
  }

  return {
    mainTools,
    resolveIntervention(ownerId, botId, taskId, requestId, allow) {
      const next = tasks.resolveIntervention(ownerId, botId, taskId, requestId, allow)
      if (!allow) {
        for (const key of [orgKey(taskId), ...next.subagents.map((agent) => agent.id)]) {
          live.get(key)?.dispose()
          live.delete(key)
        }
      }
      tasks.appendEvent(ownerId, taskId, {
        at: next.updatedAt,
        kind: allow ? 'intervention' : 'stopped',
        text: allow
          ? `用户允许追加 5 次介入，上限 ${next.interventionLimit}`
          : '用户不追加额度并停止任务',
      })
      if (allow) {
        void organizerTurn(
          ownerId,
          botId,
          taskId,
          `${HIDDEN_TURN_MARK}用户已允许追加 5 次介入。继续原任务，重新核对任务板后再派发。`,
        ).catch((error) => console.warn('[Proma Bot] 授权后唤醒失败', error))
      }
    },
    activeTasks,
    activity(ownerId, botId): TaskActivity[] {
      return activeTaskActivities(tasks.list(ownerId, botId), clock(), slowOf)
    },
    start() {
      if (timer) return
      timer = setInterval(() => {
        void tick()
      }, PACER_INTERVAL_MS)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
    tick,
    recover(ownerId) {
      const changed = tasks.recoverInterrupted(ownerId)
      const recent = Date.now() - 24 * 60 * 60 * 1000
      for (const task of changed) {
        // 只自动续跑 24 小时内动过的任务：更久的交给用户决定。
        if (Date.parse(task.updatedAt) < recent) continue
        void resume(ownerId, task.botId, task.id).catch((error) => {
          console.warn('[Proma Bot] 续跑任务失败', task.id, error)
        })
      }
      try {
        flushOutbox(ownerId, true)
      } catch (error) {
        console.warn('[Proma Bot] 补投汇报失败', error)
      }
    },
    resume,
  }
}
