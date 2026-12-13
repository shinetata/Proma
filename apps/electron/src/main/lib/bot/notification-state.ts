/**
 * Bot 未读与通知记账
 *
 * 每条「有新消息」带一个递增序号；哪个 Bot 读到哪、哪些事件已经推过，
 * 都记在 notices.json 里。文件坏了就改名留档、从空账本开始，不让坏文件卡住通知。
 */

import { mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivateFileAtomic } from '../safe-file'
import type { BotNotice, BotNoticeTarget, BotUnreadMap } from '../../../types/proma-bot'

const BODY: Record<string, string> = {
  progress: '有一条新进展',
  reply: '有一条新回复',
  completed: '任务已完成',
  failed: '任务未完成，点开查看原因',
  question: '有一个问题等你回答',
  approval: '有一项请求等你确认',
}

/** 每个 Bot 保留的已推事件数；超了只留最近一部分，被待投递汇报钉住的不丢。 */
const KEEP = 256

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0

interface LedgerBot {
  latest: { botId: string; sequence: number; itemId?: string; requestId?: string }
  read: number
  seen: string[]
}

interface Ledger {
  version: number
  sequence: number
  bots: Record<string, LedgerBot>
}

export interface NoticeSession {
  ownerId: string | null
  enabled: boolean
  notifications: boolean
}

export interface NoticeHost {
  session(): NoticeSession
  /** Bot 数据目录（notices.json 的父目录）。 */
  directory(owner: string): string
  botName(owner: string, id: string): string
  /** 还挂在待送达队列里的汇报事件：清理 seen 时不能丢。 */
  pendingReportEvents(owner: string, id: string): Set<string>
  windowView(): { document: number; focused: boolean } | null
  playSound(): void
  banner(title: string, body: string, click: () => void): void
  open(): Promise<void>
  changed(): void
  targetReady(): void
}

export interface NoticeState {
  receive(input: BotNotice): void
  unread(ownerId: string): BotUnreadMap
  unreadTargets(ownerId: string): Record<string, BotNoticeTarget>
  setView(ownerId: string, botId: string | null): void
  read(ownerId: string, botId: string, through: number): boolean
  takeTarget(ownerId: string): BotNoticeTarget | null
  /** Bot 被删除：清掉它的未读记录与待跳转目标，不再提醒一个已经不存在的 Bot。 */
  forget(ownerId: string, botId: string): void
}

function emptyLedger(): Ledger {
  return { version: 2, sequence: 0, bots: {} }
}

function restore(file: string): Ledger {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return emptyLedger()
    throw error
  }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    archive(file, '解析失败')
    return emptyLedger()
  }
  if (!isLedger(data)) {
    archive(file, '校验失败')
    return emptyLedger()
  }
  if (data.version === 1) {
    // v1 没有「读到哪」的概念：把上次的序号往前挪一格，界面上刚好保持未读。
    for (const bot of Object.values(data.bots)) {
      if (bot.read < bot.latest.sequence) bot.read = bot.latest.sequence - 1
    }
    data.version = 2
  }
  return data
}

function archive(file: string, reason: string): void {
  try {
    renameSync(file, `${file}.bak`)
  } catch {
    // 改名失败就继续用空账本，至少别让通知整块失效。
  }
  console.warn(`[Proma Bot] 通知记录${reason}，已重命名为 .bak，从空账本重新开始。`)
}

function isLedger(value: unknown): value is Ledger {
  if (!value || typeof value !== 'object') return false
  const data = value as Partial<Ledger>
  if ((data.version !== 1 && data.version !== 2) || !positive(data.sequence)) return false
  if (!data.bots || Array.isArray(data.bots) || typeof data.bots !== 'object') return false
  return Object.entries(data.bots).every(([id, entry]) => (
    /^bot_[0-9a-f]{8}$/.test(id)
    && !!entry
    && entry.latest?.botId === id
    && positive(entry.latest.sequence)
    && entry.latest.sequence <= (data.sequence ?? 0)
    && Number.isSafeInteger(entry.read)
    && entry.read >= 0
    && entry.read <= entry.latest.sequence
    && Array.isArray(entry.seen)
    && entry.seen.every((item) => typeof item === 'string')
  ))
}

