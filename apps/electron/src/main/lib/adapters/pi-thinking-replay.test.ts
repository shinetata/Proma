import { describe, expect, test } from 'bun:test'
import {
  applySystemDriftThinkingPolicy,
  applyThinkingReplayPolicy,
  createThinkingReplayState,
  MAX_THINKING_SIGNATURE_RECOVERIES,
  prepareThinkingSignatureRecovery,
  resolveDefaultThinkingReplayMode,
} from './pi-thinking-replay'

interface TestMessage {
  role: string
  content: unknown
  timestamp?: number
}

function assistant(timestamp: number, signature?: string): TestMessage {
  return {
    role: 'assistant',
    timestamp,
    content: [
      { type: 'thinking', thinking: `思考 ${timestamp}`, ...(signature ? { thinkingSignature: signature } : {}) },
      { type: 'toolCall', id: `call-${timestamp}`, name: 'bash', arguments: {} },
    ],
  }
}

function toolResult(timestamp: number): TestMessage {
  return { role: 'toolResult', timestamp, content: [{ type: 'text', text: 'ok' }] }
}

function thinkingCount(message: TestMessage | undefined): number {
  const content = message?.content
  return Array.isArray(content) ? content.filter((block) => block.type === 'thinking').length : 0
}

describe('prepareThinkingSignatureRecovery', () => {
  test('Given 同一条失败消息被多次询问 Then 只计一次并保持可重试', () => {
    const state = createThinkingReplayState()
    const failed = { stopReason: 'error' }

    expect(prepareThinkingSignatureRecovery(state, failed, { supported: true, now: 100 })).toBe('started')
    expect(prepareThinkingSignatureRecovery(state, failed, { supported: true, now: 200 })).toBe('pending')
    expect(state.signatureRecovery.attempts).toBe(1)
    expect(state.signatureRecovery.stripSignedBefore).toBe(100)
  })

  test('Given 原地恢复次数用尽 Then 交给编排层', () => {
    const state = createThinkingReplayState()
    for (let attempt = 1; attempt <= MAX_THINKING_SIGNATURE_RECOVERIES; attempt += 1) {
      expect(prepareThinkingSignatureRecovery(state, {}, { supported: true, now: attempt })).toBe('started')
    }
    expect(prepareThinkingSignatureRecovery(state, {}, { supported: true })).toBe('exhausted')
    expect(state.signatureRecovery.stripSignedBefore).toBe(MAX_THINKING_SIGNATURE_RECOVERIES)
  })

  test('Given 协议不校验签名或处于 legacy 排查模式 Then 不做原地恢复', () => {
    expect(prepareThinkingSignatureRecovery(createThinkingReplayState(), {}, { supported: false })).toBe('unsupported')
    expect(prepareThinkingSignatureRecovery(createThinkingReplayState('legacy'), {}, { supported: true })).toBe('unsupported')
  })
})

describe('applyThinkingReplayPolicy', () => {
  const messages: TestMessage[] = [
    { role: 'user', timestamp: 1, content: '上一轮' },
    assistant(2, 'sig-previous-turn'),
    toolResult(3),
    { role: 'user', timestamp: 10, content: '当前轮' },
    assistant(11, 'sig-before-error'),
    toolResult(12),
    assistant(20, 'sig-after-retry'),
    toolResult(21),
  ]

  test('Given 未发生签名错误 Then 只剥离之前轮次的思考块', () => {
    const result = applyThinkingReplayPolicy(messages, createThinkingReplayState(), { supported: true })

    expect(thinkingCount(result[1])).toBe(0)
    expect(thinkingCount(result[4])).toBe(1)
    expect(thinkingCount(result[6])).toBe(1)
  })

  test('Given 签名错误已记录剥离时点 Then 剥离当前轮中此前生成的思考块，保留重试后生成的', () => {
    const state = createThinkingReplayState()
    prepareThinkingSignatureRecovery(state, {}, { supported: true, now: 15 })
    const result = applyThinkingReplayPolicy(messages, state, { supported: true })

    expect(thinkingCount(result[1])).toBe(0)
    expect(thinkingCount(result[4])).toBe(0)
    expect(thinkingCount(result[6])).toBe(1)
    // 工具调用与工具结果不受影响，同一 transcript 可以原地继续。
    expect((result[4]?.content as Array<{ type: string }>).map((block) => block.type)).toEqual(['toolCall'])
    expect(result[5]).toBe(messages[5])
  })

  test('Given 无签名思考块 Then 剥离时点不改动它们', () => {
    const state = createThinkingReplayState()
    prepareThinkingSignatureRecovery(state, {}, { supported: true, now: 100 })
    const unsigned = [{ role: 'user', timestamp: 1, content: 'q' }, assistant(2)]

    expect(applyThinkingReplayPolicy(unsigned, state, { supported: true })).toBe(unsigned)
  })

  test('Given 协议不校验签名 Then 原样返回', () => {
    const state = createThinkingReplayState()
    prepareThinkingSignatureRecovery(state, {}, { supported: true, now: 100 })

    expect(applyThinkingReplayPolicy(messages, state, { supported: false })).toBe(messages)
  })

  test('Given none 模式（第三方 Claude 默认）Then 剥离全部带签名思考块，保留工具调用', () => {
    const result = applyThinkingReplayPolicy(messages, createThinkingReplayState('none'), { supported: true })

    expect(thinkingCount(result[1])).toBe(0)
    expect(thinkingCount(result[4])).toBe(0)
    expect(thinkingCount(result[6])).toBe(0)
    expect((result[6]?.content as Array<{ type: string }>).map((block) => block.type)).toEqual(['toolCall'])
    expect(result[5]).toBe(messages[5])
  })
})

