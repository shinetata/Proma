/**
 * Proma Bot 窗口
 *
 * 布局与商业版一致：左侧对话列表（可折叠成 72px 图标栏）、中间是对话，
 * 点顶部的胶囊标题可以拉开右侧的 Bot 档案。
 *
 * 消息流顶部留出一段渐隐区，标题浮在它上面；列表支持拖拽排序，
 * 在跑的任务会在顶部显示一句状态，需要追加介入时出现确认条。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ChatAskItem,
  type TaskActivity,
} from '@proma/bot-core'
import { PanelLeft, Pencil, Plus, Search, X } from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type {
  BotActivitySnapshot,
  BotChatFilesItem,
  BotChatRow,
  BotModelInfo,
  BotNoticeTarget,
  BotSnapshot,
  BotUnreadMap,
} from '../../../types/proma-bot'
import { formatBytes, hasOlder, mergeSnapshot, previewOf, prependOlder } from '../../lib/bot-history'
import { nextActiveAfterRemoval, withoutBot } from '../../lib/bot-list'
import { BotListMenu } from './BotListMenu'
import { BotAvatar } from './bot-avatar'
import { BotProfileDialog } from './BotProfileDialog'
import { BotComposer } from './BotComposer'

/** 本地账号；与主进程 bot-owner.ts 的 LOCAL_BOT_OWNER 一致。 */
const OWNER = 'local'

/** 侧栏折叠状态存在本地，重开窗口保持上次的样子。 */
const COLLAPSED_KEY = 'proma-bot:sidebar-collapsed'

