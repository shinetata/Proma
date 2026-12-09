import { describe, expect, test } from 'bun:test'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  createAnthropicThinkingBindingExtension,
  createAnthropicThinkingBindingState,
  injectAnthropicThinkingBinding,
  isThinkingBindingRejection,
  recoverAnthropicThinkingBindingRejection,
  shouldEnableAnthropicThinkingBinding,
  THINKING_BINDING_BETA,
} from './pi-anthropic-thinking-binding'

type TestPayload = Record<string, unknown>

/** 实测截获的 claude-opus-5-5 请求形态：adaptive + effort，但没有 block_binding / betas。 */
function claudePayload(overrides: TestPayload = {}): TestPayload {
  return {
    model: 'claude-opus-5-5',
    max_tokens: 128_000,
    stream: true,
    thinking: { type: 'adaptive', display: 'summarized' },
    output_config: { effort: 'xhigh' },
    ...overrides,
  }
}

function thinkingOf(payload: unknown): Record<string, unknown> {
  return (payload as TestPayload).thinking as Record<string, unknown>
}

function betasOf(payload: unknown): unknown[] {
  return (payload as TestPayload).betas as unknown[]
}

/** 只捕获 before_provider_request 的处理函数，模拟 Pi extension runner。 */
function createExtensionHost(): {
  pi: ExtensionAPI
  invoke: (payload: unknown) => unknown
} {
  let handler: ((event: { type: 'before_provider_request'; payload: unknown }) => unknown) | undefined
  const pi = {
    on(event: string, registered: typeof handler) {
      if (event === 'before_provider_request') handler = registered
      return () => {}
    },
  } as unknown as ExtensionAPI

  return {
    pi,
    invoke: (payload) => {
      if (!handler) throw new Error('before_provider_request 未注册')
      return handler({ type: 'before_provider_request', payload })
    },
  }
}

