/**
 * Bot 的模型白名单
 *
 * Bot 只用 DeepSeek Flash：它无人值守地连跑很多轮（Main、负责人、执行者、监督者），
 * 用便宜、快的同一个模型，成本和行为都可预期。这里是纯函数，不碰 Electron，便于测试。
 */

import type { Channel } from '@proma/shared'

/** 模型 id 同时含 deepseek 与 flash 才算；带 vision 的实验变体排除。 */
export function isBotAllowedModel(modelId: string): boolean {
  const id = modelId.toLowerCase()
  return id.includes('deepseek') && id.includes('flash') && !id.includes('vision')
}

export interface BotModelChoice {
  channel: Channel
  modelId: string
}

export interface BotModelPreference {
  /** 设置里显式指定的渠道 */
  botChannelId?: string
  botModelId?: string
  /** Agent 当前渠道：没指定 Bot 渠道时优先在它里面找 */
  agentChannelId?: string
}

function allowedModels(channel: Channel): string[] {
  if (!channel.enabled) return []
  return channel.models
    .filter((model) => model.enabled && !!model.id && isBotAllowedModel(model.id))
    .map((model) => model.id)
}

/**
 * 按「Bot 指定渠道 → Agent 当前渠道 → 其余已启用渠道」的顺序，
 * 找第一个可用的 DeepSeek Flash。找不到就明确报错，绝不退到别的模型。
 */
export function pickBotModel(channels: Channel[], preference: BotModelPreference): BotModelChoice {
  const ordered = [
    preference.botChannelId,
    preference.agentChannelId,
    ...channels.map((channel) => channel.id),
  ]
  const seen = new Set<string>()
  for (const channelId of ordered) {
    if (!channelId || seen.has(channelId)) continue
    seen.add(channelId)
    const channel = channels.find((item) => item.id === channelId)
    if (!channel) continue
    const models = allowedModels(channel)
    if (models.length === 0) continue
    const preferred = preference.botModelId && models.includes(preference.botModelId)
      ? preference.botModelId
      : models[0]
    if (preferred) return { channel, modelId: preferred }
  }
  throw new Error('Proma Bot 只使用 DeepSeek Flash 模型：请在模型配置里启用一个渠道，并勾选 deepseek flash 模型。')
}
