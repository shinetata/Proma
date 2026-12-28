import type { AgentStreamCompletePayload, AgentSubmitOrEnqueueInput } from '@proma/shared'
import type { AgentFollowUpMode } from '@/types/settings'
import type { AgentQueuedMessage } from './agent-message-queue'

export type SteeringRunIdentity = AgentSubmitOrEnqueueInput['expectedRun']
export type SteeringStatus = 'sending' | 'waiting' | 'not-applied' | 'unconfirmed'

export interface SteeringProjection {
  message: AgentQueuedMessage
  target?: SteeringRunIdentity
  status: SteeringStatus
}

export function resolveFollowUpDispatch(mode: AgentFollowUpMode, inverted = false): 'steer' | 'after_current' {
  return (mode === 'steer') !== inverted ? 'steer' : 'after_current'
}

interface ComposerEnterKeys {
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}

export function resolveComposerEnterAction(
  keys: ComposerEnterKeys,
  sendWithCommand: boolean,
  canInvert: boolean,
  isMac: boolean,
): 'send' | 'invert' | 'newline' {
  const hasCommand = keys.metaKey || keys.ctrlKey
  const isPlatformCommand = isMac ? keys.metaKey && !keys.ctrlKey : keys.ctrlKey && !keys.metaKey
  if (canInvert && isPlatformCommand && keys.shiftKey && !keys.altKey) return 'invert'
  return (sendWithCommand ? hasCommand : !keys.shiftKey && !hasCommand) ? 'send' : 'newline'
}

export function removeSteeringProjection(items: SteeringProjection[], id: string): SteeringProjection[] {
  const next = items.filter((item) => item.message.id !== id)
  return next.length === items.length ? items : next
}

export function advanceSteeringProjection(
  items: SteeringProjection[], id: string, status: Exclude<SteeringStatus, 'sending'>,
): SteeringProjection[] {
  const index = items.findIndex((item) => item.message.id === id)
  const item = items[index]
  if (!item || item.status === status) return items
  // Pi 的流事件可能先于 IPC 回执；迟到的接纳确认不能复活已收尾的状态。
  if (status === 'waiting' && item.status !== 'sending') return items
  const next = [...items]
  next[index] = { ...item, status }
  return next
}

export function settleSteeringRun(
  items: SteeringProjection[], terminal: Pick<AgentStreamCompletePayload, 'startedAt' | 'runGeneration' | 'messages'>,
): SteeringProjection[] {
  if (!items.length) return items
  const delivered = new Set<string>()
  // 完成快照兼容旧扁平历史和原始 SDK JSONL；保留 UUID 以免晚到的正式消息短暂显示为失败。
  for (const item of terminal.messages ?? []) {
    if (item.role === 'user' && typeof item.id === 'string') delivered.add(item.id)
    else if ('type' in item && item.type === 'user' && 'uuid' in item && typeof item.uuid === 'string') delivered.add(item.uuid)
  }
  let next = items
  for (const item of items) {
    if (delivered.has(item.message.id)) {
      next = removeSteeringProjection(next, item.message.id)
      continue
    }
    if (item.status !== 'sending' && item.status !== 'waiting') continue
    const target = item.target
    const matches = target?.runGeneration != null && terminal.runGeneration != null
      ? target.runGeneration === terminal.runGeneration
      : terminal.startedAt == null || target?.startedAt == null || terminal.startedAt === target.startedAt
    if (matches) next = advanceSteeringProjection(next, item.message.id, 'not-applied')
  }
  return next
}
