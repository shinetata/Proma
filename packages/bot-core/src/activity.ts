import { isTerminal, type BotTask } from './task'

const ASK_STEP_TITLE = '查清并回答'
const WAITING_VISIBLE_MS = 10 * 60_000

export type ActivityPhase = 'intake' | 'planning' | 'working' | 'slow' | 'finishing' | 'waiting' | 'paused'

export interface TaskActivity {
  id: string
  title: string
  phase: ActivityPhase
  /** 状态栏那一句话；不暴露内部角色与工具名。 */
  line: string
  percent: number
  stepIndex: number
  steps: number
  updatedAt: string
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

function runningAgents(task: BotTask) {
  return task.subagents.filter((agent) => agent.status === 'running')
}

/** forUser 只在本步状态没变时有效；步骤一推进，旧的那句话就不再代表现状。 */
function freshForUser(task: BotTask): string | undefined {
  const note = task.forUser
  if (!note || note.stepsKey !== task.steps.map((step) => `${step.id}:${step.status}`).join('|')) return undefined
  if (note.agentId) {
    if (!task.subagents.some((agent) => agent.id === note.agentId && agent.status === 'running')) return undefined
  } else if (isTerminal(task.status)) {
    return undefined
  }
  return note.text
}

function answeringLine(task: BotTask, agents: ReturnType<typeof runningAgents>): string {
  const inquiryId = agents.find((agent) => agent.inquiryId)?.inquiryId
  const title = task.inquiries?.find((item) => item.id === inquiryId)?.title
  return title ? `正在回答：${clip(title, 28)}` : '正在回答你的追问'
}

/** 把一个任务的内部状态翻译成界面状态栏里的一句话。 */
export function describeTaskActivity(
  task: BotTask,
  context: { slow?: boolean } = {},
): TaskActivity {
  const steps = task.steps.length
  const percent = task.progress?.percent ?? 0
  const running = runningAgents(task)
  const done = task.steps.filter((step) => step.status === 'done').length
  const working = task.steps.filter(
    (step) => step.status === 'ongoing' && running.some((agent) => agent.stepId === step.id),
  )
  const first = working[0]
  const stepIndex = first ? task.steps.indexOf(first) + 1 : 0
  const base = {
    id: task.id,
    title: task.goal || task.title || '新任务',
    percent,
    stepIndex,
    steps,
    updatedAt: task.updatedAt,
  }
  const say = (phase: ActivityPhase, line: string): TaskActivity => ({ ...base, phase, line })

  if (task.status === 'interrupted') return say('paused', '中断了，等你决定要不要继续')
  if (task.status === 'waiting') return say('waiting', '停下来等你定一件事')
  if (isTerminal(task.status)) {
    if (context.slow) return say('slow', '回答你的追问花的时间有点长，正在确认进展')
    return say('working', freshForUser(task) ?? answeringLine(task, running))
  }
  if (task.brief !== 'ready') {
    return say('intake', task.title ? `正在了解：${clip(task.title, 28)}` : '先弄清你到底要什么')
  }
  if (context.slow && running.length) {
    const named = task.lane === 'ask' ? task.steps[0] : working.length === 1 ? first : undefined
    const focus = named
      ? clip(named.title === ASK_STEP_TITLE ? '这次查询' : named.title, 16)
      : working.length === 0
        ? '回答你的问题'
        : '这几项'
    return say('slow', `${focus}花的时间有点长，正在确认进展`)
  }

  const note = freshForUser(task)
  if (note) return say('working', note)
  if (task.steps.every((step) => step.status === 'done' || step.status === 'failed')) {
    return say('finishing', '在收尾核对结果')
  }
  if (task.lane === 'ask') {
    const title = task.steps[0]?.title
    return say('working', !title || title === ASK_STEP_TITLE ? '正在查你问的问题' : `正在查：${clip(title, 28)}`)
  }
  if (working.length === 1 && first) {
    return say(
      'working',
      steps > 1 ? `第 ${stepIndex}/${steps} 步：${clip(first.title, 24)}` : `正在处理：${clip(first.title, 28)}`,
    )
  }
  if (working.length === 2) {
    const [left, right] = working.map((item) => clip(item.title, 12))
    return say('working', `正在${left}、${right} · 已完成 ${done}/${steps}`)
  }
  if (working.length > 2) return say('working', `正在同时推进 ${working.length} 项 · 已完成 ${done}/${steps}`)
  if (running.some((agent) => agent.inquiryId)) return say('working', answeringLine(task, running))
  return say('planning', '准备下一步')
}

/** 还没结束、值得在状态栏出现的任务，按最近更新排序。 */
export function activeTaskActivities(
  tasks: BotTask[],
  now = Date.now(),
  slowOf: (task: BotTask) => boolean = () => false,
): TaskActivity[] {
  return tasks
    .filter((task) => (
      isTerminal(task.status)
        ? task.subagents.some((agent) => agent.status === 'running' && agent.inquiryId)
        : task.status !== 'interrupted'
    ))
    .filter((task) => task.status !== 'waiting' || now - Date.parse(task.updatedAt) < WAITING_VISIBLE_MS)
    .map((task) => describeTaskActivity(task, { slow: slowOf(task) }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
