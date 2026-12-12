import { isRecord } from './model'

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'interrupted'
export type StepStatus = 'todo' | 'ongoing' | 'done' | 'failed'
export type SubagentStatus = 'running' | 'done' | 'failed' | 'stopped' | 'interrupted'
export type SubagentRole = 'research' | 'work'
export type BriefState = 'pending' | 'ready'
export type TaskLane = 'ask'
export type ReportKind = 'progress' | 'reply' | 'question' | 'completed' | 'failed'

export interface TaskStep {
  id: string
  title: string
  status: StepStatus
  dependsOn: string[]
}

export interface TaskSubagent {
  id: string
  label: string
  stepId: string
  status: SubagentStatus
  inquiryId?: string
  role?: SubagentRole
  task?: string
  startedAt: string
  endedAt?: string
  result?: string
}

export interface TaskProgress {
  percent: number
  note: string
  at: string
}

export interface TaskInquiry {
  id: string
  quote: string
  askedAt: string
  title?: string
}

export interface TaskForUser {
  text: string
  by: 'organizer' | 'subagent'
  stepsKey: string
  agentId?: string
  at: string
}

export interface TaskInterventionRequest {
  id: string
  reason: string
}

export interface TaskReport {
  id: string
  prompt: string
  at: string
  kind?: ReportKind
}

/** 任务记录：落盘在 task.json，是所有推送与界面状态的唯一事实来源。 */
export interface BotTask {
  id: string
  botId: string
  goal: string
  acceptance: string
  brief: BriefState
  title?: string
  mainCursor?: number
  contextStart?: number
  status: TaskStatus
  createdAt: string
  updatedAt: string
  steps: TaskStep[]
  subagents: TaskSubagent[]
  interventions: number
  interventionLimit?: number
  interventionRequest?: TaskInterventionRequest
  progress?: TaskProgress
  forUser?: TaskForUser
  result?: string
  error?: string
  deadline?: string
  expectedDoneAt?: string
  timeAlerts?: string[]
  inquiries?: TaskInquiry[]
  lane?: TaskLane
  outbox?: TaskReport[]
}

export const TASK_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'waiting',
  'done',
  'failed',
  'stopped',
  'interrupted',
]
export const STEP_STATUSES: readonly StepStatus[] = ['todo', 'ongoing', 'done', 'failed']
export const SUBAGENT_STATUSES: readonly SubagentStatus[] = [
  'running',
  'done',
  'failed',
  'stopped',
  'interrupted',
]
export const SUBAGENT_ROLES: readonly SubagentRole[] = ['research', 'work']
export const BRIEF_STATES: readonly BriefState[] = ['pending', 'ready']
export const TASK_LANES: readonly TaskLane[] = ['ask']

export const TASK_LIMITS = Object.freeze({
  goal: 2000,
  acceptance: 1000,
  stepTitle: 200,
  steps: 20,
  label: 80,
  result: 8000,
  note: 400,
  /** 同一任务累计介入上限；超过就交给人。 */
  interventions: 5,
})

/** 问答快车道里那唯一一步的固定标题。 */
export const INQUIRY_STEP = 'ask'
export const FOR_USER_MAX = 60
export const TITLE_MAX = 40
export const REPORT_KINDS: readonly ReportKind[] = ['progress', 'reply', 'question', 'completed', 'failed']

export const TASK_ID = /^task_[0-9a-f]{8}$/
export const SUBAGENT_ID = /^sub_[0-9a-f]{8}$/
export const INQUIRY_ID = /^inq_[0-9a-f]{8}$/
export const REPORT_ID = /^rep_[0-9a-f]{8}$/
export const INQUIRY_LIMIT = 5
export const OUTBOX_LIMIT = 20
export const PLAN_REPORT_MINUTES = 10

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  queued: ['running', 'stopped', 'interrupted'],
  running: ['waiting', 'done', 'failed', 'stopped', 'interrupted'],
  waiting: ['running', 'done', 'failed', 'stopped', 'interrupted'],
  interrupted: ['running', 'stopped'],
  // 交付后用户要改：原任务带着原负责人的上下文重新打开；被用户停掉的不复活。
  done: ['running'],
  failed: ['running'],
  stopped: [],
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set(['done', 'failed', 'stopped'])

