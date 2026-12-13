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
  /** 删除 Bot 及其全部数据；对话或任务进行中会被拒绝。 */
  remove: 'proma-bot:remove',
  /** 分页读对话：首屏只给最近一页，向上翻页按需补更早的消息。 */
  history: 'proma-bot:history',
  /** 资料库图片的缩略图：对话里只展示缩略图，不把整张原图交给界面。 */
  libraryThumbnail: 'proma-bot:library-thumbnail',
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

/** 对话里的一张交付卡片，与工具结果 details.libraryItems 同形。 */
export interface BotLibraryCard {
  id: string
  name: string
  title: string
  size: number
  mimeType: string
  uri: string
  date: string
}

/** 一组交付卡片：归在发起工具调用的那条助手消息之后，id 为 `msg_<n>:files`。 */
export interface BotChatFilesItem {
  kind: 'files'
  id: string
  items: BotLibraryCard[]
}

/** 对话列表里的一行：文字消息、问题卡或交付卡片。 */
export type BotChatRow = ChatItem | BotChatFilesItem

/**
 * 对话窗口在全部行里的位置。
 * generation 相同表示这之前的行没有变，界面可以把新旧两页按位置拼起来；不同就整体换成新页。
 */
export interface BotHistoryWindow {
  start: number
  end: number
  total: number
  generation: string
}

/** 一页对话：window 描述位置，items 是 [start, end) 里的行。 */
export interface BotHistoryPage extends BotHistoryWindow {
  items: BotChatRow[]
}

/** 分页请求：latest 取最近一页；older 取某一行之前的一段（id 是界面已有的第一行）。 */
export type BotHistoryRequest =
  | { kind: 'latest' }
  | { kind: 'older'; id: string }

/** 一个 Bot 的快照：档案 + 最近一页对话。 */
export interface BotSnapshot {
  bot: BotRecord
  items: BotChatRow[]
  /** 这一页在全部对话里的位置；旧版主进程不带时，界面按整段历史处理。 */
  page?: BotHistoryWindow
}

/** 缩略图：只含压缩后的小图，不含原图路径。 */
export interface BotLibraryThumbnail {
  mimeType: string
  base64: string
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
