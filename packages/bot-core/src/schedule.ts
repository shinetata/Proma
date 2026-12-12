import { formatClock, formatDuration } from './clock'
import { allStepsSettled, type BotTask } from './task'

const MINUTE_MS = 60_000
const ESTIMATE_QUIET_MS = 10 * MINUTE_MS
const SOON_MIN_MS = 10 * MINUTE_MS
const SOON_MAX_MS = 60 * MINUTE_MS
const ALERT_HISTORY = 20

export type TimeAlertKind = 'deadline' | 'soon' | 'estimate'

export interface TimeAlert {
  key: string
  kind: TimeAlertKind
  text: string
}

function shouldWatch(task: BotTask): boolean {
  if (task.status !== 'running') return false
  if (task.steps.length > 0 && allStepsSettled(task.steps)) return false
  return true
}

/**
 * 该不该给负责人发时间提醒：截止已过、截止临近、超出预计完成时间。
 * 每条提醒带固定 key，写回 timeAlerts 后不会重复发送。
 */
export function dueTimeAlert(
  task: BotTask,
  input: { now: Date; timeZone?: string; lastActivityAt?: string },
): TimeAlert | undefined {
  if (!shouldWatch(task)) return undefined
  const sent = new Set(task.timeAlerts ?? [])
  const now = input.now.getTime()
  const clock = (iso: string): string => formatClock(new Date(iso), input.now, input.timeZone)

  if (task.deadline) {
    const deadline = Date.parse(task.deadline)
    const passedKey = `deadline@${task.deadline}`
    if (now >= deadline) {
      if (sent.has(passedKey)) return undefined
      return {
        key: passedKey,
        kind: 'deadline',
        text: `已经过了用户给的截止时间 ${clock(task.deadline)}（超出 ${formatDuration(now - deadline)}），任务还没完成。`,
      }
    }
    const span = deadline - Date.parse(task.createdAt)
    const window = Math.min(SOON_MAX_MS, Math.max(SOON_MIN_MS, span * 0.2))
    const soonKey = `soon@${task.deadline}`
    if (deadline - now <= window && !sent.has(soonKey)) {
      return {
        key: soonKey,
        kind: 'soon',
        text: `离用户给的截止时间 ${clock(task.deadline)} 只剩 ${formatDuration(deadline - now)}，任务还没完成。`,
      }
    }
  }

  if (task.expectedDoneAt) {
    const expected = Date.parse(task.expectedDoneAt)
    const key = `estimate@${task.expectedDoneAt}`
    if (now <= expected || sent.has(key)) return undefined
    const last = input.lastActivityAt ? Date.parse(input.lastActivityAt) : Number.NaN
    // 执行者 10 分钟内还有新写入，说明在干活，只是估少了，先不打扰。
    if (!Number.isNaN(last) && now - last < ESTIMATE_QUIET_MS) return undefined
    const quiet = Number.isNaN(last) ? '没有执行者活动记录' : `最近 ${formatDuration(now - last)}没有新动静`
    return {
      key,
      kind: 'estimate',
      text: `已超出预计完成时间 ${clock(task.expectedDoneAt)}（超出 ${formatDuration(now - expected)}），且${quiet}。`,
    }
  }

  return undefined
}

export function markTimeAlert(task: BotTask, key: string): BotTask {
  const alerts = [...(task.timeAlerts ?? []).filter((item) => item !== key), key].slice(-ALERT_HISTORY)
  return { ...task, timeAlerts: alerts }
}
