/**
 * Bot 来消息提示音
 *
 * 音色清单随应用分发在 renderer/public/bot-sounds/catalog.json；
 * 与「通知总开关」「提示音开关」是并列的独立设置。
 */

export interface BotNoticeSound {
  id: string
  label: string
}

export const BOT_NOTICE_SOUNDS: readonly BotNoticeSound[] = [
  { id: 'bamboo-breath', label: '竹息' },
  { id: 'bamboo-tap', label: '竹片轻点' },
  { id: 'wooden-wheel', label: '木轮入槽' },
]

export const DEFAULT_BOT_NOTICE_SOUND = 'bamboo-breath'

export interface BotNoticeSoundSettings {
  notificationsEnabled?: boolean
  notificationSoundEnabled?: boolean
  botNoticeSound?: string
}

export function normalizeBotNoticeSound(value: unknown): string {
  if (value === 'none') return 'none'
  return BOT_NOTICE_SOUNDS.some((sound) => sound.id === value) ? String(value) : DEFAULT_BOT_NOTICE_SOUND
}

/** 三个开关任一关掉就不出声；返回音色 id，由渲染进程实际播放。 */
export function resolveBotNoticeSound(settings: BotNoticeSoundSettings): string | undefined {
  if (settings.notificationsEnabled === false || settings.notificationSoundEnabled === false) return undefined
  const selection = normalizeBotNoticeSound(settings.botNoticeSound)
  return selection === 'none' ? undefined : selection
}
