import { getChannelById, listChannels } from './channel-manager'
import {
  hasEnabledModel,
  listEnabledAgentModelChannelsFrom,
  resolveAgentModelTargetFrom,
  summarizeEnabledModels,
  type AgentModelTarget,
  type AvailableAgentModelsForChannel,
} from './agent-model-target'

export type {
  AgentModelTarget,
  AgentModelTargetSource,
  AvailableAgentModel,
  AvailableAgentModelsForChannel,
} from './agent-model-target'

export function assertEnabledModelForChannel(input: {
  channelId?: string
  modelId?: string
  purpose: string
}): string | undefined {
  if (input.modelId == null) return undefined

  const modelId = input.modelId.trim()
  if (!modelId) {
    throw new Error(`${input.purpose}模型 ID 不能为空`)
  }
  if (!input.channelId) {
    throw new Error(`${input.purpose}需要可用的 channelId`)
  }

  const channel = getChannelById(input.channelId)
  if (!channel || !channel.enabled) {
    throw new Error(`${input.purpose}引用的渠道不存在或未启用: ${input.channelId}`)
  }

  if (!hasEnabledModel(channel, modelId)) {
    throw new Error(`${input.purpose}模型不属于当前渠道或未启用: ${modelId}`)
  }

  return modelId
}

export function listEnabledAgentModelsForChannel(
  channelId: string | undefined,
  purpose: string,
): AvailableAgentModelsForChannel {
  if (!channelId) {
    throw new Error(`${purpose}需要可用的 channelId`)
  }

  const channel = getChannelById(channelId)
  if (!channel || !channel.enabled) {
    throw new Error(`${purpose}引用的渠道不存在或未启用: ${channelId}`)
  }

  return summarizeEnabledModels(channel)
}

/** 所有已启用渠道下的可用模型，供协作子会话跨渠道选择。 */
export function listEnabledAgentModelChannels(purpose: string): AvailableAgentModelsForChannel[] {
  return listEnabledAgentModelChannelsFrom(listChannels(), purpose)
}

/** 解析协作子会话目标渠道与模型，读取当前渠道配置。 */
export function resolveAgentModelTarget(input: {
  parentChannelId?: string
  parentModelId?: string
  channelId?: string
  modelId?: string
  purpose: string
}): AgentModelTarget {
  return resolveAgentModelTargetFrom({ ...input, channels: listChannels() })
}
