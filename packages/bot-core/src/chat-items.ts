import { parseQuestion, type BotQuestion } from './model'

/** 模型用这个工具名向用户提问；历史投影据此渲染成问题卡。 */
export const ASK_USER_TOOL = 'ask_user'

/** 系统写入的隐藏轮次标记：这类用户消息不进对话列表。 */
export const HIDDEN_TURN_MARK = '<proma-hidden-turn>'

/** Pi 会话里一条消息的内容片段（文本或工具调用）。 */
export interface PiMessagePart {
  type: string
  text?: string
  name?: string
  arguments?: unknown
}

export interface PiMessage {
  role: string
  content: PiMessagePart[]
}

export interface ChatMessageItem {
  kind: 'message'
  id: string
  role: string
  text: string
}

export interface ChatAskItem {
  kind: 'ask'
  id: string
  question: string
  options: string[]
  answer?: string
}

export type ChatItem = ChatMessageItem | ChatAskItem

function textOf(content: PiMessagePart[]): string {
  return content
    .flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []))
    .join('\n')
    .trim()
}

function findAsk(content: PiMessagePart[]): BotQuestion | undefined {
  for (const part of content) {
    if (part.type !== 'toolCall' || part.name !== ASK_USER_TOOL) continue
    try {
      return parseQuestion(part.arguments)
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * 把 Pi 会话消息投影成界面条目。
 *
 * ask_user 的工具调用单独成一张问题卡；紧随其后、与选项完全一致的回复被吞掉，
 * 因为用户点选项时界面已经把它当作答案展示过了。
 */
export function buildChatItems(messages: PiMessage[]): ChatItem[] {
  const items: ChatItem[] = []
  let pending: ChatAskItem | undefined

  messages.forEach((message, index) => {
    const id = `msg_${index + 1}`
    const text = textOf(message.content)
    const ask = message.role === 'assistant' ? findAsk(message.content) : undefined

    if (ask) {
      if (text) items.push({ kind: 'message', id, role: message.role, text })
      const item: ChatAskItem = {
        kind: 'ask',
        id: `${id}:ask`,
        question: ask.question,
        options: [...ask.options],
      }
      items.push(item)
      pending = item
      return
    }

    if (!text) return
    if (message.role === 'user' && text.startsWith(HIDDEN_TURN_MARK)) return
    if (message.role === 'user' && pending) {
      const asked = pending
      pending = undefined
      asked.answer = text
      if (asked.options.includes(text)) return
    }
    items.push({ kind: 'message', id, role: message.role, text })
  })

  return items
}
