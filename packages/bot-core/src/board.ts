import { formatAgo, formatClock, formatDuration, formatNow } from './clock'
import { isRecord } from './model'
import { progressFromSteps, type BotTask, type StepStatus, type TaskStep } from './task'

export const BOARD_LIMITS = Object.freeze({
  findings: 40,
  decisions: 20,
  blockers: 10,
  text: 800,
  note: 400,
  renderedMain: 1600,
  renderedAgent: 4000,
})

export const STEP_STATUS: readonly StepStatus[] = ['todo', 'ongoing', 'done', 'failed']

const STATUS_MARK: Record<StepStatus, string> = {
  todo: '·',
  ongoing: '▸',
  done: '✓',
  failed: '✗',
}

export interface BoardPlanEntry {
  kind: 'plan'
  at: string
  by: string
  steps: TaskStep[]
}

export interface BoardMemberEntry {
  kind: 'member'
  at: string
  by: string
  agentId: string
  label: string
  status: string
  stepId: string
}

export interface BoardFindingEntry {
  kind: 'finding'
  at: string
  by: string
  agentId: string
  text: string
}

export interface BoardBlockerEntry {
  kind: 'blocker'
  at: string
  by: string
  agentId: string
  text: string
  resolved?: true
}

export interface BoardDecisionEntry {
  kind: 'decision'
  at: string
  by: string
  text: string
}

export interface BoardProgressEntry {
  kind: 'progress'
  at: string
  by: string
  percent: number
  note: string
}

export interface BoardDoneEntry {
  kind: 'done'
  at: string
  by: string
  agentId: string
  result: string
}

export type BoardEntry =
  | BoardPlanEntry
  | BoardMemberEntry
  | BoardFindingEntry
  | BoardBlockerEntry
  | BoardDecisionEntry
  | BoardProgressEntry
  | BoardDoneEntry

export interface BoardMember {
  agentId: string
  label: string
  status: string
  stepId: string
}

export interface BoardView {
  plan: TaskStep[]
  members: BoardMember[]
  findings: { agentId: string; text: string; at: string }[]
  blockers: { agentId: string; text: string; at: string }[]
  decisions: { text: string; at: string }[]
  progress?: { percent: number; note: string; at: string }
}

export interface TaskClock {
  now: Date
  task?: BotTask
  timeZone?: string
}

function fail(message: string): never {
  throw new Error(message)
}

function text2(value: unknown, max: number, label: string): string {
  const line = typeof value === 'string' ? value.trim() : ''
  if (!line || line.length > max) fail(`${label}须为 1–${max} 个字符。`)
  return line
}

function iso(value: unknown): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) fail('时间戳无效。')
  return value
}

function parsePlanSteps(raw: unknown): TaskStep[] {
  if (!Array.isArray(raw) || raw.length === 0) fail('计划至少需要一个步骤。')
  return raw.map((item, index) => {
    if (!isRecord(item)) fail('计划步骤格式无效。')
    const id = typeof item.id === 'string' && /^step_\d+$/.test(item.id) ? item.id : `step_${index}`
    const title = text2(item.title, 200, '步骤标题')
    const status = STEP_STATUS.includes(item.status as StepStatus)
      ? (item.status as StepStatus)
      : fail('步骤状态无效。')
    const depends = Array.isArray(item.dependsOn)
      ? item.dependsOn.filter((dep): dep is string => typeof dep === 'string')
      : []
    return { id, title, status, dependsOn: depends }
  })
}

