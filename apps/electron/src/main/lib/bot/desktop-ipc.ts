/**
 * Bot 的桌面 IPC
 *
 * 只有三类调用方：主窗口（开窗口、看概况、测通知）、Bot 窗口（对话与任务）、
 * 以及 Bot 设置页（测横幅）。入口开关关着时，一律拒绝。
 */

import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { BOT_LIMITS } from '@proma/bot-core'
import { getSettings, updateSettings } from '../settings-service'
import { getMainWindow } from '../main-window-store'
import { assertBotOwner } from '../bot-owner'
import { createPromaBotStore } from '../bot-store'
import { describeBotModel } from './bot-model'
import { isPromaBotWindow, openPromaBotWindow, sendToPromaBotWindow } from '../proma-bot-window'
import { createMainBotService } from './main-bot-service'
import { createBotNotificationCenter } from './notification-center'
import { playBotNoticeSound } from './notification-audio'
import { openBotNotificationSettings, testBotSystemBanner } from './banner-diagnostic'
import { BOT_IPC, type BotHistoryRequest } from '../../../types/proma-bot'

function requireUserId(expected: unknown): string {
  return assertBotOwner(expected)
}

function requireBotId(botId: unknown): string {
  if (typeof botId !== 'string' || !botId) throw new Error('缺少 Bot 标识，请重新打开 Proma Bot。')
  return botId
}

function requireTaskId(taskId: unknown): string {
  if (typeof taskId !== 'string' || !taskId) throw new Error('缺少任务标识。')
  return taskId
}

function requireLibraryItemId(itemId: unknown): string {
  if (typeof itemId !== 'string' || !/^lib_[0-9a-f]{8}$/.test(itemId)) throw new Error('资料库条目无效。')
  return itemId
}

/** 分页参数：只认最新一页与「某行之前」两种；行 id 与对话投影的格式一致。 */
function requireHistoryRequest(value: unknown): BotHistoryRequest {
  const fail = (): never => { throw new Error('会话分页参数无效，请重新打开 Proma Bot。') }
  if (!value || typeof value !== 'object' || !('kind' in value)) return fail()
  const record = value as { kind?: unknown, id?: unknown }
  if (record.kind === 'latest') return { kind: 'latest' }
  if (record.kind !== 'older' || typeof record.id !== 'string') return fail()
  if (!/^msg_\d{1,16}(?::ask|:files)?$/.test(record.id)) return fail()
  return { kind: 'older', id: record.id }
}

function requireMessage(text: unknown): string {
  const message = typeof text === 'string' ? text.trim() : ''
  if (!message || message.length > BOT_LIMITS.answer) {
    throw new Error(`请输入 1–${BOT_LIMITS.answer} 字的对话内容。`)
  }
  return message
}

/** 同一主窗口的判断：id 一致且是主 frame，iframe 里的调用不算。 */
function isFromMainWindow(event: IpcMainInvokeEvent): boolean {
  const main = getMainWindow()
  return !!main && !main.isDestroyed() && main.webContents.id === event.sender.id
    && event.senderFrame === event.sender.mainFrame
}

