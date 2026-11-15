import { describe, expect, test } from 'bun:test'
import type { Channel } from '@proma/shared'
import { resolveTitleModelTargetFrom, scoreDeepSeekModel } from './title-model-selection'

function channel(overrides: Partial<Channel> & Pick<Channel, 'id' | 'models'>): Channel {
  return {
    name: overrides.id,
    provider: 'anthropic-compatible',
    baseUrl: 'https://example.com/v1/messages',
    apiKey: 'encrypted',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  } as Channel
}

/** 本机 Dev 渠道结构的精简副本：多个 Claude 模型 + 一个已启用的 DeepSeek 模型。 */
const realWorldChannels: Channel[] = [
  channel({
    id: 'memtensor-anthropic',
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true },
      { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', enabled: true },
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', enabled: true },
      { id: 'gemini-4-argon', name: 'Gemini 4 Argon', enabled: false },
    ],
  }),
]

describe('会话标题模型选择', () => {
  test('Given 未配置 When 渠道里有已启用 DeepSeek 模型 Then 自动挑选该模型', () => {
    const target = resolveTitleModelTargetFrom(undefined, realWorldChannels)

    expect(target).toEqual({
      channelId: 'memtensor-anthropic',
      modelId: 'deepseek-v4.1-flash-1017',
      source: 'auto',
    })
  })

  test('Given 未配置且没有 DeepSeek 模型 Then 返回 undefined 走会话模型', () => {
    const channels = [channel({
      id: 'claude-only',
      models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true }],
    })]

    expect(resolveTitleModelTargetFrom(undefined, channels)).toBeUndefined()
  })

  test('Given DeepSeek 仅在未启用渠道 Then 不挑选', () => {
    const channels = [channel({
      id: 'deepseek-official',
      provider: 'deepseek',
      enabled: false,
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', enabled: true }],
    })]

    expect(resolveTitleModelTargetFrom(undefined, channels)).toBeUndefined()
  })

  test('Given 会话模型模式 Then 走会话自身模型', () => {
    const target = resolveTitleModelTargetFrom({ mode: 'session' }, realWorldChannels)

    expect(target).toBeUndefined()
  })

  test('Given 指定的标题模型有效 Then 使用指定模型', () => {
    const target = resolveTitleModelTargetFrom(
      { mode: 'fixed', channelId: 'memtensor-anthropic', modelId: 'claude-fable-5-2' },
      realWorldChannels,
    )

    expect(target).toEqual({
      channelId: 'memtensor-anthropic',
      modelId: 'claude-fable-5-2',
      source: 'configured',
    })
  })

  test('Given 指定的标题模型已被禁用 Then 回退自动挑选', () => {
    const target = resolveTitleModelTargetFrom(
      { mode: 'fixed', channelId: 'memtensor-anthropic', modelId: 'gemini-4-argon' },
      realWorldChannels,
    )

    expect(target?.source).toBe('auto')
    expect(target?.modelId).toBe('deepseek-v4.1-flash-1017')
  })

  test('Given 多个 DeepSeek 模型 Then Flash 系列优先于 Pro', () => {
    const channels = [channel({
      id: 'deepseek-official',
      provider: 'deepseek',
      models: [
        { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true },
      ],
    })]

    const target = resolveTitleModelTargetFrom(undefined, channels)

    expect(target?.modelId).toBe('deepseek-v4.1-flash')
  })

  test('Given 订阅类渠道 Then 不参与自动挑选', () => {
    const channels = [channel({
      id: 'copilot',
      provider: 'github-copilot',
      models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', enabled: true }],
    })]

    expect(resolveTitleModelTargetFrom(undefined, channels)).toBeUndefined()
  })

  test('打分：Flash 系列高于其它 DeepSeek', () => {
    expect(scoreDeepSeekModel('deepseek-flash')).toBeGreaterThan(scoreDeepSeekModel('deepseek-v4.1-flash-1017'))
    expect(scoreDeepSeekModel('deepseek-v4.1-flash-1017')).toBeGreaterThan(scoreDeepSeekModel('deepseek-v4-pro'))
    expect(scoreDeepSeekModel('claude-opus-5-5')).toBe(0)
  })
})