function parseEntry(raw: unknown): BoardEntry {
  if (!isRecord(raw)) fail('任务板条目格式无效。')
  const at = iso(raw.at)
  const by = text2(raw.by, 120, '写入者')
  switch (raw.kind) {
    case 'plan':
      return { kind: 'plan', at, by, steps: parsePlanSteps(raw.steps) }
    case 'member':
      return {
        kind: 'member',
        at,
        by,
        agentId: text2(raw.agentId, 40, '执行者 ID'),
        label: text2(raw.label, 80, '执行者名称'),
        status: text2(raw.status, 20, '执行者状态'),
        stepId: text2(raw.stepId, 40, '步骤 ID'),
      }
    case 'finding':
      return {
        kind: 'finding',
        at,
        by,
        agentId: text2(raw.agentId, 40, '执行者 ID'),
        text: text2(raw.text, BOARD_LIMITS.text, '发现'),
      }
    case 'blocker':
      return {
        kind: 'blocker',
        at,
        by,
        agentId: text2(raw.agentId, 40, '执行者 ID'),
        text: text2(raw.text, BOARD_LIMITS.text, '阻塞'),
        ...(raw.resolved === true ? { resolved: true as const } : {}),
      }
    case 'decision':
      return { kind: 'decision', at, by, text: text2(raw.text, BOARD_LIMITS.text, '决定') }
    case 'progress': {
      const percent = raw.percent
      if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
        fail('进度百分比无效。')
      }
      return {
        kind: 'progress',
        at,
        by,
        percent: Math.round(percent),
        note: text2(raw.note, BOARD_LIMITS.note, '进度说明'),
      }
    }
    case 'done':
      return {
        kind: 'done',
        at,
        by,
        agentId: text2(raw.agentId, 40, '执行者 ID'),
        result: text2(raw.result, 8000, '执行结果'),
      }
    default:
      return fail('任务板条目类型无效。')
  }
}

/** 任务板是只追加的 JSONL：每行一条，读的时候折叠成最新视图。 */
export function parseBoard(text: string): BoardEntry[] {
  const entries: BoardEntry[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      fail('任务板有一行不是合法 JSON。')
    }
    entries.push(parseEntry(parsed))
  }
  return entries
}

export function appendEntry(entry: BoardEntry): string {
  parseEntry(entry)
  return `${JSON.stringify(entry)}\n`
}

export function makeEntry<K extends BoardEntry['kind']>(
  kind: K,
  by: string,
  payload: Omit<Extract<BoardEntry, { kind: K }>, 'kind' | 'at' | 'by'>,
  at = new Date().toISOString(),
): Extract<BoardEntry, { kind: K }> {
  return { kind, at, by, ...payload } as Extract<BoardEntry, { kind: K }>
}

export function foldBoard(entries: BoardEntry[]): BoardView {
  let plan: TaskStep[] = []
  let progress: BoardView['progress']
  const members = new Map<string, BoardMember>()
  const blockers = new Map<string, { agentId: string; text: string; at: string }>()
  const findings: BoardView['findings'] = []
  const decisions: BoardView['decisions'] = []

  for (const entry of entries) {
    switch (entry.kind) {
      case 'plan':
        plan = entry.steps.map((step) => ({ ...step, dependsOn: [...step.dependsOn] }))
        break
      case 'member':
        members.set(entry.agentId, {
          agentId: entry.agentId,
          label: entry.label,
          status: entry.status,
          stepId: entry.stepId,
        })
        break
      case 'finding':
        findings.push({ agentId: entry.agentId, text: entry.text, at: entry.at })
        break
      case 'blocker':
        if (entry.resolved) blockers.delete(entry.agentId)
        else blockers.set(entry.agentId, { agentId: entry.agentId, text: entry.text, at: entry.at })
        break
      case 'decision':
        decisions.push({ text: entry.text, at: entry.at })
        break
      case 'progress':
        progress = { percent: entry.percent, note: entry.note, at: entry.at }
        break
      default:
        break
    }
  }

  return {
    plan,
    members: [...members.values()],
    findings: findings.slice(-BOARD_LIMITS.findings),
    blockers: [...blockers.values()].slice(-BOARD_LIMITS.blockers),
    decisions: decisions.slice(-BOARD_LIMITS.decisions),
    ...(progress ? { progress } : {}),
  }
}

