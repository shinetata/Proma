import { expect, test } from 'bun:test'
import { Agent } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'

const prompt = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }], timestamp: Date.now() })

function assistant(model: { api: string; provider: string; id: string }, stopReason: 'stop' | 'aborted', text: string) {
  return {
    role: 'assistant' as const,
    api: model.api as never,
    provider: model.provider,
    model: model.id,
    stopReason,
    content: [{ type: 'text' as const, text }],
    timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
}

test('运行中发送中断当前流后立即以新指令发起下一请求', async () => {
  let notifyStarted!: () => void
  const started = new Promise<void>((resolve) => { notifyStarted = resolve })
  const requests: string[] = []
  const finishReasons: string[] = []
  const agent = new Agent({ streamFn(model, context, options) {
    requests.push(JSON.stringify(context.messages))
    const stream = createAssistantMessageEventStream()
    if (requests.length === 1) {
      notifyStarted()
      options?.signal?.addEventListener('abort', () => {
        stream.push({ type: 'error', reason: 'aborted', error: assistant(model, 'aborted', '旧回答写到一半') })
      }, { once: true })
    } else {
      queueMicrotask(() => stream.push({ type: 'done', reason: 'stop', message: assistant(model, 'stop', '已按新指令处理') }))
    }
    return stream
  } })
  agent.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      finishReasons.push(String((event.message as { stopReason?: string }).stopReason))
    }
  })

  const running = agent.prompt(prompt('原任务'))
  await started
  agent.abort()
  await running

  await agent.prompt(prompt('改成另一个任务'))

  expect(finishReasons[0]).toBe('aborted')
  expect(requests).toHaveLength(2)
  expect(requests[1]).toContain('改成另一个任务')
})
