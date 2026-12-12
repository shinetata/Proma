/**
 * Bot 用哪个模型
 *
 * 只允许 DeepSeek Flash（规则见 bot-model-policy.ts）；这里负责读设置与渠道，
 * 再交给纯函数挑选。
 */

import { listChannels } from '../channel-manager'
import { pickBotModel } from './bot-model-policy'
import { getSettings } from '../settings-service'
import type { AgentThinkingLevel, Channel } from '@proma/shared'

export interface BotModelTarget {
  channel: Channel
  modelId: string
}

export interface BotModelInfo {
  channelId: string
  channelName: string
  provider: string
  modelId: string
  modelName: string
  thinkingLevel: AgentThinkingLevel
}

export function resolveBotModelTarget(): BotModelTarget {
  const settings = getSettings()
  return pickBotModel(listChannels(), {
    botChannelId: settings.botChannelId,
    botModelId: settings.botModelId,
    agentChannelId: settings.agentChannelId,
  })
}

/**
 * Bot 的思考强度：默认极高。
 *
 * Bot 派出去的执行者经常要读代码、对多家资料做判断，思考档位压低省不了多少，
 * 却更容易给出半成品结论。模型不支持这一档时由 Pi 自己钳到最近的可支持档位。
 */
export function resolveBotThinkingLevel(): AgentThinkingLevel {
  return getSettings().botThinkingLevel ?? 'max'
}

/** 界面用的一句话说明：这条 Bot 到底跑在哪个渠道、哪个模型、多高的思考档。 */
export function describeBotModel(): BotModelInfo {
  const target = resolveBotModelTarget()
  const model = target.channel.models.find((item) => item.id === target.modelId)
  return {
    channelId: target.channel.id,
    channelName: target.channel.name,
    provider: target.channel.provider,
    modelId: target.modelId,
    modelName: model?.name ?? target.modelId,
    thinkingLevel: resolveBotThinkingLevel(),
  }
}
