/**
 * 侧栏的 Proma Bot 入口
 *
 * 只在入口开关打开时出现：显示第一个 Bot 的头像、未读总数和「在跑」动画，
 * 点开就是 Bot 窗口。入口本身不拉对话，只看概况与未读，代价很小。
 */

import { useCallback, useEffect, useState } from 'react'
import type { BotOverview, BotUnreadMap } from '../../../types/proma-bot'
import { SidebarRailEntry } from '../app-shell/sidebar-rail'
import { BotAvatar } from './bot-avatar'

/** 本地账号；与主进程 bot-owner.ts 的 LOCAL_BOT_OWNER 一致。 */
const OWNER = 'local'

export function BotSidebarEntry(): React.ReactElement | null {
  const [enabled, setEnabled] = useState(false)
  const [overview, setOverview] = useState<BotOverview | null>(null)
  const [unreadCount, setUnreadCount] = useState(0)

  const refreshUnread = useCallback(() => {
    window.electronAPI.bot.unread(OWNER)
      .then((map: BotUnreadMap) => {
        setUnreadCount(Object.values(map).reduce((sum, item) => sum + item.count, 0))
      })
      .catch(() => setUnreadCount(0))
  }, [])

  // 入口开关来自设置；菜单里切换会广播过来，不必重启。
  useEffect(() => {
    let cancelled = false
    window.electronAPI.getSettings()
      .then((settings) => {
        if (!cancelled) setEnabled(settings.botPreviewEnabled === true)
      })
      .catch(() => undefined)
    const off = window.electronAPI.bot.onPreviewChanged((value) => setEnabled(value))
    return () => {
      cancelled = true
      off()
    }
  }, [])

  // 概况只在入口开着时拉：关着的时候连文件都不读。
  useEffect(() => {
    if (!enabled) {
      setOverview(null)
      return
    }
    let cancelled = false
    const load = (): void => {
      window.electronAPI.bot.overview(OWNER)
        .then((value) => {
          if (!cancelled) setOverview(value)
        })
        .catch(() => undefined)
    }
    load()
    refreshUnread()
    const offRunning = window.electronAPI.bot.onRunningChanged((change) => {
      setOverview((current) => (current
        ? {
            ...current,
            running: change.running.flatMap((botId) => {
              const existing = current.running.find((item) => item.botId === botId)
              return existing ? [existing] : []
            }),
          }
        : current))
    })
    const offNotice = window.electronAPI.bot.onNoticeChanged(refreshUnread)
    return () => {
      cancelled = true
      offRunning()
      offNotice()
    }
  }, [enabled, refreshUnread])

  if (!enabled) return null

  const lead = overview?.bots[0]
  const running = (overview?.running.length ?? 0) > 0

  return (
    <SidebarRailEntry
      label="Proma Bot"
      tooltipLabel={running ? 'Proma Bot · 正在处理' : 'Proma Bot'}
      icon={lead
        ? <BotAvatar color={lead.color} shape={lead.shape} size={22} running={running} />
        : <BotAvatar color="teal" shape="cloud" size={22} />}
      badge={unreadCount > 0
        ? (
            <span className="absolute right-1 top-1 min-w-3 rounded-full bg-primary px-0.5 text-center text-[8px] font-semibold leading-3 text-primary-foreground tabular-nums">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )
        : undefined}
      onClick={() => {
        void window.electronAPI.bot.openWindow()
        // 点开 Bot 窗口后焦点仍在这个按钮上，会被画成一圈黑描边；主动拿掉。
        requestAnimationFrame(() => {
          const current = document.activeElement
          if (current instanceof HTMLElement) current.blur()
        })
      }}
    />
  )
}