export function createNoticeState(host: NoticeHost): NoticeState {
  let cache: { file: string; data: Ledger } | null = null
  let view: { ownerId: string; botId: string; document: number } | null = null
  let pending: { ownerId: string; target: BotNoticeTarget } | null = null

  /** 任何一次读写前先确认 Bot 入口开着，且账号没换。 */
  function access(ownerId: string | null): NoticeSession {
    const session = host.session()
    if (!ownerId || !session.enabled || session.ownerId !== ownerId) {
      throw new Error('Proma Bot 未启用或账号已变更，请重新打开。')
    }
    return session
  }

  function visible(session: NoticeSession, botId: string): boolean {
    const window = host.windowView()
    return !!window?.focused
      && !!view
      && !!(session.ownerId && view.ownerId === session.ownerId)
      && view.document === window.document
      && view.botId === botId
  }

  function ledger(owner: string): Ledger {
    const file = join(host.directory(owner), 'notices.json')
    if (cache?.file !== file) cache = { file, data: restore(file) }
    return cache.data
  }

  function save(owner: string, data: Ledger): void {
    const directory = host.directory(owner)
    const file = join(directory, 'notices.json')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writePrivateFileAtomic(file, JSON.stringify(data))
    cache = { file, data }
    host.changed()
  }

  function validClick(owner: string, botId: string, session: NoticeSession): boolean {
    try {
      if (!session.ownerId || session.ownerId !== owner || !host.session().enabled) return false
      host.botName(owner, botId)
      return true
    } catch {
      return false
    }
  }

  function unreadTargets(ownerId: string): Record<string, BotNoticeTarget> {
    access(ownerId)
    return Object.fromEntries(
      Object.entries(ledger(ownerId).bots)
        .filter(([, entry]) => entry.read < entry.latest.sequence)
        .map(([id, entry]) => [id, { ...entry.latest }]),
    )
  }

  return {
    receive(input) {
      const { ownerId, botId, eventId, itemId, requestId } = input
      const session = { ...host.session() }
      if (!session.enabled || !ownerId || session.ownerId !== ownerId) return
      if (!eventId || !Object.hasOwn(BODY, input.kind)) return
      const title = host.botName(ownerId, botId)
      const data = ledger(ownerId)
      const prior = data.bots[botId]
      // 同一条事件可能被多个路径推过来（比如补投），只记一次。
      if (prior?.seen.includes(eventId)) return

      const sequence = (prior?.latest.sequence ?? 0) + (positive(input.messageCount) ? input.messageCount : 1)
      if (!positive(sequence)) throw new Error('Bot 通知序号超出范围。')
      const target: BotNoticeTarget = {
        botId,
        sequence,
        ...(itemId ? { itemId } : {}),
        ...(requestId ? { requestId } : {}),
      }
      let seen = [...(prior?.seen ?? []), eventId]
      if (seen.length > KEEP * 2 && seen.length % KEEP === 1) {
        const pinned = host.pendingReportEvents(ownerId, botId)
        seen = [...seen.slice(0, -KEEP).filter((id) => pinned.has(id)), ...seen.slice(-KEEP)]
      }
      save(ownerId, {
        ...data,
        sequence: Math.max(data.sequence, sequence),
        bots: {
          ...data.bots,
          [botId]: { latest: target, read: prior?.read ?? 0, seen },
        },
      })

      // 只有真正「回答到了」的三类才提醒：进展与提问不打扰。
      if (!session.notifications || !['reply', 'completed', 'failed'].includes(input.kind)) return
      try {
        host.playSound()
      } catch (error) {
        console.warn('[Proma Bot] 播放来信提示音失败', error)
      }
      if (visible(session, botId)) return
      try {
        host.banner(title, BODY[input.kind] ?? '', () => {
          if (!validClick(ownerId, botId, session)) return
          const intent = { ownerId, target }
          pending = intent
          void host.open()
            .then(() => {
              if (pending === intent && validClick(ownerId, botId, session)) host.targetReady()
            })
            .catch((error) => {
              if (pending === intent) pending = null
              console.warn('[Proma Bot] 打开通知目标失败', error)
            })
        })
      } catch (error) {
        console.warn('[Proma Bot] 系统来信通知不可用', error)
      }
    },
    unread(ownerId): BotUnreadMap {
      access(ownerId)
      return Object.fromEntries(
        Object.entries(ledger(ownerId).bots)
          .filter(([, entry]) => entry.read < entry.latest.sequence)
          .map(([id, entry]) => [id, { sequence: entry.latest.sequence, count: entry.latest.sequence - entry.read }]),
      )
    },
    unreadTargets,
    setView(ownerId, botId) {
      const session = access(ownerId)
      const window = host.windowView()
      if (botId !== null) host.botName(ownerId, botId)
      void session
      view = botId && window ? { ownerId, botId, document: window.document } : null
    },
    read(ownerId, botId, through) {
      const session = access(ownerId)
      // 只有真正看着这个 Bot 的窗口才能标记已读，避免后台悄悄把未读清掉。
      if (!positive(through) || !visible(session, botId)) return false
      const data = ledger(ownerId)
      const entry = data.bots[botId]
      if (!entry || through > entry.latest.sequence) return false
      if (through <= entry.read) return true
      save(ownerId, { ...data, bots: { ...data.bots, [botId]: { ...entry, read: through } } })
      return true
    },
    forget(ownerId, botId) {
      // 删除时不要求入口开着：入口被关掉也得清掉账本，免得重开后冒出已删除 Bot 的未读。
      const data = ledger(ownerId)
      if (pending?.target.botId === botId) pending = null
      if (view?.botId === botId) view = null
      if (!Object.hasOwn(data.bots, botId)) return
      const { [botId]: _removed, ...bots } = data.bots
      save(ownerId, { ...data, bots })
    },
    takeTarget(ownerId) {
      access(ownerId)
      const intent = pending
      pending = null
      if (!intent || intent.ownerId !== ownerId) return null
      return validClick(ownerId, intent.target.botId, { ...host.session() }) ? { ...intent.target } : null
    },
  }
}
