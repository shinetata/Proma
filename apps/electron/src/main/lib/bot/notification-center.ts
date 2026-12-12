/**
 * Bot 通知中心
 *
 * 把任务运行时给出的「有新消息」事件变成三件事：记账（未读）、响一声、
 * 必要时弹系统横幅。横幅点了要能把 Bot 窗口拉到前台并滚到那条消息。
 */

import { BrowserWindow, Notification } from 'electron'
import { join } from 'node:path'
import { getSettings } from '../settings-service'
import { getBotAccountRoot, getBotOwnerId } from '../bot-owner'
import { createPromaBotStore } from '../bot-store'
import {
  getPromaBotWindowView,
  openPromaBotWindow,
  sendToPromaBotWindow,
} from '../proma-bot-window'
import { createTaskStore } from './task-store'
import { createNoticeState } from './notification-state'
import { BOT_IPC } from '../../../types/proma-bot'

function broadcastToMainWindows(channel: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(channel)
  }
}

export function createBotNotificationCenter(options: { playSound: () => void }) {
  const store = createPromaBotStore(() => '')
  const tasks = createTaskStore(store)

  return createNoticeState({
    session() {
      const settings = getSettings()
      return {
        ownerId: getBotOwnerId(),
        // 两个开关是并列的：notifications 管发不发提醒，音色选「none」管不发声。
        enabled: settings.botPreviewEnabled === true,
        notifications: settings.notificationsEnabled === true,
      }
    },
    directory: (owner) => join(getBotAccountRoot(owner), 'bots'),
    botName: (owner, id) => store.get(owner, id).name,
    pendingReportEvents(owner, id) {
      const pinned = new Set<string>()
      for (const task of tasks.list(owner, id)) {
        for (const report of task.outbox ?? []) pinned.add(`report:${task.id}:${report.id}`)
      }
      return pinned
    },
    windowView: getPromaBotWindowView,
    playSound: options.playSound,
    banner(title, body, click) {
      if (!Notification.isSupported()) return
      const notification = new Notification({ title, body, silent: true })
      let dismissed = false
      const dismiss = (): void => {
        if (dismissed) return
        dismissed = true
        notification.close()
      }
      notification.once('click', () => {
        if (dismissed) return
        dismissed = true
        click()
      })
      notification.once('close', () => {
        dismissed = true
      })
      notification.once('failed', (_event, reason) => {
        dismissed = true
        console.warn('[Proma Bot] 系统未能投递横幅，可在「Proma Bot 设置」中测试系统通知：', reason)
      })
      try {
        notification.show()
      } catch (error) {
        dismissed = true
        throw error
      }
    },
    open: () => openPromaBotWindow(),
    changed() {
      broadcastToMainWindows(BOT_IPC.noticeChanged)
      sendToPromaBotWindow(BOT_IPC.noticeChanged)
    },
    targetReady: () => sendToPromaBotWindow(BOT_IPC.noticeTarget),
  })
}
