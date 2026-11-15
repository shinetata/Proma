import { describe, expect, test } from 'bun:test'
import type { Channel, ProviderType } from '@proma/shared'
import {
  listEnabledAgentModelChannelsFrom,
  resolveAgentModelTargetFrom,
} from './agent-model-target'

/**
 * 跨渠道委派解析规则：
 * 1. 显式 channelId 优先；
 * 2. 只给 modelId 时父渠道优先；
 * 3. 父渠道没有、全渠道唯一命中则自动解析；
 * 4. 多渠道命中要求补 channelId；
 * 5. 完全不给则继承父渠道与父模型。
 */

function makeChannel(input: {
  id: string
  name: string
  provider?: ProviderType
  enabled?: boolean
  models: Array<{ id: string; enabled?: boolean }>
}): Channel {
  return {
    id: input.id,
    name: input.name,
    provider: input.provider ?? 'anthropic-compatible',
    baseUrl: 'https://api-int.memtensor.cn/v1/messages',
    apiKey: 'encrypted',
    enabled: input.enabled ?? true,
    models: input.models.map((model) => ({
      id: model.id,
      name: model.id,
      enabled: model.enabled ?? true,
    })),
    createdAt: 0,
    updatedAt: 0,
  }
}

const anthropicChannel = makeChannel({
  id: 'ch-anthropic',
  name: 'Memtensor Anthropic',
  models: [{ id: 'claude-opus-5-5' }, { id: 'deepseek-v4.1-flash-1017' }],
})
const googleChannel = makeChannel({
  id: 'ch-google',
  name: 'Memtensor Google',
  provider: 'google',
  models: [{ id: 'gemini-4-argon' }, { id: 'gemini-4-carbon' }],
})
const responsesChannel = makeChannel({
  id: 'ch-responses',
  name: 'Memtensor Responses',
  provider: 'openai-responses',
  models: [{ id: 'gpt-6.1-sol' }],
})
const disabledChannel = makeChannel({
  id: 'ch-disabled',
  name: '旧渠道',
  enabled: false,
  models: [{ id: 'legacy-model' }],
})

const channels = [anthropicChannel, googleChannel, responsesChannel, disabledChannel]