describe('applySystemDriftThinkingPolicy', () => {
  function system(text: string): TestMessage {
    return { role: 'system', content: text }
  }

  test('Given 首次请求 Then 只记录 system 哈希，不改写消息', () => {
    const state = createThinkingReplayState()
    const messages = [system('system A'), assistant(2, 'sig-1')]

    expect(applySystemDriftThinkingPolicy(messages, state, { supported: true })).toBe(messages)
    expect(state.lastSystemHash).toBeString()
  })

  test('Given system 未变化 Then 保留当前轮与历史思考块', () => {
    const state = createThinkingReplayState()
    applySystemDriftThinkingPolicy([system('system A'), assistant(2, 'sig-1')], state, { supported: true })
    const messages = [
      system('system A'),
      assistant(2, 'sig-1'),
      { role: 'user', timestamp: 3, content: '继续' },
      assistant(4, 'sig-2'),
    ]

    expect(applySystemDriftThinkingPolicy(messages, state, { supported: true })).toBe(messages)
  })

  test('Given system 变化 Then 同一请求内剥离全部带签名思考块，包括当前轮', () => {
    const state = createThinkingReplayState()
    applySystemDriftThinkingPolicy([system('system A'), assistant(2, 'sig-1')], state, { supported: true })
    const messages = [
      system('system B'),
      { role: 'user', timestamp: 1, content: '你好' },
      assistant(2, 'sig-1'),
      { role: 'user', timestamp: 3, content: '继续' },
      assistant(4, 'sig-2'),
      assistant(6),
    ]

    const result = applySystemDriftThinkingPolicy(messages, state, { supported: true })

    expect(thinkingCount(result[2])).toBe(0)
    expect(thinkingCount(result[4])).toBe(0)
    // 无签名的思考块上游不校验，保留。
    expect(thinkingCount(result[5])).toBe(1)
    // 工具调用保留，同一 transcript 可以继续。
    expect((result[2]?.content as Array<{ type: string }>).map((block) => block.type)).toEqual(['toolCall'])
  })

  test('Given system 变化但没有带签名思考块 Then 返回原数组引用', () => {
    const state = createThinkingReplayState()
    applySystemDriftThinkingPolicy([system('system A')], state, { supported: true })
    const messages = [system('system B'), assistant(2)]

    expect(applySystemDriftThinkingPolicy(messages, state, { supported: true })).toBe(messages)
  })

  test('Given 协议不校验签名或 legacy 模式 Then 不记录、不改写', () => {
    const unsupported = createThinkingReplayState()
    const messages = [system('system A'), assistant(2, 'sig-1')]
    expect(applySystemDriftThinkingPolicy(messages, unsupported, { supported: false })).toBe(messages)
    expect(unsupported.lastSystemHash).toBeUndefined()

    const legacy = createThinkingReplayState('legacy')
    expect(applySystemDriftThinkingPolicy(messages, legacy, { supported: true })).toBe(messages)
    expect(legacy.lastSystemHash).toBeUndefined()
  })
})

describe('resolveDefaultThinkingReplayMode', () => {
  test('Given 官方 Anthropic 端点 Then 按轮次重放，保留当前轮推理', () => {
    expect(resolveDefaultThinkingReplayMode(
      'anthropic-compatible',
      'anthropic-messages',
      'https://api.anthropic.com',
      'claude-opus-5-5',
    )).toBe('turn')
  })

  test('Given 第三方 Anthropic 兼容端点 Then 不回传签名思考块', () => {
    // 真机验证：Memtensor 网关接受 block_binding 字段但不转发给上游，
    // 前缀漂移仍会 400；去掉思考块后普通对话与工具循环都稳定 200。
    expect(resolveDefaultThinkingReplayMode(
      'anthropic-compatible',
      'anthropic-messages',
      'https://api-int.memtensor.cn/v1/messages',
      'claude-opus-5-5',
    )).toBe('none')
  })

  test('Given 非 Claude 模型或非 Anthropic 协议 Then 保持轮次策略', () => {
    expect(resolveDefaultThinkingReplayMode(
      'anthropic-compatible',
      'anthropic-messages',
      'https://api-int.memtensor.cn/v1/messages',
      'deepseek-v4.1-flash-1017',
    )).toBe('turn')
    expect(resolveDefaultThinkingReplayMode(
      'anthropic-compatible',
      'openai-completions',
      'https://api.openai.com/v1',
      'claude-opus-5-5',
    )).toBe('turn')
    // 官方 provider 不受影响。
    expect(resolveDefaultThinkingReplayMode(
      'anthropic',
      'anthropic-messages',
      'https://api.anthropic.com',
      'claude-opus-5-5',
    )).toBe('turn')
  })
})