export function BotWindowApp(): React.ReactElement {
  const [bots, setBots] = useState<BotSnapshot[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [activity, setActivity] = useState<BotActivitySnapshot | null>(null)
  const [unread, setUnread] = useState<BotUnreadMap>({})
  const [runningIds, setRunningIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [model, setModel] = useState<BotModelInfo | null>(null)
  const [editing, setEditing] = useState(false)
  const [order, setOrder] = useState<string[]>([])
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === '1')
  const [search, setSearch] = useState<string | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const transcriptRef = useRef<HTMLDivElement>(null)
  /** 贴底判断：只有本来就在底部时才自动跟到新消息，向上翻看历史时不打扰。 */
  const stickToBottomRef = useRef(true)
  /** 翻页后要还原的滚动位置，等新行渲染完再设回去。 */
  const scrollAnchorRef = useRef<{ height: number, top: number } | null>(null)
  const searchButtonRef = useRef<HTMLButtonElement>(null)

  const active = useMemo(() => bots.find((item) => item.bot.id === activeId) ?? null, [bots, activeId])

  const THINKING_LABEL: Record<string, string> = {
    off: '不思考',
    minimal: '极低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '很高',
    max: '极高',
  }

  // 新快照只含最近一页：同代且位置接得上时保留已加载的更早消息，否则以新页为准。
  const applySnapshot = useCallback((snapshot: BotSnapshot) => {
    setBots((previous) => {
      const index = previous.findIndex((item) => item.bot.id === snapshot.bot.id)
      if (index === -1) return [...previous, snapshot]
      const next = [...previous]
      next[index] = mergeSnapshot(next[index], snapshot)
      return next
    })
  }, [])

  const refreshUnread = useCallback(() => {
    window.electronAPI.bot.unread(OWNER).then(setUnread).catch(() => setUnread({}))
  }, [])

  // 首次进入：确保有一个默认 Bot，再拉全量快照。
  useEffect(() => {
    let cancelled = false
    window.electronAPI.bot.ensureDefault(OWNER)
      .then((snapshots) => {
        if (cancelled) return
        setBots(snapshots)
        setActiveId((current) => current ?? snapshots[0]?.bot.id ?? null)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause))
      })
    refreshUnread()
    window.electronAPI.bot.model().then(setModel).catch(() => setModel(null))
    window.electronAPI.getSettings()
      .then((settings) => setOrder(settings.botOrder ?? []))
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [refreshUnread])

  // 主进程推来的变化：快照、活动、谁在跑。
  useEffect(() => {
    const offChanged = window.electronAPI.bot.onChanged((snapshot) => {
      applySnapshot(snapshot)
      refreshUnread()
    })
    const offActivity = window.electronAPI.bot.onActivityChanged((change) => {
      setActivity((current) => (activeId && change.botId === activeId ? change.activity : current))
    })
    const offRunning = window.electronAPI.bot.onRunningChanged((change) => {
      setRunningIds(change.running)
    })
    return () => {
      offChanged()
      offActivity()
      offRunning()
    }
  }, [applySnapshot, activeId, refreshUnread])

  // 切换 Bot：更新通知视图，拉一次活动状态。
  useEffect(() => {
    if (!activeId) return
    void window.electronAPI.bot.setNoticeView(OWNER, activeId)
    window.electronAPI.bot.activity(OWNER, activeId).then(setActivity).catch(() => setActivity(null))
  }, [activeId])

  // 看到底了就算已读：把最后一条通知的序号交回去；同时记录是否贴底，供新消息跟随。
  useEffect(() => {
    const element = transcriptRef.current
    if (!element || !activeId) return
    const handler = (): void => {
      const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48
      stickToBottomRef.current = nearBottom
      if (!nearBottom) return
      const latest = unread[activeId]?.sequence
      if (latest) {
        void window.electronAPI.bot.markNoticeRead(OWNER, activeId, latest).then(refreshUnread)
      }
    }
    element.addEventListener('scroll', handler, { passive: true })
    handler()
    return () => element.removeEventListener('scroll', handler)
  }, [activeId, unread, refreshUnread])

  // 向上翻页：取第一行之前的一段，接到现有消息前面；位置对不上（期间会话被改写）就重取最近一页。
  const loadOlder = useCallback(async () => {
    if (!activeId || loadingOlder) return
    const current = bots.find((item) => item.bot.id === activeId)
    const first = current?.items.find((row) => !row.id.startsWith('local_'))
    if (!current || !first || !hasOlder(current)) return
    const element = transcriptRef.current
    setLoadingOlder(true)
    try {
      const older = await window.electronAPI.bot.history(OWNER, activeId, { kind: 'older', id: first.id })
      if (element) scrollAnchorRef.current = { height: element.scrollHeight, top: element.scrollTop }
      setBots((previous) => previous.map((item) => {
        if (item.bot.id !== activeId) return item
        const merged = prependOlder(item, older)
        if (!merged) scrollAnchorRef.current = null
        return merged ?? item
      }))
    } catch (cause) {
      scrollAnchorRef.current = null
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoadingOlder(false)
    }
  }, [activeId, bots, loadingOlder])

  // 点系统通知跳进来：滚到对应那条。
  useEffect(() => {
    return window.electronAPI.bot.onNoticeTarget(() => {
      void window.electronAPI.bot.takeNoticeTarget(OWNER).then((target: BotNoticeTarget | null) => {
        if (!target) return
        setActiveId(target.botId)
        requestAnimationFrame(() => {
          const node = transcriptRef.current?.querySelector(`[data-item-id="${target.itemId ?? ''}"]`)
          node?.scrollIntoView({ block: 'center', behavior: 'smooth' })
        })
      })
    })
  }, [])

  // 翻页后还原滚动位置：先记下旧高度，新行渲染完再补上差值，视线停在原处。
  const itemCount = active?.items.length ?? 0
  useEffect(() => {
    const element = transcriptRef.current
    if (!element) return
    const anchor = scrollAnchorRef.current
    if (anchor) {
      scrollAnchorRef.current = null
      element.scrollTop = element.scrollHeight - anchor.height + anchor.top
      return
    }
    if (stickToBottomRef.current) element.scrollTop = element.scrollHeight
  }, [itemCount, activeId])

  const send = useCallback(async (text: string) => {
    if (!activeId) return
    const message = text.trim()
    if (!message) return
    setSending(true)
    setError(null)
    // 先乐观地把用户这句话画出来，等快照回来再以主进程为准。
    setBots((previous) => previous.map((item) => (
      item.bot.id === activeId
        ? { ...item, items: [...item.items, { kind: 'message', id: `local_${Date.now()}`, role: 'user', text: message }] }
        : item
    )))
    setDraft('')
    try {
      applySnapshot(await window.electronAPI.bot.send(OWNER, activeId, message))
      refreshUnread()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSending(false)
    }
  }, [activeId, applySnapshot, refreshUnread])

  const createBot = useCallback(async () => {
    try {
      const snapshot = await window.electronAPI.bot.create(OWNER, {
        name: '我的 Bot',
        color: 'violet',
        shape: 'flower',
      })
      applySnapshot(snapshot)
      setActiveId(snapshot.bot.id)
      // 新 Bot 自我介绍：由模型先用问号卡跟用户打招呼。
      applySnapshot(await window.electronAPI.bot.introduce(OWNER, snapshot.bot.id))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [applySnapshot])

  const resolveApproval = useCallback(async (requestId: string, taskId: string, allow: boolean) => {
    if (!activeId) return
    try {
      await window.electronAPI.bot.resolveIntervention(OWNER, activeId, taskId, requestId, allow)
      setActivity(await window.electronAPI.bot.activity(OWNER, activeId))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [activeId])

  const toggleCollapsed = (): void => {
    setCollapsed((current) => {
      const next = !current
      localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0')
      return next
    })
  }

  // 列表顺序：优先按持久化的顺序，新 Bot 排在最后。
  const ordered = useMemo(() => {
    const rank = new Map(order.map((id, index) => [id, index]))
    return [...bots].sort(
      (a, b) => (rank.get(a.bot.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.bot.id) ?? Number.MAX_SAFE_INTEGER),
    )
  }, [bots, order])

  // 删除成功：从列表与排序里去掉，选中项挪到相邻的 Bot，没有了就回到空状态。
  const handleRemoved = useCallback((botId: string) => {
    const shown = ordered.map((item) => item.bot.id)
    const next = withoutBot(bots, order, botId)
    setBots(next.bots)
    setOrder(next.order)
    setActiveId((current) => nextActiveAfterRemoval(shown, current, botId))
    setDetailsOpen(false)
    setEditing(false)
    setActivity(null)
    refreshUnread()
  }, [bots, order, ordered, refreshUnread])

  const keyword = (search ?? '').trim().toLowerCase()
  const visible = ordered.filter((snapshot) => !keyword || snapshot.bot.name.toLowerCase().includes(keyword))

  // 拖拽时把被拖的那条挪到目标位置，松手再落盘。
  const moveTo = (fromId: string, toId: string): void => {
    if (fromId === toId) return
    const ids = ordered.map((item) => item.bot.id)
    if (!ids.includes(fromId)) return
    const rest = ids.filter((id) => id !== fromId)
    const at = rest.indexOf(toId)
    rest.splice(at < 0 ? rest.length : at, 0, fromId)
    setOrder(rest)
  }

  const commitOrder = (): void => {
    setDraggingId(null)
    void window.electronAPI.bot.setOrder(OWNER, order).catch(() => undefined)
  }

  const isMac = /Mac/i.test(navigator.platform)

  const header = (
    <div className="pointer-events-none sticky top-0 z-10 h-0 shrink-0">
      <div aria-hidden="true" className="bot-chat-top-fade absolute inset-x-0 top-0" />
      <div
        aria-hidden="true"
        className="titlebar-drag-region pointer-events-auto absolute inset-x-0 top-0 h-3"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      />
      <header className="relative grid grid-cols-[1fr_minmax(0,auto)_1fr] items-start gap-1 px-3 pt-2 [&_button]:pointer-events-auto">
        <div className="flex" />
        <div className="relative">
          <button
            type="button"
            aria-label={`${active?.bot.name ?? 'Proma Bot'} 对话详情`}
            aria-expanded={detailsOpen}
            disabled={!active}
            onClick={() => setDetailsOpen((current) => !current)}
            className="bot-title-chip titlebar-no-drag h-11 min-w-0 gap-2 rounded-full py-1 pl-1 pr-3.5 [&_svg]:size-9"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <BotAvatar
              size={36}
              color={active?.bot.color ?? 'teal'}
              shape={active?.bot.shape ?? 'cloud'}
              running={!!activeId && runningIds.includes(activeId)}
            />
            <span className="max-w-[36vw] truncate">{active?.bot.name ?? 'Proma Bot'}</span>
          </button>
        </div>
      </header>
    </div>
  )

  const sidebar = (
    <aside
      aria-label="对话列表"
      className={`flex h-full shrink-0 flex-col border-r border-border/60 bg-muted/50 ${collapsed ? 'w-[72px]' : 'w-[316px]'}`}
    >
      <div
        className={`titlebar-drag-region flex shrink-0 items-center gap-2 px-4 ${
          collapsed ? 'flex-col py-3' : 'h-14 justify-end'
        } ${collapsed && isMac ? 'pt-12' : ''} ${!collapsed && isMac ? 'pl-20' : ''}`}
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <button
          type="button"
          title={collapsed ? '展开对话列表' : '收起对话列表'}
          aria-label={collapsed ? '展开对话列表' : '收起对话列表'}
          aria-expanded={!collapsed}
          onClick={toggleCollapsed}
          className="titlebar-no-drag grid size-8 place-items-center rounded-full text-muted-foreground hover:bg-accent"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <PanelLeft className="size-[18px]" aria-hidden="true" />
        </button>
        <button
          ref={searchButtonRef}
          type="button"
          title="搜索对话"
          aria-label="搜索对话"
          aria-expanded={!collapsed && search !== null}
          onClick={() => {
            if (collapsed) setCollapsed(false)
            setSearch(search === null ? '' : null)
          }}
          className="titlebar-no-drag grid size-9 place-items-center rounded-full border border-border/60 bg-background p-0 text-foreground shadow-xs hover:bg-accent [&_svg]:size-[18px]"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <Search aria-hidden="true" />
        </button>
        <button
          type="button"
          title="新建 Bot"
          aria-label="新建 Bot"
          onClick={() => void createBot()}
          className="titlebar-no-drag grid size-9 place-items-center rounded-full border border-border/60 bg-background p-0 text-foreground shadow-xs hover:bg-accent [&_svg]:size-[18px]"
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <Plus aria-hidden="true" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-3 pb-2 pt-1">
        {!collapsed && search !== null && (
          <input
            autoFocus
            type="search"
            aria-label="搜索对话名称"
            placeholder="搜索 Bot 名称"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              event.preventDefault()
              event.stopPropagation()
              setSearch(null)
              searchButtonRef.current?.focus()
            }}
            className="mb-2 w-full rounded-xl border bg-background px-3 py-2 text-sm outline-none"
          />
        )}

        {visible.map((snapshot) => {
          const badge = unread[snapshot.bot.id]?.count ?? 0
          const isActive = snapshot.bot.id === activeId
          const isRunning = runningIds.includes(snapshot.bot.id)
          return (
            <BotListMenu
              key={snapshot.bot.id}
              bot={snapshot.bot}
              runningIds={runningIds}
              onUpdated={applySnapshot}
              onRemoved={handleRemoved}
            >
            <button
              type="button"
              title={snapshot.bot.name}
              draggable
              onDragStart={(event) => {
                setDraggingId(snapshot.bot.id)
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', snapshot.bot.id)
              }}
              onDragOver={(event) => {
                if (!draggingId || draggingId === snapshot.bot.id) return
                event.preventDefault()
                moveTo(draggingId, snapshot.bot.id)
              }}
              onDrop={(event) => {
                event.preventDefault()
                commitOrder()
              }}
              onDragEnd={commitOrder}
              aria-grabbed={draggingId === snapshot.bot.id}
              aria-current={isActive ? 'page' : undefined}
              aria-label={badge > 0 ? `${snapshot.bot.name} 对话，${badge} 条未读消息` : `${snapshot.bot.name} 对话`}
              onClick={() => {
                setActiveId(snapshot.bot.id)
                setDetailsOpen(false)
              }}
              className={`flex w-full cursor-grab items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-foreground/5 active:cursor-grabbing ${
                isActive ? 'bg-foreground/[0.065] dark:bg-foreground/10' : ''
              } ${draggingId === snapshot.bot.id ? 'opacity-60' : ''} ${collapsed ? 'justify-center px-0' : ''}`}
            >
              <span className="relative shrink-0">
                <BotAvatar
                  size={collapsed ? 36 : 44}
                  color={snapshot.bot.color}
                  shape={snapshot.bot.shape}
                  running={isRunning}
                />
                {collapsed && badge > 0 && <UnreadBadge count={badge} floating />}
              </span>
              {!collapsed && (
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <strong className="truncate text-[15px] font-semibold leading-5">{snapshot.bot.name}</strong>
                    {badge > 0 && <UnreadBadge count={badge} />}
                  </span>
                  <span className="block truncate text-[13px] leading-5 text-muted-foreground">
                    {isRunning ? '正在处理…' : previewOf(snapshot)}
                  </span>
                </span>
              )}
            </button>
            </BotListMenu>
          )
        })}

        {!collapsed && keyword !== '' && visible.length === 0 && (
          <p className="px-3 py-2 text-sm text-muted-foreground">没有匹配的对话</p>
        )}
        {!collapsed && keyword === '' && bots.length === 0 && (
          <p className="px-3 py-2 text-sm text-muted-foreground">点右上角加号创建 Bot</p>
        )}
      </div>

      <div className={`shrink-0 pb-6 pt-1 ${collapsed ? 'px-2' : 'pl-6 pr-3'}`}>
        <div className={`flex min-w-0 items-center gap-2.5 ${collapsed ? 'justify-center' : ''}`}>
          <span
            className="grid size-8 shrink-0 place-items-center rounded-full bg-foreground/10 text-[13px] font-medium text-foreground/70"
            aria-hidden="true"
          >
            本
          </span>
          {!collapsed && (
            <span className="min-w-0 flex-1 truncate text-[15px] font-medium leading-5 text-foreground/80">本地账号</span>
          )}
        </div>
      </div>
    </aside>
  )

  return (
    <section
      aria-label="Proma Bot 工作区"
      className="relative flex h-screen min-h-0 w-screen min-w-0 overflow-hidden bg-background text-foreground [&_button]:[app-region:no-drag]"
    >
      {sidebar}

      <main
        aria-label="Proma Bot 对话区"
        className="relative isolate flex min-w-0 flex-1 flex-col [--bot-top-clearance:5rem] md:[--bot-top-clearance:5.25rem]"
      >
        {header}

        {active && activity && activity.tasks.length > 0 && (
          <div className="px-4 md:px-8">
            <div className="mx-auto w-full max-w-[1000px]">
              <ActivityBar task={activity.tasks[0] as TaskActivity} />
            </div>
          </div>
        )}

        {active && activity?.approvals.map((approval) => (
          <div
            key={approval.requestId}
            className="mx-4 flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs md:mx-8"
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium">「{approval.title}」请求追加 5 次介入</p>
              <p className="mt-0.5 text-muted-foreground">{approval.reason}</p>
            </div>
            <button
              type="button"
              className="rounded-md bg-primary px-2 py-1 text-primary-foreground"
              onClick={() => void resolveApproval(approval.requestId, approval.taskId, true)}
            >
              允许
            </button>
            <button
              type="button"
              className="rounded-md border border-border px-2 py-1"
              onClick={() => void resolveApproval(approval.requestId, approval.taskId, false)}
            >
              停止任务
            </button>
          </div>
        ))}

        {active ? (
          <div
            ref={transcriptRef}
            className="min-h-0 flex-1 overflow-y-auto scroll-pt-[var(--bot-top-clearance)] px-4 pb-6 pt-[var(--bot-top-clearance)] md:px-8 md:pb-8"
          >
            <div className="mx-auto w-full max-w-[1000px] space-y-3 text-[length:var(--md-preview-font-size,15px)]">
              {hasOlder(active) && (
                <button
                  type="button"
                  disabled={loadingOlder}
                  onClick={() => void loadOlder()}
                  className="mx-auto block rounded-full border border-border/60 px-3 py-1 text-xs text-muted-foreground hover:bg-accent disabled:opacity-60"
                >
                  {loadingOlder ? '正在加载更早的消息…' : '加载更早的消息'}
                </button>
              )}
              {active.items.map((item) => (
                <ChatItemView
                  key={item.id}
                  item={item}
                  disabled={sending}
                  onAnswer={(answer) => void send(answer)}
                />
              ))}
              {active.items.length === 0 && (
                <p className="pt-8 text-center text-sm text-muted-foreground">
                  跟 {active.bot.name} 说点什么，它会先问你希望它做什么。
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-5 text-center">
            <BotAvatar size={64} color="teal" shape="cloud" still />
            <h1 className="text-lg font-medium tracking-tight">Proma Bot</h1>
            <p className="text-sm text-muted-foreground">
              {bots.length === 0 ? '点击左侧加号创建 Bot' : '请选择 Bot 以开始对话'}
            </p>
          </div>
        )}

        {error && (
          <div className="mx-4 mb-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive md:mx-8">
            {error}
          </div>
        )}

        {model && active && (
          <p className="mx-4 mb-1 truncate text-[11px] text-muted-foreground/60 md:mx-8">
            {model.channelName} · {model.modelName} · 思考{THINKING_LABEL[model.thinkingLevel] ?? model.thinkingLevel}
          </p>
        )}

        <BotComposer
          value={draft}
          disabled={!activeId || sending}
          onChange={setDraft}
          onSubmit={() => void send(draft)}
          hint={active ? `给 ${active.bot.name} 发消息` : '请选择 Bot 以开始对话'}
        />
      </main>

      {detailsOpen && active && (
        <aside
          aria-label="对话详情"
          className="w-[min(26%,340px)] shrink-0 overflow-auto border-l border-border/60"
        >
          <div className="flex items-center justify-between px-4 pt-3">
            <h2 className="text-sm font-medium">Bot 档案</h2>
            <button
              type="button"
              aria-label="关闭对话详情"
              onClick={() => setDetailsOpen(false)}
              className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-accent"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
          <div className="space-y-4 px-4 py-4 text-sm">
            <div className="flex items-center gap-3">
              <BotAvatar color={active.bot.color} shape={active.bot.shape} size={56} still />
              <div className="min-w-0">
                <p className="truncate text-[15px] font-semibold">{active.bot.name}</p>
                <p className="text-xs text-muted-foreground">
                  {active.bot.color} · {active.bot.shape}
                </p>
              </div>
            </div>
            <section className="space-y-1">
              <h3 className="text-xs font-medium text-muted-foreground">描述</h3>
              <p className="whitespace-pre-wrap break-words text-[13px] leading-5">
                {active.bot.description?.trim() || '还没有描述。'}
              </p>
            </section>
            <section className="space-y-1">
              <h3 className="text-xs font-medium text-muted-foreground">指令</h3>
              <p className="whitespace-pre-wrap break-words text-[13px] leading-5">
                {active.bot.instructions?.trim() || '还没有额外指令。'}
              </p>
            </section>
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-border px-3 py-1.5 text-[13px] hover:bg-accent"
            >
              <Pencil className="size-3.5" aria-hidden="true" />
              编辑档案
            </button>
          </div>
        </aside>
      )}

      {editing && active && (
        <BotProfileDialog
          bot={active.bot}
          onClose={() => setEditing(false)}
          onSave={async (profile, identity) => {
            applySnapshot(await window.electronAPI.bot.updateProfile(OWNER, active.bot.id, profile))
            applySnapshot(await window.electronAPI.bot.updateIdentity(OWNER, active.bot.id, identity))
            setEditing(false)
          }}
        />
      )}
    </section>
  )
}

/** 未读数：贴在名字后面，或（折叠态）浮在头像右上角。 */
function UnreadBadge({ count, floating = false }: { count: number; floating?: boolean }): React.ReactElement {
  return (
    <span
      className={`shrink-0 rounded-full bg-primary px-1.5 text-[10px] font-semibold leading-4 text-primary-foreground tabular-nums ${
        floating ? 'absolute -right-1 -top-1 ring-2 ring-background' : ''
      }`}
    >
      {count > 99 ? '99+' : count}
    </span>
  )
}

function ActivityBar({ task }: { task: TaskActivity }): React.ReactElement {
  return (
    <div className="flex items-center gap-3 py-1.5 text-xs text-muted-foreground">
      <span className="inline-flex h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
      <span className="truncate">{task.line}</span>
      <span className="ml-auto shrink-0 tabular-nums">{task.percent}%</span>
    </div>
  )
}

function ChatItemView({ item, disabled, onAnswer }: {
  item: BotChatRow
  disabled: boolean
  onAnswer: (answer: string) => void
}): React.ReactElement | null {
  if (item.kind === 'files') return <FilesCard item={item} />
  if (item.kind === 'ask') return <AskCard item={item} disabled={disabled} onAnswer={onAnswer} />
  if (!item.text.trim()) return null
  const mine = item.role === 'user'
  if (mine) {
    return (
      <div data-item-id={item.id} className="flex justify-end">
        <div className="bot-rounded-message bot-user-bubble w-fit max-w-[min(84%,39rem)] whitespace-pre-wrap break-words bg-primary px-4 py-2 leading-relaxed text-primary-foreground">
          {item.text}
        </div>
      </div>
    )
  }

  // 助手回复按 Markdown 渲染：加粗、列表、代码块都要出形状，不能把星号直接画出来。
  return (
    <div data-item-id={item.id} className="flex justify-start">
      <div className="bot-rounded-message min-w-0 max-w-[min(88%,44rem)] break-words bg-muted px-4 py-2 text-foreground">
        <div className="prose prose-sm dark:prose-invert max-w-none leading-relaxed [--tw-prose-body:hsl(var(--foreground))] [--tw-prose-invert-body:hsl(var(--foreground))]">
          <Markdown remarkPlugins={[remarkGfm]}>{item.text}</Markdown>
        </div>
      </div>
    </div>
  )
}

/** 交付卡片：图片只取缩略图，其他文件给出发送时间与大小。 */
function FilesCard({ item }: { item: BotChatFilesItem }): React.ReactElement {
  return (
    <div data-item-id={item.id} className="bot-rounded-message max-w-xl space-y-2 border border-border/60 bg-muted/25 px-4 py-3">
      {item.items.map((file) => <FileItemView key={`${item.id}:${file.id}`} file={file} />)}
    </div>
  )
}

function FileItemView({ file }: { file: BotChatFilesItem['items'][number] }): React.ReactElement {
  const previewable = /^image\/(png|jpeg|webp)$/.test(file.mimeType)
  const [thumbnail, setThumbnail] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  // uri 形如 proma-bot://library/<owner>/<botId>/<itemId>，缩略图请求按它自带的 Bot 取。
  const botId = file.uri.split('/')[4] ?? ''

  useEffect(() => {
    if (!previewable) return
    let cancelled = false
    window.electronAPI.bot.libraryThumbnail(OWNER, botId, file.id)
      .then((result) => {
        if (cancelled) return
        if (result) setThumbnail(`data:${result.mimeType};base64,${result.base64}`)
        else setFailed(true)
      })
      .catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [botId, file.id, previewable])

  return (
    <div className="flex items-center gap-3">
      {previewable && !failed ? (
        thumbnail
          ? <img src={thumbnail} alt={file.title} className="size-12 shrink-0 rounded-lg object-cover" />
          : <span aria-hidden="true" className="size-12 shrink-0 animate-pulse rounded-lg bg-foreground/10" />
      ) : (
        <span aria-hidden="true" className="grid size-12 shrink-0 place-items-center rounded-lg bg-foreground/10 text-[10px] uppercase text-muted-foreground">
          {file.name.split('.').pop()?.slice(0, 4) ?? '文件'}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium">{file.title}</span>
        <span className="block text-[11px] text-muted-foreground">{file.date} · {formatBytes(file.size)}</span>
      </span>
    </div>
  )
}

function AskCard({ item, disabled, onAnswer }: {
  item: ChatAskItem
  disabled: boolean
  onAnswer: (answer: string) => void
}): React.ReactElement {
  return (
    <div data-item-id={item.id} className="bot-rounded-message max-w-xl space-y-2 border border-border/60 bg-muted/25 px-5 py-4">
      <p className="break-words font-semibold">{item.question}</p>
      <div className="flex flex-wrap gap-2">
        {item.options.map((option) => (
          <button
            key={option}
            type="button"
            disabled={disabled || !!item.answer}
            className={`rounded-full border px-3 py-1 text-xs transition ${
              item.answer === option
                ? 'border-primary bg-primary/15 text-primary'
                : 'border-border hover:bg-accent disabled:opacity-50'
            }`}
            onClick={() => onAnswer(option)}
          >
            {option}
          </button>
        ))}
      </div>
      {item.answer && !item.options.includes(item.answer) && (
        <p className="text-xs text-muted-foreground">你的回答：{item.answer}</p>
      )}
    </div>
  )
}
