import { expect, test } from 'bun:test'
import { Agent } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'

const prompt = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }], timestamp: Date.now() })

test('Pi 先接纳引导，待当前流结束后按对象身份区分同文案消息', async () => {
  let release!: () => void
  let notifyStarted!: () => void
  const hold = new Promise<void>((resolve) => { release = resolve })
  const started = new Promise<void>((resolve) => { notifyStarted = resolve })
  const deliveries: string[] = []
  const requests: string[] = []
  const first = prompt('同一条引导')
  const second = prompt('同一条引导')
  const tracking = new WeakMap([[first, 'first'], [second, 'second']])

  const agent = new Agent({ streamFn(model, context) {
    requests.push(JSON.stringify(context.messages))
    const stream = createAssistantMessageEventStream()
    const finish = () => stream.push({ type: 'done', reason: 'stop', message: {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, stopReason: 'stop',
      content: [{ type: 'text', text: '本地模拟输出' }], timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } })
    if (requests.length === 1) { notifyStarted(); void hold.then(finish) }
    else queueMicrotask(finish)
    return stream
  } })
  const unsubscribe = agent.subscribe((event) => {
    if (event.type !== 'message_start' || event.message.role !== 'user') return
    const id = tracking.get(event.message as ReturnType<typeof prompt>)
    if (id) deliveries.push(id)
  })
  const running = agent.prompt(prompt('原任务'))
  await started
  agent.steer(first)
  agent.steer(second)
  expect(deliveries).toEqual([])
  expect(requests).toHaveLength(1)
  release()
  await running
  unsubscribe()
  expect(deliveries).toEqual(['first', 'second'])
  expect(requests[1]).toContain('同一条引导')
})
