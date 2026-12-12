import { formatAgo } from './clock'
import { allStepsSettled, isTerminal, progressFromSteps, type BotTask, type TaskStep } from './task'

export const PACER_LIMITS = Object.freeze({
  /** 执行者会话这么久没有新写入就算停滞；长命令跑几分钟很常见，不能太短。 */
  stallMs: 5 * 60_000,
  /** 没有执行者在跑、负责人也没动作，超过这么久才算有步骤没人管；刚派完或刚交完都会有短暂空档。 */
  idleMs: 3 * 60_000,
  /** 所有在跑的执行者都这么久没有新动作，界面就如实说「这一步花的时间有点长」；只是告知，不介入。 */
  slowMs: 2 * 60_000,
})

/** 执行者的心跳：最后一次写入会话的时间与最后调用过的工具。 */
export interface AgentPulse {
  agentId: string
  label: string
  stepId: string
  startedAt: string
  lastActiveAt?: number
  lastTool?: string
}

function activeAt(pulse: AgentPulse): number {
  const started = Date.parse(pulse.startedAt)
  return Math.max(Number.isNaN(started) ? 0 : started, pulse.lastActiveAt ?? 0)
}

export function stalledAgents(pulses: AgentPulse[], now: number): AgentPulse[] {
  return pulses.filter((pulse) => now - activeAt(pulse) >= PACER_LIMITS.stallMs)
}

export function taskIsSlow(pulses: AgentPulse[], now: number): boolean {
  return pulses.length > 0 && pulses.every((pulse) => now - activeAt(pulse) >= PACER_LIMITS.slowMs)
}

export function stallKey(pulse: AgentPulse): string {
  return `${pulse.agentId}@${activeAt(pulse)}`
}

export function stallFlagText(pulse: AgentPulse, now: number): string {
  const at = new Date(activeAt(pulse))
  const minutes = Math.floor((now - at.getTime()) / 60_000)
  const tool = pulse.lastTool ? `，最后一次调用的是 ${pulse.lastTool}` : ''
  const written = formatAgo(at.toISOString(), new Date(now)) || '刚才'
  return `执行者「${pulse.label}」（${pulse.agentId}）已经 ${minutes} 分钟没有新动作${tool}（最后写入 ${written}）。可能卡在一个长命令或等待上，也可能已经失联。`
}

/** 没有任何执行者在跑、也没有人在管、但还有步骤没结束的步骤。 */
export function unattendedSteps(
  task: BotTask,
  input: { organizerBusy: boolean; now: number },
): TaskStep[] {
  if (input.organizerBusy || task.status !== 'running' || task.lane === 'ask' || isTerminal(task.status)) return []
  if (task.brief !== 'ready') return []
  if (task.subagents.some((agent) => agent.status === 'running')) return []
  if (allStepsSettled(task.steps)) return []
  const updated = Date.parse(task.updatedAt)
  if (!Number.isNaN(updated) && input.now - updated < PACER_LIMITS.idleMs) return []
  return task.steps.filter((step) => step.status === 'todo' || step.status === 'ongoing')
}

export function unattendedFlagText(steps: TaskStep[]): string {
  const named = steps.slice(0, 5).map((step) => `${step.id}「${step.title.slice(0, 60)}」`).join('、')
  return `没有任何执行者在跑，但这些步骤还没结束：${named}。可能是漏派了，或用户简化后没人收尾：需要做就派人或让原执行者接着做，不要了就标成 done/failed 并写明原因。`
}

export function pulseProgress(
  task: BotTask,
  pulses: AgentPulse[],
  now: number,
): { percent: number; note: string } {
  const percent = progressFromSteps(task.steps)
  if (!pulses.length) return { percent, note: '没有执行者在跑' }
  const parts = pulses.slice(0, 3).map((pulse) => {
    const ago = formatAgo(new Date(activeAt(pulse)).toISOString(), new Date(now))
    const doing = pulse.lastTool ? `在用 ${pulse.lastTool}` : '在想'
    return `「${pulse.label.slice(0, 30)}」${doing}${ago ? `（${ago}）` : ''}`
  })
  return { percent, note: parts.join('；').slice(0, 400) }
}
