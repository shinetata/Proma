/**
 * Main Bot 的一轮对话
 *
 * 一轮的意思是「用户说了什么 → 模型做到一个可交付的位置」。中途用户补充的话
 * 能插进正在跑的这一轮，插不进去才另开一轮；结果要不要通知用户，由这里判定。
 */

import { buildChatItems, TASK_TOOLS, type ChatItem } from '@proma/bot-core'
import type { BotNotice } from '../../../types/proma-bot'
import type { BotPiSession, PiHistoryMessage } from './pi-session'

/** 汇报来源：任务把结果交回 Main 时，Main 这一轮是在替任务说话。 */
export interface ReportDelivery {
  taskId: string
  report: { id: string; kind?: string }
}

export interface MainTurn {
  userSpoke: () => boolean
  start(
    session: BotPiSession,
    text: string,
    readBot: () => unknown,
    publish: (notice: BotNotice) => void,
  ): {
    done: Promise<{ bot: unknown; items: ChatItem[] }>
    steer: (next: string, source: 'user' | ReportDelivery) => Promise<boolean>
  }
}

function resultTarget(
  fresh: PiHistoryMessage[],
  items: ChatItem[],
  hasDelivery: boolean,
): ChatItem | undefined {
  const target = items.at(-1)
  if (!target) return undefined
  for (let i = fresh.length - 1; i >= 0; i--) {
    const message = fresh[i]
    if (!message || message.role !== 'assistant') return undefined
    if (!message.content.length) continue
    const projected = buildChatItems([message]).at(-1)
    if (projected?.kind === 'ask' && target.kind === 'ask' && !target.answer) return target
    if (
      projected?.kind === 'message'
      && target.kind === 'message'
      && (hasDelivery || !message.content.some((part) => part.type === 'toolCall'))
    ) {
      return target
    }
    return undefined
  }
  return undefined
}

export function createMainTurn(
  ownerId: string,
  botId: string,
  initial: 'user' | 'intro' | ReportDelivery,
): MainTurn {
  const turnId = `turn:${crypto.randomUUID()}`
  let delivery: ReportDelivery | undefined
  let joiningReport = false
  let userSpoke = false

  const accept = (source: 'user' | 'intro' | ReportDelivery): void => {
    if (source === 'user') userSpoke = true
    else if (source !== 'intro') delivery = source
  }
  accept(initial)

  return {
    userSpoke: () => userSpoke,
    start(session, text, readBot, publish) {
      const before = session.messages().length
      const pendingSteers = new Set<Promise<boolean>>()
      let accepting = true

      const done = (async () => {
        try {
          await session.send(text)
        } finally {
          accepting = false
        }
        if (pendingSteers.size) await Promise.allSettled([...pendingSteers])

        const bot = readBot()
        const messages = session.messages()
        const items = buildChatItems(messages)
        const reportKind = delivery?.report.kind
        const fresh = messages.slice(before)
        const freshItems = buildChatItems(fresh).filter(
          (item) => item.kind === 'ask' || ('role' in item && item.role === 'assistant'),
        )
        const finalTarget = resultTarget(fresh, items, !!delivery)
        const target = finalTarget
          ?? (freshItems.length
            ? items.findLast((item) => item.kind === 'ask' || ('role' in item && item.role === 'assistant'))
            : undefined)

        if (target && freshItems.length && (delivery ? !!reportKind : userSpoke)) {
          const delegated = fresh.some((message) => (
            message.role === 'assistant'
            && message.content.some((part) => (
              part.type === 'toolCall'
              && (part.name === TASK_TOOLS.startTask || part.name === TASK_TOOLS.sendToTask)
            ))
          ))
          const kind = reportKind === 'completed' || reportKind === 'failed'
            ? reportKind
            : target.kind === 'ask' || reportKind === 'question'
              ? 'question'
              : delivery || delegated || !finalTarget
                ? 'progress'
                : 'reply'
          publish({
            ownerId,
            botId,
            eventId: delivery ? `report:${delivery.taskId}:${delivery.report.id}` : turnId,
            kind,
            itemId: target.id,
            ...(freshItems.length > 1 ? { messageCount: freshItems.length } : {}),
          })
        }

        return { bot, items }
      })()

      return {
        done,
        async steer(next, source) {
          if (!accepting) return false
          const isReport = typeof source === 'object'
          if (isReport && (delivery || joiningReport)) return false
          if (isReport) joiningReport = true
          const attempt = session.steer(next).then((ok) => {
            if (ok) accept(source)
            return ok
          })
          pendingSteers.add(attempt)
          try {
            return await attempt
          } finally {
            pendingSteers.delete(attempt)
            if (isReport) joiningReport = false
          }
        },
      }
    },
  }
}

export type { BotNotice }