export function stepsKey(steps: TaskStep[]): string {
  return steps.map((step) => `${step.id}:${step.status}`).join('|')
}

export function withForUser(
  task: BotTask,
  input: { text: string; by: 'organizer' | 'subagent'; agentId?: string; at?: string },
): BotTask {
  return {
    ...task,
    forUser: {
      text: line(input.text.replace(/\s+/g, ' '), FOR_USER_MAX, '给用户看的进度'),
      by: input.by,
      stepsKey: stepsKey(task.steps),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      at: isoDate(input.at ?? new Date().toISOString(), '进度时间'),
    },
  }
}

/** 派第二个干活的执行者、或预计超过 10 分钟，就算正式交付，要先交给用户看方案。 */
export function planReportReason(input: { workers: number; minutesLeft?: number }): string | undefined {
  if (input.workers >= 1) return '这会是第二个干活的执行者'
  if (input.minutesLeft !== undefined && input.minutesLeft > PLAN_REPORT_MINUTES) {
    return `预计还要 ${Math.round(input.minutesLeft)} 分钟`
  }
  return undefined
}

export function queueReport(
  task: BotTask,
  prompt: string,
  at = new Date().toISOString(),
  kind?: ReportKind,
): { task: BotTask; report: TaskReport } {
  const report: TaskReport = {
    ...(kind ? { kind } : {}),
    id: `rep_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
    prompt: line(prompt, 20000, '汇报内容'),
    at: isoDate(at, '汇报时间'),
  }
  const outbox = [...(task.outbox ?? []), report].slice(-OUTBOX_LIMIT)
  return { task: { ...task, outbox }, report }
}

export function ackReport(task: BotTask, id: string): BotTask {
  const pending = task.outbox ?? []
  if (!pending.some((item) => item.id === id)) return task
  const rest = pending.filter((item) => item.id !== id)
  const { outbox: _drop, ...base } = task
  return rest.length ? { ...base, outbox: rest } : base
}

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL.has(status)
}

function fail(message: string): never {
  throw new Error(message)
}

function optionalLine(value: unknown, max: number, label: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') fail(`${label}无效。`)
  const text = value.trim()
  if (text.length > max) fail(`${label}须为 0–${max} 个字符。`)
  return text
}

function line(value: unknown, max: number, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text || text.length > max) fail(`${label}须为 1–${max} 个字符。`)
  return text
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(`${label}无效。`)
  return value as T
}

function isoDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) fail(`${label}无效。`)
  return value
}

function parseStep(raw: unknown, index: number, seen: Set<string>): TaskStep {
  if (!isRecord(raw)) fail('步骤格式无效。')
  const id = typeof raw.id === 'string' && /^step_\d+$/.test(raw.id) ? raw.id : `step_${index}`
  const title = line(raw.title, TASK_LIMITS.stepTitle, '步骤标题')
  const status = oneOf(raw.status, STEP_STATUSES, '步骤状态')
  const depends = raw.dependsOn ?? []
  if (!Array.isArray(depends)) fail('步骤依赖无效。')
  const dependsOn = depends.map((dep) => {
    const text = typeof dep === 'string' ? dep : ''
    if (!seen.has(text)) fail('步骤依赖了不存在或更晚的步骤。')
    return text
  })
  if (new Set(dependsOn).size !== dependsOn.length) fail('步骤依赖重复。')
  return { id, title, status, dependsOn }
}

function parseSubagent(raw: unknown): TaskSubagent {
  if (!isRecord(raw)) fail('执行者格式无效。')
  const id = typeof raw.id === 'string' && SUBAGENT_ID.test(raw.id) ? raw.id : fail('执行者 ID 无效。')
  const label = line(raw.label, TASK_LIMITS.label, '执行者名称')
  const inquiryId = raw.inquiryId === undefined
    ? undefined
    : typeof raw.inquiryId === 'string' && INQUIRY_ID.test(raw.inquiryId)
      ? raw.inquiryId
      : fail('执行者问题标识无效。')
  const stepId = typeof raw.stepId === 'string'
    && (/^step_\d+$/.test(raw.stepId) || (inquiryId !== undefined && raw.stepId === INQUIRY_STEP))
    ? raw.stepId
    : fail('执行者步骤无效。')
  const status = oneOf(raw.status, SUBAGENT_STATUSES, '执行者状态')
  const startedAt = isoDate(raw.startedAt, '执行者开始时间')
  const endedAt = raw.endedAt === undefined ? undefined : isoDate(raw.endedAt, '执行者结束时间')
  const result = raw.result === undefined ? undefined : line(raw.result, TASK_LIMITS.result, '执行者结果')
  const role = raw.role === undefined ? undefined : oneOf(raw.role, SUBAGENT_ROLES, '执行者用途')
  const task = raw.task === undefined ? undefined : line(raw.task, 4000, '执行者任务说明')
  return {
    id,
    label,
    stepId,
    status,
    ...(inquiryId ? { inquiryId } : {}),
    ...(role ? { role } : {}),
    ...(task ? { task } : {}),
    startedAt,
    ...(endedAt ? { endedAt } : {}),
    ...(result ? { result } : {}),
  }
}

function parseStepsAndSubagents(
  steps: unknown[],
  subagents: unknown[] = [],
): { steps: TaskStep[]; subagents: TaskSubagent[] } {
  if (steps.length === 0 || steps.length > TASK_LIMITS.steps) fail(`步骤数须为 1–${TASK_LIMITS.steps}。`)
  const seen = new Set<string>()
  const parsed = steps.map((raw, index) => {
    const step = parseStep(raw, index, seen)
    if (seen.has(step.id)) fail('步骤 ID 重复。')
    seen.add(step.id)
    return step
  })
  const agents = subagents.map(parseSubagent)
  if (new Set(agents.map((agent) => agent.id)).size !== agents.length) fail('执行者 ID 重复。')
  for (const agent of agents) {
    if (!agent.inquiryId && !seen.has(agent.stepId)) fail('执行者指向了不存在的步骤。')
  }
  return { steps: parsed, subagents: agents }
}

/** 严格校验落盘的 task.json；任何字段不合法都抛错，不静默修补。 */
export function parseTask(raw: unknown): BotTask {
  if (!isRecord(raw)) fail('任务格式无效。')
  const id = typeof raw.id === 'string' && TASK_ID.test(raw.id) ? raw.id : fail('任务 ID 无效。')
  const botId = typeof raw.botId === 'string' && /^bot_[0-9a-f]{8}$/.test(raw.botId)
    ? raw.botId
    : fail('任务所属 Bot 无效。')
  const brief = oneOf(
    raw.brief ?? (typeof raw.goal === 'string' && raw.goal.trim() ? 'ready' : 'pending'),
    BRIEF_STATES,
    '需求确认状态',
  )
  const goal = brief === 'ready' ? line(raw.goal, TASK_LIMITS.goal, '目标') : optionalLine(raw.goal, TASK_LIMITS.goal, '目标')
  const acceptance = optionalLine(raw.acceptance, TASK_LIMITS.acceptance, '验收条件')
  const mainCursor = raw.mainCursor === undefined
    ? undefined
    : typeof raw.mainCursor === 'number' && Number.isInteger(raw.mainCursor) && raw.mainCursor >= 0
      ? raw.mainCursor
      : fail('上下文游标无效。')
  const contextStart = raw.contextStart === undefined
    ? undefined
    : typeof raw.contextStart === 'number'
        && Number.isInteger(raw.contextStart)
        && raw.contextStart >= 0
        && (mainCursor === undefined || raw.contextStart <= mainCursor)
      ? raw.contextStart
      : fail('上下文起点无效。')
  const status = oneOf(raw.status, TASK_STATUSES, '任务状态')
  const createdAt = isoDate(raw.createdAt, '创建时间')
  const updatedAt = isoDate(raw.updatedAt, '更新时间')
  if (!Array.isArray(raw.steps)) fail('任务步骤无效。')
  const subagentsRaw = raw.subagents ?? []
  if (!Array.isArray(subagentsRaw)) fail('任务执行者无效。')
  const { steps, subagents } = parseStepsAndSubagents(raw.steps, subagentsRaw)

  const interventions = raw.interventions
  if (typeof interventions !== 'number' || !Number.isSafeInteger(interventions) || interventions < 0) {
    fail('介入次数无效。')
  }
  const limit = raw.interventionLimit
  if (
    limit !== undefined
    && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < TASK_LIMITS.interventions)
  ) {
    fail('介入上限无效。')
  }

  const request = raw.interventionRequest
  let interventionRequest: TaskInterventionRequest | undefined
  if (request !== undefined) {
    if (!isRecord(request) || typeof request.id !== 'string' || !/^[a-f0-9-]{36}$/.test(request.id)) {
      fail('介入授权标识无效。')
    }
    interventionRequest = { id: request.id, reason: line(request.reason, 500, '介入原因') }
  }

  let progress: TaskProgress | undefined
  if (raw.progress !== undefined) {
    if (!isRecord(raw.progress)) fail('进度格式无效。')
    const percent = raw.progress.percent
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
      fail('进度百分比无效。')
    }
    progress = {
      percent: Math.round(percent),
      note: line(raw.progress.note, TASK_LIMITS.note, '进度说明'),
      at: isoDate(raw.progress.at, '进度时间'),
    }
  }

  const deadline = raw.deadline === undefined ? undefined : isoDate(raw.deadline, '截止时间')
  const expectedDoneAt = raw.expectedDoneAt === undefined
    ? undefined
    : isoDate(raw.expectedDoneAt, '预计完成时间')

  let timeAlerts: string[] | undefined
  if (raw.timeAlerts !== undefined) {
    if (!Array.isArray(raw.timeAlerts) || raw.timeAlerts.length > 20) fail('时间提醒记录无效。')
    timeAlerts = raw.timeAlerts.map((item) => (
      typeof item === 'string' && /^[a-z]+@\S{1,40}$/.test(item) ? item : fail('时间提醒记录无效。')
    ))
  }

  let inquiries: TaskInquiry[] | undefined
  if (raw.inquiries !== undefined) {
    if (!Array.isArray(raw.inquiries) || raw.inquiries.length > INQUIRY_LIMIT) fail('待回答问题无效。')
    inquiries = raw.inquiries.map((item) => {
      if (!isRecord(item) || typeof item.id !== 'string' || !INQUIRY_ID.test(item.id)) fail('问题标识无效。')
      const title = item.title === undefined ? undefined : line(item.title, TITLE_MAX, '问题标题')
      return {
        id: item.id,
        quote: line(item.quote, 600, '问题原话'),
        askedAt: isoDate(item.askedAt, '提问时间'),
        ...(title ? { title } : {}),
      }
    })
  }

  const title = raw.title === undefined ? undefined : line(raw.title, TITLE_MAX, '任务短标题')

  let forUser: TaskForUser | undefined
  if (raw.forUser !== undefined) {
    const item = raw.forUser
    if (!isRecord(item)) fail('给用户看的进度无效。')
    const agentId = item.agentId === undefined
      ? undefined
      : typeof item.agentId === 'string' && SUBAGENT_ID.test(item.agentId)
        ? item.agentId
        : fail('进度所属执行者无效。')
    forUser = {
      text: line(item.text, FOR_USER_MAX, '给用户看的进度'),
      by: oneOf(item.by, ['organizer', 'subagent'] as const, '进度来源'),
      stepsKey: line(item.stepsKey, 2000, '步骤指纹'),
      ...(agentId ? { agentId } : {}),
      at: isoDate(item.at, '进度时间'),
    }
  }

  const result = raw.result === undefined ? undefined : line(raw.result, TASK_LIMITS.result, '任务结果')
  const error = raw.error === undefined ? undefined : line(raw.error, TASK_LIMITS.note, '失败原因')
  const lane = raw.lane === undefined ? undefined : oneOf(raw.lane, TASK_LANES, '任务通道')

  let outbox: TaskReport[] | undefined
  if (raw.outbox !== undefined) {
    if (!Array.isArray(raw.outbox) || raw.outbox.length > OUTBOX_LIMIT) fail('待送达汇报无效。')
    outbox = raw.outbox.map((item) => {
      if (!isRecord(item) || typeof item.id !== 'string' || !REPORT_ID.test(item.id)) fail('汇报标识无效。')
      return {
        id: item.id,
        prompt: line(item.prompt, 20000, '汇报内容'),
        at: isoDate(item.at, '汇报时间'),
        ...(item.kind === undefined ? {} : { kind: oneOf(item.kind, REPORT_KINDS, '汇报类别') }),
      }
    })
  }

  return {
    id,
    botId,
    goal,
    acceptance,
    brief,
    ...(title ? { title } : {}),
    ...(mainCursor === undefined ? {} : { mainCursor }),
    ...(contextStart === undefined ? {} : { contextStart }),
    status,
    createdAt,
    updatedAt,
    steps,
    subagents,
    interventions,
    ...(limit !== undefined ? { interventionLimit: limit } : {}),
    ...(interventionRequest ? { interventionRequest } : {}),
    ...(progress ? { progress } : {}),
    ...(forUser ? { forUser } : {}),
    ...(result ? { result } : {}),
    ...(error ? { error } : {}),
    ...(deadline ? { deadline } : {}),
    ...(expectedDoneAt ? { expectedDoneAt } : {}),
    ...(timeAlerts?.length ? { timeAlerts } : {}),
    ...(inquiries?.length ? { inquiries } : {}),
    ...(lane ? { lane } : {}),
    ...(outbox?.length ? { outbox } : {}),
  }
}

export function addInquiry(
  task: BotTask,
  quote: string,
  at = new Date().toISOString(),
  title?: string,
): { task: BotTask; inquiry: TaskInquiry } {
  const pending = task.inquiries ?? []
  if (pending.length >= INQUIRY_LIMIT) fail(`这个任务已经有 ${INQUIRY_LIMIT} 个问题在等答案。`)
  const inquiry: TaskInquiry = {
    id: `inq_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`,
    quote: line(quote, 600, '问题原话'),
    askedAt: isoDate(at, '提问时间'),
    ...(title?.trim() ? { title: line(title, TITLE_MAX, '问题标题') } : {}),
  }
  return { task: { ...task, inquiries: [...pending, inquiry], updatedAt: inquiry.askedAt }, inquiry }
}

export function settleInquiry(task: BotTask, id: string): BotTask {
  const pending = task.inquiries ?? []
  if (!pending.some((item) => item.id === id)) return task
  const rest = pending.filter((item) => item.id !== id)
  const { inquiries: _drop, ...base } = task
  return rest.length ? { ...base, inquiries: rest } : base
}

export function confirmBrief(task: BotTask, input: { goal: string; acceptance?: string; at?: string }): BotTask {
  return {
    ...task,
    goal: line(input.goal, TASK_LIMITS.goal, '目标'),
    acceptance: input.acceptance === undefined
      ? task.acceptance
      : optionalLine(input.acceptance, TASK_LIMITS.acceptance, '验收条件'),
    brief: 'ready',
    updatedAt: isoDate(input.at ?? new Date().toISOString(), '更新时间'),
  }
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!TRANSITIONS[from].includes(to)) fail(`任务状态不能从 ${from} 变为 ${to}。`)
}

export function moveTask(task: BotTask, to: TaskStatus, at = new Date().toISOString()): BotTask {
  assertTransition(task.status, to)
  return { ...task, status: to, updatedAt: isoDate(at, '更新时间') }
}

/** 交付后用户要改：沿原任务重开，并把介入额度按原次数延长一段。 */
export function reopenTask(task: BotTask, at = new Date().toISOString()): BotTask {
  const moved = moveTask(task, 'running', at)
  const { result: _result, error: _error, ...rest } = moved
  return {
    ...rest,
    interventionLimit: task.interventions + TASK_LIMITS.interventions,
    progress: {
      percent: progressFromSteps(task.steps),
      note: '用户要修改，重新打开',
      at: moved.updatedAt,
    },
  }
}

export function progressFromSteps(steps: TaskStep[]): number {
  if (steps.length === 0) return 0
  const score = steps.reduce((sum, step) => (
    sum + (step.status === 'done' ? 1 : step.status === 'ongoing' ? 0.5 : 0)
  ), 0)
  return Math.round((score / steps.length) * 100)
}

export function allStepsSettled(steps: TaskStep[]): boolean {
  return steps.every((step) => step.status === 'done' || step.status === 'failed')
}

export function taskSummaryLine(task: BotTask): string {
  const parts = [`${task.id}「${(task.goal || '需求研究中').slice(0, 40)}」`, `${task.status}`]
  if (task.lane === 'ask') parts.push('问答')
  if (task.status === 'interrupted') parts.push('已中断')
  if (task.status === 'done' || task.status === 'failed') parts.push('追问或修改都用 send_to_task 交回原任务')
  return parts.join(' · ')
}
