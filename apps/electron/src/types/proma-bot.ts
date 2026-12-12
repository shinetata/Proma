/**
 * Proma Bot 的 IPC 契约
 *
 * 通道常量与 renderer / preload / main 三层共用；类型只描述跨进程传的东西，
 * 领域模型本身在 @proma/bot-core。
 */
import type { BotRecord, ChatItem, TaskActivity } from '@proma/bot-core'

export const BOT_IPC = {
  openWindow: 'proma-bot:open-window',
  unread: 'proma-bot:unread',
  testBanner: 'proma-bot:test-banner',
  openBannerSettings: 'proma-bot:open-banner-settings',
  unreadTarget: 'proma-bot:unread-target',
  setNoticeView: 'proma-bot:set-notice-view',
  markNoticeRead: 'proma-bot:mark-notice-read',
  takeNoticeTarget: 'proma-bot:take-notice-target',
  noticeChanged: 'proma-bot:notice-changed',
  noticeTarget: 'proma-bot:notice-target',
  list: 'proma-bot:list',
  ensure: 'proma-bot:ensure-default',
  create: 'proma-bot:create',
  updateProfile: 'proma-bot:update-profile',
  updateIdentity: 'proma-bot:update-identity',
  send: 'proma-bot:send',
  introduce: 'proma-bot:introduce',
  /** 主进程主动推送快照：任务在后台跑完或需要用户决定时，界面不必等下一次 invoke。 */
  changed: 'proma-bot:changed',
  /** 界面用的活动播报：还没结束的任务各一句状态，不暴露内部角色。 */
  activity: 'proma-bot:activity',
  /** 主进程主动推送：某个 Bot 状态栏那句话变了。轮询仍保留作兜底。 */
  activityChanged: 'proma-bot:activity-changed',
  /** 主进程主动推送：谁在跑（任务或普通聊天回合）变了。主窗口与 Bot 窗口都收，轮询仍是兜底。 */
  runningChanged: 'proma-bot:running-changed',
  resolveIntervention: 'proma-bot:resolve-intervention',
  /** 所有 Bot 的运行概况：列表排序、头像动画与主界面入口都用它。 */
  overview: 'proma-bot:overview',
  /** 「谁在跑」的集合与列表顺序：入口首帧用，之后靠 runningChanged 推送。 */
  running: 'proma-bot:running',
  /** 保存列表拖拽后的顺序。 */
  setOrder: 'proma-bot:set-order',
  /** Bot 实际使用的渠道、模型与思考档位，界面用来显示「跑在哪」。 */
  model: 'proma-bot:model',
} as const

/** Bot 的模型配置：渠道 + 模型 + 思考强度。 */
export interface BotModelInfo {
  channelId: string
  channelName: string
  provider: string
  modelId: string
  modelName: string
  thinkingLevel: string
}

/** 一个 Bot 的完整快照：档案 + 投影后的对话条目。 */
export interface BotSnapshot {
  bot: BotRecord
  items: ChatItem[]
}

/** 列表页用的外观信息；不含对话。 */
export interface BotOverviewEntry {
  id: string
  name: string
  color: string
  shape: string
}

export interface BotOverviewRunning {
  botId: string
  line: string
  percent: number
  updatedAt: string
}

export interface BotOverview {
  bots: BotOverviewEntry[]
  running: BotOverviewRunning[]
  order: string[]
}

export interface BotApprovalEntry {
  taskId: string
  requestId: string
  title: string
  reason: string
}

export interface BotActivitySnapshot {
  at: string
  tasks: TaskActivity[]
  approvals: BotApprovalEntry[]
}

export interface BotRunningSnapshot {
  ownerId: string
  running: string[]
}

/** 主进程推送的「有新消息」事件。 */
export interface BotNotice {
  ownerId: string
  botId: string
  eventId: string
  kind: 'progress' | 'reply' | 'completed' | 'failed' | 'question' | 'approval'
  itemId?: string
  messageCount?: number
  requestId?: string
}

/** 每个 Bot 的未读计数。 */
export type BotUnreadMap = Record<string, { sequence: number; count: number }>

/** 未知读位置：点通知跳转时用来滚动到具体条目。 */
export interface BotNoticeTarget {
  botId: string
  sequence: number
  itemId?: string
  requestId?: string
}

export interface BotIdentityInput {
  name: string
  color: string
  shape: string
}

export interface BotProfileInput {
  description: string
  instructions: string
}

export interface BotCreateInput {
  name: string
  color: string
  shape: string
}

export type BotBannerTestResult =
  | { status: 'delivered' }
  | { status: 'unavailable' }
  | { status: 'unconfirmed' }
  | { status: 'failed'; reason?: string }