describe('resolveAgentModelTargetFrom', () => {
  test('Given 未指定模型 When 解析 Then 继承父渠道与父模型', () => {
    const target = resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-google',
      parentModelId: 'gemini-4-argon',
      purpose: '创建协作子会话',
    })
    expect(target).toEqual({
      channelId: 'ch-google',
      channelName: 'Memtensor Google',
      modelId: 'gemini-4-argon',
      resolvedFrom: 'parent-inherited',
    })
  })

  test('Given 显式 channelId 且模型在该渠道 When 解析 Then 使用该渠道', () => {
    const target = resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-google',
      parentModelId: 'gemini-4-argon',
      channelId: 'ch-anthropic',
      modelId: 'deepseek-v4.1-flash-1017',
      purpose: '创建协作子会话',
    })
    expect(target.channelId).toBe('ch-anthropic')
    expect(target.modelId).toBe('deepseek-v4.1-flash-1017')
    expect(target.resolvedFrom).toBe('explicit-channel')
  })

  test('Given 显式 channelId 但模型未在该渠道启用 When 解析 Then 报错并指出渠道', () => {
    expect(() => resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-google',
      channelId: 'ch-anthropic',
      modelId: 'gemini-4-argon',
      purpose: '创建协作子会话',
    })).toThrow('模型未在渠道「Memtensor Anthropic」中启用: gemini-4-argon')
  })

  test('Given 显式 channelId 指向已停用渠道 When 解析 Then 报错', () => {
    expect(() => resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-google',
      channelId: 'ch-disabled',
      modelId: 'legacy-model',
      purpose: '创建协作子会话',
    })).toThrow('引用的渠道不存在或未启用: ch-disabled')
  })

  test('Given 只给模型且父渠道也有 When 解析 Then 保持父渠道', () => {
    const target = resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-anthropic',
      parentModelId: 'claude-opus-5-5',
      modelId: 'deepseek-v4.1-flash-1017',
      purpose: '创建协作子会话',
    })
    expect(target.channelId).toBe('ch-anthropic')
    expect(target.resolvedFrom).toBe('parent-channel')
  })

  test('Given 只给模型且父渠道没有 When 解析 Then 按唯一命中跨渠道解析', () => {
    const target = resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-google',
      parentModelId: 'gemini-4-argon',
      modelId: 'deepseek-v4.1-flash-1017',
      purpose: '创建协作子会话',
    })
    expect(target.channelId).toBe('ch-anthropic')
    expect(target.channelName).toBe('Memtensor Anthropic')
    expect(target.resolvedFrom).toBe('unique-model')
  })

  test('Given 模型名在多个渠道存在 When 只给模型 Then 报错并要求补 channelId', () => {
    const duplicated = [
      makeChannel({ id: 'ch-parent', name: '父渠道', models: [{ id: 'other-model' }] }),
      makeChannel({ id: 'ch-a', name: '渠道 A', models: [{ id: 'shared-model' }] }),
      makeChannel({ id: 'ch-b', name: '渠道 B', models: [{ id: 'shared-model' }] }),
    ]
    expect(() => resolveAgentModelTargetFrom({
      channels: duplicated,
      parentChannelId: 'ch-parent',
      parentModelId: 'other-model',
      modelId: 'shared-model',
      purpose: '创建协作子会话',
    })).toThrow('同时存在于多个渠道（渠道 A、渠道 B）')
  })

  test('Given 只给模型且任何渠道都没有 When 解析 Then 报错', () => {
    expect(() => resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-google',
      modelId: 'not-exist',
      purpose: '创建协作子会话',
    })).toThrow('找不到已启用的模型: not-exist')
  })

  test('Given 模型在渠道内被单独禁用 When 解析 Then 不参与匹配', () => {
    const partiallyDisabled = [
      makeChannel({
        id: 'ch-x',
        name: '渠道 X',
        models: [{ id: 'kept' }, { id: 'hidden', enabled: false }],
      }),
    ]
    expect(() => resolveAgentModelTargetFrom({
      channels: partiallyDisabled,
      modelId: 'hidden',
      purpose: '创建协作子会话',
    })).toThrow('找不到已启用的模型: hidden')
  })

  test('Given 父渠道停用但模型仍在其它渠道 When 只给模型 Then 跨渠道解析', () => {
    const target = resolveAgentModelTargetFrom({
      channels,
      parentChannelId: 'ch-disabled',
      parentModelId: 'legacy-model',
      modelId: 'gpt-6.1-sol',
      purpose: '创建协作子会话',
    })
    expect(target.channelId).toBe('ch-responses')
    expect(target.resolvedFrom).toBe('unique-model')
  })
})

describe('listEnabledAgentModelChannelsFrom', () => {
  test('Given 多渠道配置 When 列出 Then 跳过停用渠道与停用模型', () => {
    const summaries = listEnabledAgentModelChannelsFrom(channels, '读取协作子会话可用模型')
    expect(summaries.map((summary) => summary.channelId)).toEqual([
      'ch-anthropic',
      'ch-google',
      'ch-responses',
    ])
    expect(summaries[1]!.models.map((model) => model.id)).toEqual(['gemini-4-argon', 'gemini-4-carbon'])
    expect(summaries[0]!.provider).toBe('anthropic-compatible')
    expect(summaries[1]!.provider).toBe('google')
  })

  test('Given 全部渠道停用 When 列出 Then 报错提示需要启用渠道', () => {
    expect(() => listEnabledAgentModelChannelsFrom([disabledChannel], '读取协作子会话可用模型'))
      .toThrow('需要至少一个已启用的渠道')
  })

  test('Given 渠道存在但全部模型停用 When 列出 Then 返回空列表', () => {
    const noModel = makeChannel({ id: 'ch-empty', name: '空渠道', models: [{ id: 'off', enabled: false }] })
    expect(listEnabledAgentModelChannelsFrom([noModel], '读取协作子会话可用模型')).toEqual([])
  })
})