describe('injectAnthropicThinkingBinding', () => {
  test('Given Claude adaptive thinking 且无 block_binding Then 补 drop_block 与 beta', () => {
    const injected = injectAnthropicThinkingBinding(claudePayload())

    expect(thinkingOf(injected)).toEqual({
      type: 'adaptive',
      display: 'summarized',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
    expect(betasOf(injected)).toEqual([THINKING_BINDING_BETA])
  })

  test('Given Claude enabled thinking Then 同样补 block_binding 与 beta', () => {
    const payload = claudePayload({ thinking: { type: 'enabled', budget_tokens: 32_000 } })
    const injected = injectAnthropicThinkingBinding(payload)

    expect(thinkingOf(injected)).toMatchObject({
      type: 'enabled',
      budget_tokens: 32_000,
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
    expect(betasOf(injected)).toEqual([THINKING_BINDING_BETA])
  })

  test('Given 非 Claude 模型 Then 不改写请求', () => {
    const payload = claudePayload({ model: 'gpt-6.2-sol' })
    expect(injectAnthropicThinkingBinding(payload)).toBe(payload)
  })

  test('Given thinking 为 disabled 或缺失 Then 不注入 block_binding', () => {
    const disabled = claudePayload({ thinking: { type: 'disabled' } })
    expect(injectAnthropicThinkingBinding(disabled)).toBe(disabled)

    const missing = claudePayload()
    delete missing.thinking
    expect(injectAnthropicThinkingBinding(missing)).toBe(missing)
  })

  test('Given betas 已存在 Then 保留原顺序、去重并追加 binding beta', () => {
    const payload = claudePayload({
      betas: ['interleaved-thinking-2025-05-14', 'interleaved-thinking-2025-05-14'],
    })
    expect(betasOf(injectAnthropicThinkingBinding(payload))).toEqual([
      'interleaved-thinking-2025-05-14',
      THINKING_BINDING_BETA,
    ])
  })

  test('Given betas 已包含 binding beta Then 不重复追加', () => {
    const payload = claudePayload({ betas: [THINKING_BINDING_BETA] })
    const injected = injectAnthropicThinkingBinding(payload)

    expect(betasOf(injected)).toEqual([THINKING_BINDING_BETA])
    expect(thinkingOf(injected).block_binding).toEqual({ prefix_mismatch_behavior: 'drop_block' })
  })

  test('Given 调用方已设置 block_binding Then 保留其值，只补 beta', () => {
    const payload = claudePayload({
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'error' } },
    })
    const injected = injectAnthropicThinkingBinding(payload)

    expect(thinkingOf(injected).block_binding).toEqual({ prefix_mismatch_behavior: 'error' })
    expect(betasOf(injected)).toEqual([THINKING_BINDING_BETA])
  })

  test('Given block_binding 与 beta 都已存在 Then 返回原对象，避免无意义缓存失效', () => {
    const payload = claudePayload({
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      betas: [THINKING_BINDING_BETA],
    })
    expect(injectAnthropicThinkingBinding(payload)).toBe(payload)
  })

  test('Given 降级状态已置位 Then 本次 query 后续请求不再注入', () => {
    const state = createAnthropicThinkingBindingState()
    state.disabled = true
    const payload = claudePayload()

    expect(injectAnthropicThinkingBinding(payload, state)).toBe(payload)
  })
})

describe('shouldEnableAnthropicThinkingBinding', () => {
  test('Given anthropic / anthropic-compatible 渠道的 Claude 模型 Then 启用', () => {
    expect(shouldEnableAnthropicThinkingBinding('anthropic-messages', 'claude-opus-5-5')).toBe(true)
    expect(shouldEnableAnthropicThinkingBinding('anthropic-messages', 'Claude-Fable-5-2')).toBe(true)
  })

  test('Given 非 Anthropic Messages 协议或非 Claude 模型 Then 不启用', () => {
    expect(shouldEnableAnthropicThinkingBinding('openai-completions', 'claude-opus-5-5')).toBe(false)
    expect(shouldEnableAnthropicThinkingBinding('anthropic-messages', 'qwen4-max')).toBe(false)
    expect(shouldEnableAnthropicThinkingBinding(undefined, undefined)).toBe(false)
  })
})

describe('官方端点和第三方中转的注入一致性', () => {
  test('Given 官方 Anthropic 或 Memtensor 中转 Then 请求体注入相同，baseUrl 不参与判定', () => {
    // 两个渠道在 Proma 中都解析为 anthropic-messages；官方端点同样支持该 beta，
    // 不支持它的网关由 400 降级兜底，因此不按 baseUrl 区分。
    const official = injectAnthropicThinkingBinding(claudePayload({ model: 'claude-opus-5-5' }))
    const relay = injectAnthropicThinkingBinding(claudePayload({ model: 'claude-opus-5-5' }))
    expect(official).toEqual(relay)
    expect(thinkingOf(official)).toHaveProperty('block_binding')
  })
})

describe('recoverAnthropicThinkingBindingRejection', () => {
  test('Given 上游以 Extra inputs are not permitted 拒绝 Then 关闭注入并允许重试', () => {
    const state = createAnthropicThinkingBindingState()
    const failed = { stopReason: 'error' }

    expect(recoverAnthropicThinkingBindingRejection(
      state,
      failed,
      '400 thinking.block_binding: Extra inputs are not permitted',
    )).toBe(true)
    expect(state.disabled).toBe(true)

    // 同一条失败消息被 Pi 再次询问时保持「应重试」的结论。
    expect(recoverAnthropicThinkingBindingRejection(state, failed, 'Extra inputs are not permitted')).toBe(true)
  })

  test('Given 上游点名 thinking-binding-controls beta Then 同样降级', () => {
    const state = createAnthropicThinkingBindingState()
    expect(recoverAnthropicThinkingBindingRejection(
      state,
      {},
      `unsupported beta: ${THINKING_BINDING_BETA}`,
    )).toBe(true)
    expect(state.disabled).toBe(true)
  })

  test('Given 降级后出现新的失败消息 Then 不再无限重试', () => {
    const state = createAnthropicThinkingBindingState()
    recoverAnthropicThinkingBindingRejection(state, {}, 'Extra inputs are not permitted')

    expect(recoverAnthropicThinkingBindingRejection(state, {}, 'Extra inputs are not permitted')).toBe(false)
  })

  test('Given 与字段无关的错误 Then 不改变状态', () => {
    const state = createAnthropicThinkingBindingState()
    expect(recoverAnthropicThinkingBindingRejection(state, {}, '400 invalid tool schema')).toBe(false)
    expect(state.disabled).toBe(false)
    expect(isThinkingBindingRejection('rate limit exceeded')).toBe(false)
  })
})

describe('createAnthropicThinkingBindingExtension', () => {
  test('Given Pi 触发 before_provider_request Then 返回改写后的 payload', () => {
    const host = createExtensionHost()
    createAnthropicThinkingBindingExtension()(host.pi)

    const updated = host.invoke(claudePayload())
    expect(thinkingOf(updated).block_binding).toEqual({ prefix_mismatch_behavior: 'drop_block' })
    expect(betasOf(updated)).toContain(THINKING_BINDING_BETA)
  })

  test('Given 无需改写 Then 返回 undefined，保持 Pi 原 payload', () => {
    const host = createExtensionHost()
    createAnthropicThinkingBindingExtension()(host.pi)

    expect(host.invoke(claudePayload({ model: 'qwen4-max' }))).toBeUndefined()
  })
})
