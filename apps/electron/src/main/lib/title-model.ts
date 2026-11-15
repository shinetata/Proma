/**
 * 会话标题模型的运行时解析
 *
 * 纯选择逻辑在 title-model-selection.ts，这里只负责读取本机渠道与设置，
 * 并给出「缺配置就回退旧链路」的语义。
 */

import type { Channel } from '@proma/shared'
import { listChannels } from './channel-manager'
import { getSettings } from './settings-service'
import { resolveTitleModelTargetFrom, type TitleModelTarget } from './title-model-selection'

export { scoreDeepSeekModel, pickAutoTitleModel, resolveTitleModelTargetFrom } from './title-model-selection'
export { TITLE_FIXED_MODEL_TIMEOUT_MS, TITLE_THINKING_LEVEL } from './title-model-selection'
export type { TitleModelTarget } from './title-model-selection'

/**
 * 解析标题生成使用的模型。
 *
 * @returns 指定或自动挑选到的模型；`undefined` 表示走会话自身的渠道与模型。
 */
export function resolveTitleModelTarget(channels: Channel[] = listChannels()): TitleModelTarget | undefined {
  let configured
  try {
    configured = getSettings().agentTitleGeneration
  } catch (error) {
    console.warn('[标题模型] 读取设置失败，回退会话模型:', error)
    return undefined
  }

  const target = resolveTitleModelTargetFrom(configured, channels)
  if (!target && configured?.mode === 'fixed') {
    console.warn('[标题模型] 指定的标题模型不可用，已回退自动挑选或会话模型:', {
      channelId: configured.channelId,
      modelId: configured.modelId,
    })
  }
  return target
}
