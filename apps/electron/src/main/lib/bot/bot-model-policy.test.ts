import { describe, expect, test } from 'bun:test'
import type { Channel } from '@proma/shared'
import { isBotAllowedModel, pickBotModel } from './bot-model-policy'

function channel(id: string, models: [string, boolean][], enabled = true): Channel {
  return {
    id,
    name: id,
    provider: 'custom',
    baseUrl: 'https://example.com/v1',
    apiKey: '',
    enabled,
    createdAt: 0,
    updatedAt: 0,
    models: models.map(([modelId, on]) => ({ id: modelId, name: modelId, enabled: on })),
  }
}

describe('Bot 只用 DeepSeek Flash', () => {
  test('只认 deepseek + flash，排除 vision 变体与其他模型', () => {
    expect(isBotAllowedModel('deepseek-v4.1-flash-1017')).toBe(true)
    expect(isBotAllowedModel('deepseek-flash')).toBe(true)
    expect(isBotAllowedModel('deepseek-v4-flash-vision-exp')).toBe(false)
    expect(isBotAllowedModel('deepseek-v4-pro')).toBe(false)
    expect(isBotAllowedModel('claude-opus-5-5')).toBe(false)
  })

  test('Agent 当前渠道有 flash 时优先用它', () => {
    const picked = pickBotModel([
      channel('other', [['deepseek-flash', true]]),
      channel('memtensor', [['claude-opus-5-5', true], ['deepseek-v4.1-flash-1017', true]]),
    ], { agentChannelId: 'memtensor' })
    expect(picked.channel.id).toBe('memtensor')
    expect(picked.modelId).toBe('deepseek-v4.1-flash-1017')
  })

  test('设置指定的非 flash 模型会被忽略，仍落到 flash', () => {
    const picked = pickBotModel([
      channel('memtensor', [['claude-opus-5-5', true], ['deepseek-v4.1-flash-1017', true]]),
    ], { botChannelId: 'memtensor', botModelId: 'claude-opus-5-5' })
    expect(picked.modelId).toBe('deepseek-v4.1-flash-1017')
  })

  test('当前渠道没有 flash 就去别的已启用渠道找；禁用的渠道和模型不算', () => {
    const picked = pickBotModel([
      channel('agent', [['claude-opus-5-5', true]]),
      channel('off', [['deepseek-flash', true]], false),
      channel('ds', [['deepseek-v4-flash', false], ['deepseek-flash', true]]),
    ], { agentChannelId: 'agent' })
    expect(picked.channel.id).toBe('ds')
    expect(picked.modelId).toBe('deepseek-flash')
  })

  test('哪里都没有 flash 时明确报错，不退到别的模型', () => {
    expect(() => pickBotModel([
      channel('agent', [['claude-opus-5-5', true]]),
    ], { agentChannelId: 'agent' })).toThrow('只使用 DeepSeek Flash')
  })
})
