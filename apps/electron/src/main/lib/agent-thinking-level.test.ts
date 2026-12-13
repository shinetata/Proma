import { describe, expect, test } from 'bun:test'
import { resolvePiThinkingLevel } from './agent-thinking-level'

describe('Pi thinking level resolver', () => {
  test('Given OpenAI session override When resolving Then uses the per-session level', () => {
    expect(resolvePiThinkingLevel(
      { agentThinking: { type: 'adaptive' }, agentEffort: 'medium' },
      { openAIThinkingLevel: 'off' },
      'openai-codex',
      'gpt-5.5',
    )).toBe('off')
  })

  test.each(['openai', 'openai-responses', 'custom'] as const)(
    'Given third-party %s GPT-5.6 When session has max override Then uses it',
    (provider) => {
      expect(resolvePiThinkingLevel(
        { agentThinking: { type: 'adaptive' }, agentEffort: 'medium' },
        { openAIThinkingLevel: 'max' },
        provider,
        'gpt-5.6-terra',
      )).toBe('max')
    },
  )

  test('Given a persisted max override When switching to GPT-5.5 Then clamps it to xhigh', () => {
    expect(resolvePiThinkingLevel(
      { agentThinking: { type: 'adaptive' }, agentEffort: 'medium' },
      { openAIThinkingLevel: 'max' },
      'custom',
      'gpt-5.5',
    )).toBe('xhigh')
  })

  test('Given non-OpenAI provider When session has OpenAI override Then keeps global Pi thinking level', () => {
    expect(resolvePiThinkingLevel(
      { agentThinking: { type: 'adaptive' }, agentEffort: 'medium' },
      { openAIThinkingLevel: 'xhigh' },
      'anthropic',
    )).toBe('medium')
  })

  test('Given no session override When global max effort is selected Then maps it to xhigh', () => {
    expect(resolvePiThinkingLevel(
      { agentThinking: { type: 'adaptive' }, agentEffort: 'max' },
      undefined,
      'openai-responses',
    )).toBe('xhigh')
  })

  test('Given Memtensor M4 When 读取旧档位或当前会话覆盖 Then 默认 high、off 归 low、max 保持原样', () => {
    const baseUrl = 'https://api-int.memtensor.cn/v1/messages'
    const resolve = (level?: 'off' | 'max') => resolvePiThinkingLevel(
      { agentThinking: { type: 'adaptive' } },
      level ? { reasoningLevel: level } : undefined,
      'anthropic-compatible',
      'MiniMax/MiniMax-M4',
      undefined,
      baseUrl,
    )
    expect(resolve()).toBe('high')
    expect(resolve('off')).toBe('low')
    expect(resolve('max')).toBe('max')
  })

  test('Given GPT-6.3 Astra When 未设置档位 Then 默认 low、off 归 low、max 保持', () => {
    for (const provider of ['openai', 'openai-responses', 'custom'] as const) {
      const resolve = (level?: 'off' | 'max') => resolvePiThinkingLevel(
        { agentThinking: { type: 'adaptive' } },
        level ? { reasoningLevel: level } : undefined,
        provider,
        'gpt-6.3-astra',
      )
      expect(resolve()).toBe('low')
      expect(resolve('off')).toBe('low')
      expect(resolve('max')).toBe('max')
    }
  })

  test('Given GLM-5.3 and a disabled legacy setting When resolving Then keeps lightweight reasoning enabled', () => {
    expect(resolvePiThinkingLevel(
      { agentThinking: { type: 'disabled' }, agentEffort: 'high' },
      { reasoningLevel: 'off' },
      'zhipu',
      'glm-5.3',
    )).toBe('low')
  })

  test('Given GLM-5.3 and no override When resolving Then defaults to max reasoning', () => {
    expect(resolvePiThinkingLevel(
      { agentThinking: { type: 'adaptive' } },
      undefined,
      'zhipu-coding',
      'glm-5.3',
    )).toBe('max')
  })
})
