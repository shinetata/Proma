/**
 * Bot 列表的纯逻辑：删除能不能点、删完选谁、列表里怎么去掉
 *
 * 界面只负责摆放，规则放在这里，便于单测。
 */

import type { BotSnapshot } from '../../types/proma-bot'

/** 没法删除时的原因；可以删时返回 null。与主进程的拒绝文案口径一致。 */
export function deleteBlockedReason(botId: string, runningIds: string[]): string | null {
  return runningIds.includes(botId) ? '这个 Bot 还有对话或任务在进行，请等它们结束或先停止任务后再删除。' : null
}

/**
 * 删除后该选中哪个 Bot：删的不是当前这个就保持不变；
 * 删的是当前这个，就选它在列表里的下一个，没有下一个选上一个，都没有就空。
 * orderedIds 是删除前界面上的显示顺序。
 */
export function nextActiveAfterRemoval(orderedIds: string[], activeId: string | null, removedId: string): string | null {
  if (activeId !== removedId) return activeId
  const index = orderedIds.indexOf(removedId)
  const rest = orderedIds.filter((id) => id !== removedId)
  if (!rest.length) return null
  return rest[Math.min(index < 0 ? 0 : index, rest.length - 1)] ?? null
}

/** 从列表和排序里去掉已删除的 Bot。 */
export function withoutBot(bots: BotSnapshot[], order: string[], botId: string): { bots: BotSnapshot[], order: string[] } {
  return {
    bots: bots.filter((item) => item.bot.id !== botId),
    order: order.filter((id) => id !== botId),
  }
}

/** 名称校验：去掉首尾空白后 1 到 max 字。返回错误文案，合法返回 null。 */
export function validateBotName(name: string, max: number): string | null {
  const trimmed = name.trim()
  if (!trimmed) return '名称不能为空。'
  if (trimmed.length > max) return `名称不能超过 ${max} 字。`
  return null
}
