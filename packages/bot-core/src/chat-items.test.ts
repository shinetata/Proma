import { describe, expect, test } from 'bun:test'
import { HIDDEN_TURN_MARK, buildChatItems, type PiMessage } from './chat-items'

describe('对话投影', () => {
  test('ask_user 工具调用单独成卡，紧随其后的同选项回复被吞掉', () => {
    const messages: PiMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '你好' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '想让我做什么？' },
          { type: 'toolCall', name: 'ask_user', arguments: { question: '先做哪件事？', options: ['写周报', '查资料'] } },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: '查资料' }] },
      { role: 'assistant', content: [{ type: 'text', text: '好' }] },
    ]

    const items = buildChatItems(messages)
    expect(items.map((item) => item.kind)).toEqual(['message', 'message', 'ask', 'message'])
    const ask = items.find((item) => item.kind === 'ask')
    expect(ask && ask.kind === 'ask' ? ask.answer : undefined).toBe('查资料')
  })

  test('隐藏轮次的用户消息不进列表', () => {
    const items = buildChatItems([
      { role: 'user', content: [{ type: 'text', text: `${HIDDEN_TURN_MARK}系统提示` }] },
      { role: 'assistant', content: [{ type: 'text', text: '收到' }] },
    ])
    expect(items).toHaveLength(1)
    expect(items[0]?.kind === 'message' ? items[0].text : '').toBe('收到')
  })

  test('自由输入的回答保留为用户消息', () => {
    const items = buildChatItems([
      {
        role: 'assistant',
        content: [{ type: 'toolCall', name: 'ask_user', arguments: { question: '什么时候要？', options: ['今天', '这周'] } }],
      },
      { role: 'user', content: [{ type: 'text', text: '下周一之前' }] },
    ])
    const ask = items.find((item) => item.kind === 'ask')
    expect(ask && ask.kind === 'ask' ? ask.answer : undefined).toBe('下周一之前')
    expect(items.at(-1)?.kind).toBe('message')
  })
})
