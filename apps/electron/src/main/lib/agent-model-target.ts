/**
 * 协作子会话的渠道/模型解析规则（纯函数，不读写渠道配置）。
 *
 * 从 agent-model-selection 拆出，便于在不需要 Electron 的环境里直接单测：
 * 同一网关按协议拆成多个渠道时，子会话必须能跨渠道选模型。
 */

import type { Channel, ProviderType } from '@proma/shared'

export interface AvailableAgentModel {
  id: string
  name: string
  source?: 'manual' | 'fetched'
}

export interface AvailableAgentModelsForChannel {
  channelId: string
  channelName: string
  provider: ProviderType
  models: AvailableAgentModel[]
}

/** 模型解析来源，用于让调用方与用户知道这个模型是被谁指定的。 */
export type AgentModelTargetSource =
  /** 显式给出 channelId（可能同时给出 modelId） */
  | 'explicit-channel'
  /** 未给 channelId，但父渠道已启用该模型 */
  | 'parent-channel'
  /** 未给 channelId，模型只在另一个已启用渠道存在，按唯一命中解析 */
  | 'unique-model'
  /** 未指定任何模型，继承父渠道与父模型 */
  | 'parent-inherited'

export interface AgentModelTarget {
  channelId: string
  channelName: string
  modelId?: string
  resolvedFrom: AgentModelTargetSource
}

export function summarizeEnabledModels(channel: Channel): AvailableAgentModelsForChannel {
  return {
    channelId: channel.id,
    channelName: channel.name,
    provider: channel.provider,
    models: channel.models
      .filter((model) => model.enabled)
      .map((model) => ({
        id: model.id,
        name: model.name,
        source: model.source,
      })),
  }
}

/**
 * 列出已启用渠道下的已启用模型。
 *
 * 协作子会话允许跨渠道选模型（同一网关按协议拆成多个渠道时尤其需要），
 * 因此不能只看父会话渠道。返回按渠道分组，保持传入顺序。
 */
export function listEnabledAgentModelChannelsFrom(
  channels: readonly Channel[],
  purpose: string,
): AvailableAgentModelsForChannel[] {
  const enabled = channels.filter((channel) => channel.enabled)
  if (enabled.length === 0) {
    throw new Error(`${purpose}需要至少一个已启用的渠道`)
  }
  return enabled
    .map((channel) => summarizeEnabledModels(channel))
    .filter((summary) => summary.models.length > 0)
}

/**
 * 解析协作子会话的目标渠道与模型。
 *
 * 规则（顺序即优先级）：
 * 1. 给出 channelId：必须存在且已启用，给出 modelId 时校验已在该渠道启用；
 * 2. 只给 modelId：父渠道有则用父渠道（保持原有行为）；
 * 3. 父渠道没有但全渠道唯一命中：自动解析到该渠道，避免模型名在父渠道不可见时无法使用；
 * 4. 多渠道命中：报错并列出候选渠道，要求显式补 channelId；
 * 5. 完全没给 modelId：继承父渠道与父模型。
 */
export function resolveAgentModelTargetFrom(input: {
  channels: readonly Channel[]
  parentChannelId?: string
  parentModelId?: string
  channelId?: string
  modelId?: string
  purpose: string
}): AgentModelTarget {
  const { channels } = input
  const findChannel = (id: string): Channel | undefined => channels.find((item) => item.id === id)
  const requestedChannelId = input.channelId?.trim() || undefined
  const requestedModelId = input.modelId?.trim() || undefined
  const parentChannelId = input.parentChannelId?.trim() || undefined
  const parentModelId = input.parentModelId?.trim() || undefined

  if (requestedChannelId) {
    const channel = requireEnabledChannel(requestedChannelId, input.purpose, findChannel)
    if (requestedModelId && !hasEnabledModel(channel, requestedModelId)) {
      throw new Error(`${input.purpose}模型未在渠道「${channel.name}」中启用: ${requestedModelId}`)
    }
    return {
      channelId: channel.id,
      channelName: channel.name,
      modelId: requestedModelId,
      resolvedFrom: 'explicit-channel',
    }
  }

  if (requestedModelId) {
    const parentChannel = parentChannelId ? findChannel(parentChannelId) : undefined
    if (parentChannel?.enabled && hasEnabledModel(parentChannel, requestedModelId)) {
      return {
        channelId: parentChannel.id,
        channelName: parentChannel.name,
        modelId: requestedModelId,
        resolvedFrom: 'parent-channel',
      }
    }

    const matches = listEnabledAgentModelChannelsFrom(channels, input.purpose).filter((summary) =>
      summary.models.some((model) => model.id === requestedModelId),
    )
    if (matches.length === 1) {
      const matched = matches[0]!
      return {
        channelId: matched.channelId,
        channelName: matched.channelName,
        modelId: requestedModelId,
        resolvedFrom: 'unique-model',
      }
    }
    if (matches.length === 0) {
      throw new Error(`${input.purpose}在已启用渠道中找不到已启用的模型: ${requestedModelId}`)
    }
    throw new Error(
      `${input.purpose}模型 ${requestedModelId} 同时存在于多个渠道（${matches
        .map((summary) => summary.channelName)
        .join('、')}），请同时指定 channelId`,
    )
  }

  if (!parentChannelId) {
    throw new Error(`${input.purpose}需要可用的 channelId`)
  }
  const inherited = requireEnabledChannel(parentChannelId, input.purpose, findChannel)
  return {
    channelId: inherited.id,
    channelName: inherited.name,
    modelId: parentModelId,
    resolvedFrom: 'parent-inherited',
  }
}

function requireEnabledChannel(
  channelId: string,
  purpose: string,
  findChannel: (id: string) => Channel | undefined,
): Channel {
  const channel = findChannel(channelId)
  if (!channel || !channel.enabled) {
    throw new Error(`${purpose}引用的渠道不存在或未启用: ${channelId}`)
  }
  return channel
}

export function hasEnabledModel(channel: Channel, modelId: string): boolean {
  return channel.models.some((model) => model.id === modelId && model.enabled)
}