export function registerBotIpc(): void {
  const store = createPromaBotStore(() => '')
  const notices = createBotNotificationCenter({ playSound: playBotNoticeSound })
  const mainBotService = createMainBotService(store, {
    onNotice: (notice) => notices.receive(notice),
    // 删除成功后清掉通知账本里这个 Bot 的记录，免得入口上还挂着已删除 Bot 的未读。
    onRemoved: (ownerId, botId) => notices.forget(ownerId, botId),
    push: (snapshot) => {
      if (getSettings().botPreviewEnabled) sendToPromaBotWindow(BOT_IPC.changed, snapshot)
    },
    // 活动状态只在 Bot 窗口内展示；窗口不存在时 send 本身是空操作。
    pushActivity: (change) => sendToPromaBotWindow(BOT_IPC.activityChanged, change),
    // 头像动画的口径：主窗口入口实时跟上，Bot 窗口列表也同步。
    pushRunning: (change) => {
      sendToPromaBotWindow(BOT_IPC.runningChanged, change)
      const main = getMainWindow()
      if (main && !main.isDestroyed() && !main.webContents.isDestroyed()) {
        main.webContents.send(BOT_IPC.runningChanged, change)
      }
    },
  })

  ipcMain.handle(BOT_IPC.openWindow, (event) => {
    if (!isFromMainWindow(event) || getSettings().botPreviewEnabled !== true) {
      throw new Error('Proma Bot 入口未启用或窗口不受信任。')
    }
    return openPromaBotWindow(getMainWindow())
  })

  const checkBotCaller = (event: IpcMainInvokeEvent): void => {
    if (
      !isPromaBotWindow(event.sender.id)
      || event.senderFrame !== event.sender.mainFrame
      || getSettings().botPreviewEnabled !== true
    ) {
      throw new Error('仅已启用的 Proma Bot 窗口可访问 Bot。')
    }
  }

  ipcMain.handle(BOT_IPC.list, (event, expected) => {
    checkBotCaller(event)
    return mainBotService.list(requireUserId(expected))
  })
  ipcMain.handle(BOT_IPC.ensure, (event, expected) => {
    checkBotCaller(event)
    return mainBotService.ensureDefault(requireUserId(expected))
  })
  ipcMain.handle(BOT_IPC.create, (event, expected, input) => {
    checkBotCaller(event)
    return mainBotService.create(requireUserId(expected), input)
  })
  ipcMain.handle(BOT_IPC.updateProfile, (event, expected, botId, profile) => {
    checkBotCaller(event)
    return mainBotService.updateProfile(requireUserId(expected), requireBotId(botId), profile)
  })
  ipcMain.handle(BOT_IPC.updateIdentity, (event, expected, botId, identity) => {
    checkBotCaller(event)
    return mainBotService.updateIdentity(requireUserId(expected), requireBotId(botId), identity)
  })
  ipcMain.handle(BOT_IPC.send, (event, expected, botId, text) => {
    checkBotCaller(event)
    return mainBotService.send(requireUserId(expected), requireBotId(botId), requireMessage(text))
  })
  ipcMain.handle(BOT_IPC.introduce, (event, expected, botId) => {
    checkBotCaller(event)
    return mainBotService.introduce(requireUserId(expected), requireBotId(botId))
  })
  ipcMain.handle(BOT_IPC.resolveIntervention, (event, expected, botId, taskId, requestId, allow) => {
    checkBotCaller(event)
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(requestId) || typeof allow !== 'boolean') {
      throw new Error('授权参数无效。')
    }
    return mainBotService.resolveIntervention(
      requireUserId(expected),
      requireBotId(botId),
      requireTaskId(taskId),
      requestId,
      allow,
    )
  })
  ipcMain.handle(BOT_IPC.activity, (event, expected, botId) => {
    checkBotCaller(event)
    return mainBotService.activity(requireUserId(expected), requireBotId(botId))
  })
  ipcMain.handle(BOT_IPC.remove, async (event, expected, botId) => {
    checkBotCaller(event)
    await mainBotService.remove(requireUserId(expected), requireBotId(botId))
  })
  ipcMain.handle(BOT_IPC.history, (event, expected, botId, request) => {
    checkBotCaller(event)
    return mainBotService.history(requireUserId(expected), requireBotId(botId), requireHistoryRequest(request))
  })
  ipcMain.handle(BOT_IPC.libraryThumbnail, (event, expected, botId, itemId) => {
    checkBotCaller(event)
    return mainBotService.libraryThumbnail(requireUserId(expected), requireBotId(botId), requireLibraryItemId(itemId))
  })

  const checkBotOrMainCaller = (event: IpcMainInvokeEvent): void => {
    const fromMain = isFromMainWindow(event)
    if (!fromMain) checkBotCaller(event)
    if (getSettings().botPreviewEnabled !== true) throw new Error('Proma Bot 入口未启用。')
  }

  function noticeOwner(expected: unknown): string {
    const owner = requireUserId(expected)
    if (getSettings().botPreviewEnabled !== true) throw new Error('Proma Bot 入口未启用。')
    return owner
  }

  function checkSettingsCaller(event: IpcMainInvokeEvent): void {
    if (!isFromMainWindow(event)) throw new Error('仅主窗口设置可测试通知。')
  }

  ipcMain.handle(BOT_IPC.testBanner, (event) => {
    checkSettingsCaller(event)
    if (!getSettings().notificationsEnabled) throw new Error('请先在「通用」中开启桌面通知。')
    return testBotSystemBanner()
  })
  ipcMain.handle(BOT_IPC.openBannerSettings, (event) => {
    checkSettingsCaller(event)
    return openBotNotificationSettings()
  })
  ipcMain.handle(BOT_IPC.unread, (event, expected) => {
    checkBotOrMainCaller(event)
    return notices.unread(noticeOwner(expected))
  })
  ipcMain.handle(BOT_IPC.unreadTarget, (event, expected, botId) => {
    checkBotCaller(event)
    const owner = noticeOwner(expected)
    return notices.unreadTargets(owner)[store.get(owner, requireBotId(botId)).id] ?? null
  })
  ipcMain.handle(BOT_IPC.setNoticeView, (event, expected, botId) => {
    checkBotCaller(event)
    const owner = noticeOwner(expected)
    return notices.setView(owner, botId === null ? null : store.get(owner, requireBotId(botId)).id)
  })
  ipcMain.handle(BOT_IPC.markNoticeRead, (event, expected, botId, through) => {
    checkBotCaller(event)
    const owner = noticeOwner(expected)
    if (typeof through !== 'number' || !Number.isSafeInteger(through) || through <= 0) {
      throw new Error('未读序号无效。')
    }
    return notices.read(owner, store.get(owner, requireBotId(botId)).id, through)
  })
  ipcMain.handle(BOT_IPC.takeNoticeTarget, (event, expected) => {
    checkBotCaller(event)
    return notices.takeTarget(noticeOwner(expected))
  })
  ipcMain.handle(BOT_IPC.overview, async (event, expected) => {
    checkBotOrMainCaller(event)
    const overview = await mainBotService.overview(requireUserId(expected))
    return { ...overview, order: getSettings().botOrder ?? [] }
  })
  ipcMain.handle(BOT_IPC.model, (event) => {
    checkBotOrMainCaller(event)
    return describeBotModel()
  })
  ipcMain.handle(BOT_IPC.running, (event, expected) => {
    checkBotOrMainCaller(event)
    return mainBotService.running(requireUserId(expected))
  })
  ipcMain.handle(BOT_IPC.setOrder, (event, expected, ids) => {
    checkBotCaller(event)
    requireUserId(expected)
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id)) {
      throw new Error('排序参数无效。')
    }
    updateSettings({ botOrder: ids.slice(0, 200) })
  })
}