function viewProgress(view: BoardView): { percent: number; note: string; at: string } {
  return view.progress ?? { percent: progressFromSteps(view.plan), note: '', at: '' }
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** 任务板第一行的时钟：现在是几点、建了多久、预计与截止还差多少。 */
export function renderTaskClock(clock: TaskClock): string {
  const { now, task, timeZone } = clock
  const parts = [`现在 ${formatNow(now, timeZone)}`]
  if (task) {
    const created = Date.parse(task.createdAt)
    if (!Number.isNaN(created)) {
      parts.push(`创建于 ${formatClock(new Date(created), now, timeZone)}，已用 ${formatDuration(now.getTime() - created)}`)
    }
    const relative = (isoText: string, label: string): void => {
      const at = Date.parse(isoText)
      if (Number.isNaN(at)) return
      const left = at - now.getTime()
      parts.push(
        `${label} ${formatClock(new Date(at), now, timeZone)}（${left >= 0 ? `还有 ${formatDuration(left)}` : `已超出 ${formatDuration(left)}`}）`,
      )
    }
    if (task.expectedDoneAt) relative(task.expectedDoneAt, '预计完成')
    else parts.push('预计完成：未估')
    if (task.deadline) relative(task.deadline, '用户截止')
  }
  return parts.join(' · ')
}

function ago(at: string, clock?: TaskClock): string {
  if (!clock) return ''
  const text = formatAgo(at, clock.now)
  return text ? `（${text}）` : ''
}

/** 给 Main Bot 看的任务板摘要：只保留判断现状需要的行。 */
export function renderBoardForMain(view: BoardView, opts: { goal?: string; clock?: TaskClock } = {}): string {
  const progress = viewProgress(view)
  const lines: string[] = []
  if (opts.goal) lines.push(`目标：${clip(opts.goal, 120)}`)
  if (opts.clock) lines.push(`时间：${renderTaskClock(opts.clock)}`)
  lines.push(
    `进度：${progress.percent}%${progress.note ? ` · ${clip(progress.note, 120)}` : ''}${progress.at ? ago(progress.at, opts.clock) : ''}`,
  )
  if (view.plan.length) {
    lines.push('计划：')
    for (const step of view.plan) lines.push(`  ${STATUS_MARK[step.status] ?? '·'} ${clip(step.title, 60)}`)
  }
  const running = view.members.filter((member) => member.status === 'running')
  if (running.length) lines.push(`在跑：${running.map((member) => clip(member.label, 30)).join('、')}`)
  if (view.blockers.length) {
    lines.push('卡住：')
    for (const blocker of view.blockers) lines.push(`  ${clip(blocker.text, 120)}${ago(blocker.at, opts.clock)}`)
  }
  const latest = view.decisions.at(-1)
  if (latest) lines.push(`最近决定：${clip(latest.text, 120)}${ago(latest.at, opts.clock)}`)
  const text = lines.join('\n')
  return text.length <= BOARD_LIMITS.renderedMain ? text : `${text.slice(0, BOARD_LIMITS.renderedMain - 1)}…`
}

/** 给执行者看的任务板：结构化标签，便于模型直接照抄 ID。 */
export function renderBoardForAgent(
  view: BoardView,
  opts: { clock?: TaskClock; excludeAgent?: string } = {},
): string {
  const progress = viewProgress(view)
  const { clock } = opts
  const lines: string[] = []
  if (clock) lines.push(`[time] ${renderTaskClock(clock)}`)
  lines.push('[plan]')
  for (const step of view.plan) {
    const deps = step.dependsOn.length ? `  (depends on: ${step.dependsOn.join(', ')})` : ''
    lines.push(`  ${step.id}  ${STATUS_MARK[step.status] ?? '·'} ${clip(step.title, 80)}${deps}`)
  }
  lines.push('[members]')
  for (const member of view.members) {
    lines.push(`  ${member.agentId}  ${member.status}  ${clip(member.label, 60)}`)
  }
  if (view.findings.length) {
    lines.push('[findings]')
    for (const finding of view.findings) {
      if (finding.agentId === opts.excludeAgent) continue
      lines.push(`  ${finding.agentId}: ${clip(finding.text, 160)}${ago(finding.at, clock)}`)
    }
  }
  if (view.blockers.length) {
    lines.push('[blockers]')
    for (const blocker of view.blockers) {
      lines.push(`  ${blocker.agentId}: ${clip(blocker.text, 160)}${ago(blocker.at, clock)}`)
    }
  }
  if (view.decisions.length) {
    lines.push('[decisions]')
    for (const decision of view.decisions.slice(-5)) {
      lines.push(`  ${clip(decision.text, 160)}${ago(decision.at, clock)}`)
    }
  }
  lines.push(`[progress] ${progress.percent}%${progress.note ? `  ${clip(progress.note, 160)}` : ''}${progress.at ? ago(progress.at, clock) : ''}`)
  const text = lines.join('\n')
  return text.length <= BOARD_LIMITS.renderedAgent ? text : `${text.slice(0, BOARD_LIMITS.renderedAgent - 1)}…`
}
