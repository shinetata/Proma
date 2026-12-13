/**
 * Main Bot 服务
 *
 * 把「一个 Bot 的对话」和「它派出去的任务」接在一起：用户说话 → 开一轮 →
 * 任务运行时在后台干活 → 结果回灌成下一轮。所有入口都在每个 Bot 的串行队列里。
 */

import {
  createTurnQueue,
  HIDDEN_TURN_MARK,
  type BotRecord,
  type ChatItem,
  type TaskActivity,
} from '@proma/bot-core'
import type { BotHistoryPage, BotHistoryRequest, BotLibraryThumbnail, BotSnapshot } from '../../../types/proma-bot'
import type { BotStore } from '../bot-store'
import { createMainTurn, type ReportDelivery } from './main-bot-turn'
import { BOT_INTRO_PROMPT, openBotSession, readBotMessages } from './main-bot-session'
import { createTaskStore } from './task-store'
import { createTaskRuntime, type TaskRuntime } from './task-runtime'
import { promaWebCapabilities } from './tools/proma-web-capabilities'
import { defaultPlanningStore, type BotPlanningHost } from './tools/planning'
import { broadcastPlanningChanged } from '../planning-events'
import { claimBotPlanningReminder, listBotPlanningOwners, listDueBotPlanningReminders } from '../planning-manager'
import { createLibraryStore } from './library-store'
import { createChatHistory } from './chat-history'
import { createThumbnailCache } from './image-thumbnail'
import type { BotLibraryHost } from './tools/attach-file'
import type { BotDocumentsHost } from './tools/bot-documents'
import type { BotImageHost } from './tools/generate-image'
import { currentBotVault, promaImageCloud, resolveBotVaultPath } from './tools/proma-bot-adapters'
import { getSettings } from '../settings-service'
import type { BotNotice } from '../../../types/proma-bot'

const ACTIVITY_DEBOUNCE_MS = 200

export interface MainBotServiceOptions {
  onNotice?: (notice: BotNotice) => void
  push?: (snapshot: BotSnapshot) => void
  pushActivity?: (change: { botId: string; activity: BotActivity }) => void
  pushRunning?: (change: { ownerId: string; running: string[] }) => void
  /** 资料库条目变化；渲染层接入前由调用方决定是否广播。 */
  pushLibrary?: (change: { ownerId: string; botId: string }) => void
}

export interface BotActivity {
  at: string
  tasks: TaskActivity[]
  approvals: { taskId: string; requestId: string; title: string; reason: string }[]
}

export interface MainBotService {
  list(ownerId: string): Promise<BotSnapshot[]>
  ensureDefault(ownerId: string): Promise<BotSnapshot[]>
  create(ownerId: string, input: unknown): Promise<BotSnapshot>
  updateProfile(ownerId: string, botId: string, profile: unknown): Promise<BotSnapshot>
  updateIdentity(ownerId: string, botId: string, identity: unknown): Promise<BotSnapshot>
  send(ownerId: string, botId: string, text: string): Promise<BotSnapshot>
  introduce(ownerId: string, botId: string): Promise<BotSnapshot>
  history(ownerId: string, botId: string, request: BotHistoryRequest): Promise<BotHistoryPage>
  libraryThumbnail(ownerId: string, botId: string, itemId: string): Promise<BotLibraryThumbnail | null>
  overview(ownerId: string): Promise<{ bots: BotRecord[]; running: { botId: string; line: string; percent: number; updatedAt: string }[]; order: string[] }>
  runningOf(ownerId: string, botId: string): { line: string; percent: number; phase: string; updatedAt: string } | undefined
  running(ownerId: string): { ownerId: string; running: string[] }
  resolveIntervention(ownerId: string, botId: string, taskId: string, requestId: string, allow: boolean): void
  activity(ownerId: string, botId: string): Promise<BotActivity>
  stop(): void
}

export function createMainBotService(store: BotStore, options: MainBotServiceOptions = {}): MainBotService {
  const turns = createTurnQueue()
  const tasks = createTaskStore(store)
  /** 对话分页：首屏只读最近一页，向上翻页再补；索引按会话目录缓存。 */
  const history = createChatHistory({ readMessages: (dirs) => readBotMessages(dirs) })
  const thumbnails = createThumbnailCache()
  /** 资料库按账号/Bot 落在 Bot 数据根下；写入后只通知，不自行刷新界面。 */
  const libraries = createLibraryStore((ownerId, botId) => store.libraryRoot(ownerId, botId), {
    // 笔记引用打开时回到当前 Vault 原文；Vault 切换后旧引用直接失效。
    resolveVaultPath: resolveBotVaultPath,
    onChange: (ownerId, botId) => {
      try {
        options.pushLibrary?.({ ownerId, botId })
      } catch (error) {
        console.warn('[Proma Bot] 资料库已更新，通知失败', error)
      }
    },
  })
  const recovered = new Set<string>()
  const running = new Map<string, ReturnType<ReturnType<typeof createMainTurn>['start']>>()
  const pushed = new Map<string, string>()
  const pendingActivity = new Map<string, ReturnType<typeof setTimeout>>()
  const pushedRunning = new Map<string, string>()

  function publish(notice: BotNotice): void {
    try {
      options.onNotice?.(notice)
    } catch (error) {
      console.warn('[Proma Bot] 通知写入失败', error)
    }
  }

  function activityOf(ownerId: string, botId: string): BotActivity {
    store.dirs(ownerId, botId)
    const list = tasks.list(ownerId, botId)
    const approvals = list.flatMap((task) => (
      task.interventionRequest && (task.status === 'waiting' || task.status === 'interrupted')
        ? [{
            taskId: task.id,
            requestId: task.interventionRequest.id,
            title: task.goal || '当前任务',
            reason: task.interventionRequest.reason,
          }]
        : []
    ))
    return { at: new Date().toISOString(), tasks: runtime.activity(ownerId, botId), approvals }
  }

  function runningLabel(phase: string): string {
    if (phase === 'finishing') return '在收尾核对结果'
    if (phase === 'planning') return '准备下一步'
    if (phase === 'intake') return '先弄清你到底要什么'
    return '思考中…'
  }

  function botRunning(ownerId: string, botId: string) {
    const lead = runtime.activity(ownerId, botId).find((item) => item.phase !== 'waiting' && item.phase !== 'paused')
    if (lead) {
      return { line: lead.line, percent: lead.percent, phase: lead.phase, updatedAt: lead.updatedAt }
    }
    return running.has(`${ownerId}:${botId}`)
      ? { line: runningLabel('working'), percent: 0, phase: 'working', updatedAt: new Date().toISOString() }
      : undefined
  }

  function runningIds(ownerId: string): string[] {
    return store.list(ownerId).flatMap((bot) => (botRunning(ownerId, bot.id) ? [bot.id] : []))
  }

  function publishRunning(ownerId: string): void {
    if (!options.pushRunning) return
    const ids = runningIds(ownerId)
    const signature = JSON.stringify(ids)
    if (pushedRunning.get(ownerId) === signature) return
    pushedRunning.set(ownerId, signature)
    options.pushRunning({ ownerId, running: ids })
  }

  /** 活动播报节流：一轮任务里状态会连着变，界面不需要每次都推。 */
  function publishActivityOf(ownerId: string, botId: string): void {
    if (!options.pushActivity) return
    const key = `${ownerId}:${botId}`
    if (pendingActivity.has(key)) return
    pendingActivity.set(key, setTimeout(() => {
      pendingActivity.delete(key)
      try {
        const activity = activityOf(ownerId, botId)
        const signature = JSON.stringify([
          activity.tasks.map((item) => [item.id, item.phase, item.line]),
          activity.approvals?.map((item) => item.requestId),
        ])
        if (pushed.get(key) !== signature) {
          pushed.set(key, signature)
          options.pushActivity?.({ botId, activity })
        }
      } catch {
        // 活动只是提示，失败不影响任务本身。
      }
      publishRunning(ownerId)
    }, ACTIVITY_DEBOUNCE_MS))
  }

  const runtime: TaskRuntime = createTaskRuntime({
    store,
    tasks,
    runExclusive: (key, task) => turns.run(key, task),
    // Main 收下（插进当前轮或另开一轮跑完）才 resolve；运行时据此把汇报移出待送达队列。
    notifyMain: (ownerId, botId, taskId, report) => deliver(ownerId, botId, report.prompt, { taskId, report }),
    onApproval: (ownerId, botId, requestId) => publish({
      ownerId,
      botId,
      eventId: `approval:${requestId}`,
      kind: 'approval',
      requestId,
    }),
    web: promaWebCapabilities,
    botName: (ownerId, botId) => {
      try {
        return store.get(ownerId, botId).name
      } catch {
        return 'Proma Bot'
      }
    },
    onActivity: publishActivityOf,
  })
  runtime.start()
  const reminderTimer = setInterval(() => { void tickPlanningReminders() }, 60_000)

  /**
   * Bot 的清单与日程宿主：直接读写桌面端同一份 planning 数据，
   * 开关跟随设置里的「本地生产力工具」，改动通过既有广播刷新界面与灵动岛。
   */
  const botPlanningHost: BotPlanningHost = {
    store: defaultPlanningStore,
    settings: () => {
      const { productivityTools } = getSettings()
      return {
        todosEnabled: productivityTools.todosEnabled,
        calendarEnabled: productivityTools.calendarEnabled,
      }
    },
    changed: (resources, extra) => broadcastPlanningChanged(resources, extra),
    creator: { ownerId: '', botId: '' },
  }

  /**
   * Bot 到期提醒：命中窗口后把它自己创建的清单/日程以隐藏系统消息塞回原会话，
   * 用户看到的是 Bot 正常说出的一句提醒，历史里不会出现凭空多出的用户消息。
   */
  function reminderText(reminder: { targetType: 'todo' | 'calendar_event', title: string, deadline: number, allDay: boolean }): string {
    const at = new Date(reminder.deadline)
    const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
    const day = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
    const today = new Date()
    const sameDay = day === `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    const when = sameDay ? time : `${day} ${time}`
    if (reminder.targetType === 'todo') return `${HIDDEN_TURN_MARK}（系统提醒）你之前记下的清单「${reminder.title}」将在 ${when} 到期。用一两句话提醒用户；不必展开计划。`
    return `${HIDDEN_TURN_MARK}（系统提醒）日程「${reminder.title}」${reminder.allDay ? `在今天（${day}）是全天日程` : `将在 ${when} 开始`}。用一两句话提醒用户。`
  }

  let reminderTicking = false
  async function tickPlanningReminders(): Promise<void> {
    if (reminderTicking) return
    reminderTicking = true
    try {
      for (const ownerId of listBotPlanningOwners()) {
        for (const due of listDueBotPlanningReminders(ownerId)) {
          let bot: BotRecord
          try {
            bot = store.get(ownerId, due.botId)
          } catch {
            continue
          }
          const claimed = claimBotPlanningReminder(due)
          if (!claimed) continue
          await deliver(ownerId, bot.id, reminderText(claimed), 'user')
        }
      }
    } catch (error) {
      console.warn('[Proma Bot] 到期提醒失败', error)
    } finally {
      reminderTicking = false
    }
  }

  function recoverOnce(ownerId: string): void {
    if (recovered.has(ownerId)) return
    recovered.add(ownerId)
    try {
      runtime.recover(ownerId)
    } catch (error) {
      console.warn('[Proma Bot] 恢复任务状态失败', error)
    }
  }

  async function deliver(ownerId: string, botId: string, prompt: string, source: 'user' | 'intro' | ReportDelivery): Promise<void> {
    const live = running.get(`${ownerId}:${botId}`)
    if (live && await live.steer(prompt, source as 'user' | ReportDelivery)) {
      await live.done
      return
    }
    await runTurn(ownerId, botId, prompt, source)
  }

  /** 快照 = 档案 + 最近一页对话；更早的消息由界面向上翻页时再取。 */
  async function snapshotOf(ownerId: string, bot: BotRecord): Promise<BotSnapshot> {
    const { items, start, end, total, generation } = await history.read(store.dirs(ownerId, bot.id), { kind: 'latest' })
    return { bot, items, page: { start, end, total, generation } }
  }

  async function snapshotsOf(ownerId: string, bots: BotRecord[]): Promise<BotSnapshot[]> {
    const snapshots: BotSnapshot[] = []
    for (const bot of bots) snapshots.push(await snapshotOf(ownerId, bot))
    return snapshots
  }

  function runTurn(
    ownerId: string,
    botId: string,
    text: string,
    source: 'user' | 'intro' | ReportDelivery,
  ): Promise<BotSnapshot> {
    store.get(ownerId, botId)
    return turns.run(`${ownerId}:${botId}`, async () => {
      const bot = store.get(ownerId, botId)
      // 已经有历史就不再自我介绍：用户可能重开了 App，不该被打一遍招呼。
      if (source === 'intro' && (await readBotMessages(store.dirs(ownerId, botId))).length > 0) {
        return snapshotOf(ownerId, bot)
      }
      const dirs = store.dirs(ownerId, botId)
      const turn = createMainTurn(ownerId, botId, source)
      const session = await openBotSession({
        ownerId,
        botId,
        sessionDir: dirs.sessionDir,
        workDir: dirs.workDir,
        agentDir: dirs.agentDir,
        // 会话构建提示词时读取档案；模型调用 update_bot 时直接写回，此时已在该 Bot 的队列内。
        readProfile: () => store.get(ownerId, botId),
        saveProfile: (profile) => {
          store.updateProfile(ownerId, botId, profile)
        },
        taskTools: runtime.mainTools(ownerId, botId, turn),
        activeTasks: () => runtime.activeTasks(ownerId, botId),
        web: promaWebCapabilities,
        planning: { ...botPlanningHost, creator: { ownerId, botId } },
        // Main Bot 只能交付自己工作目录里的文件；开关每次调用时重新读设置。
        library: {
          ownerId,
          botId,
          store: libraries,
          source: 'main',
          sessionId: 'main',
          allowedDirs: () => [store.dirs(ownerId, botId).workDir],
          settings: () => ({ enabled: getSettings().botLibraryEnabled !== false }),
        } satisfies BotLibraryHost,
        // 笔记跟随「本地生产力工具」里的 Obsidian 开关；写入另需 Vault 自己的「允许 Agent 写入」。
        documents: {
          ownerId,
          botId,
          sessionId: 'main',
          library: libraries,
          settings: () => {
            const settings = getSettings()
            return {
              obsidianEnabled: settings.productivityTools.obsidianEnabled,
              libraryEnabled: settings.botLibraryEnabled !== false,
            }
          },
          vault: currentBotVault,
        } satisfies BotDocumentsHost,
        // 图片生成需要 Proma Cloud Key，没配置时工具不注册；生成结果直接进资料库。
        image: {
          ownerId,
          botId,
          sessionId: 'main',
          library: libraries,
          workDir: () => store.dirs(ownerId, botId).workDir,
          cloud: promaImageCloud,
          settings: () => ({ enabled: getSettings().botLibraryEnabled !== false }),
        } satisfies BotImageHost,
      })
      const key = `${ownerId}:${botId}`
      const live = turn.start(session, text, () => store.get(ownerId, botId), publish)
      running.set(key, live)
      publishRunning(ownerId)
      try {
        // 一轮结束后重新按分页读取：推给界面的永远是「最近一页」，而不是整段历史。
        const done = await live.done
        const snapshot = await snapshotOf(ownerId, done.bot as BotRecord)
        options.push?.(snapshot)
        return snapshot
      } finally {
        if (running.get(key) === live) running.delete(key)
        session.dispose()
        publishRunning(ownerId)
      }
    })
  }

  return {
    /** 刷新列表：只读取已有 Bot 和历史，不补建默认 Bot。 */
    list(ownerId: string): Promise<BotSnapshot[]> {
      recoverOnce(ownerId)
      return snapshotsOf(ownerId, store.list(ownerId))
    },
    /** 首次进入：由 store 在尚未初始化且列表为空时创建默认 Bot，再返回全部快照。 */
    ensureDefault(ownerId: string): Promise<BotSnapshot[]> {
      recoverOnce(ownerId)
      return snapshotsOf(ownerId, store.ensureDefault(ownerId))
    },
    /** 新建 Bot：只创建档案并返回快照；自我介绍由界面另行调用 introduce。 */
    async create(ownerId: string, input: unknown): Promise<BotSnapshot> {
      return snapshotOf(ownerId, store.create(ownerId, input as { name: string; color: string; shape: string }))
    },
    /** 用户手动改档案：与该 Bot 的对话轮次排在同一队列，避免与轮内的 update_bot 交错写入。 */
    updateProfile(ownerId: string, botId: string, profile: unknown): Promise<BotSnapshot> {
      store.get(ownerId, botId)
      return turns.run(`${ownerId}:${botId}`, () => snapshotOf(
        ownerId,
        store.updateProfile(ownerId, botId, profile as { description: string; instructions: string }),
      ))
    },
    /** 改名或换头像：与档案编辑共用每个 Bot 的串行队列，避免读改写交错。 */
    updateIdentity(ownerId: string, botId: string, identity: unknown): Promise<BotSnapshot> {
      store.get(ownerId, botId)
      return turns.run(`${ownerId}:${botId}`, () => snapshotOf(
        ownerId,
        store.updateIdentity(ownerId, botId, identity as { name: string; color: string; shape: string }),
      ))
    },
    /** 用户发消息或回答问题卡：能插话就等待当前轮的结果，否则另排一轮。 */
    async send(ownerId: string, botId: string, text: string): Promise<BotSnapshot> {
      const live = running.get(`${ownerId}:${botId}`)
      if (live && await live.steer(text, 'user')) {
        await live.done
        return snapshotOf(ownerId, store.get(ownerId, botId))
      }
      return runTurn(ownerId, botId, text, 'user')
    },
    /** 向上翻页：只读 id 之前的一段，不改会话、不唤醒任何人。 */
    history(ownerId: string, botId: string, request: BotHistoryRequest): Promise<BotHistoryPage> {
      return history.read(store.dirs(ownerId, botId), request)
    },
    /** 资料库图片的缩略图：只认当前 Bot 已入库、未删除的图片，原图路径不出主进程。 */
    async libraryThumbnail(ownerId: string, botId: string, itemId: string): Promise<BotLibraryThumbnail | null> {
      store.dirs(ownerId, botId)
      const item = libraries.get(ownerId, botId, itemId)
      if (!item || item.deletedAt || item.vaultRef || item.kind !== 'media') return null
      let path: string
      try {
        path = libraries.itemPath(ownerId, botId, item)
      } catch {
        return null
      }
      const thumbnail = await thumbnails.get(path, item.mimeType)
      // 压缩期间条目可能被删除：以返回时的状态为准。
      return libraries.get(ownerId, botId, itemId)?.deletedAt ? null : thumbnail
    },
    /** 自动介绍复用正常对话流程；传入隐藏提示，是否已有历史要等排到队首再判断。 */
    introduce(ownerId: string, botId: string): Promise<BotSnapshot> {
      return runTurn(ownerId, botId, BOT_INTRO_PROMPT, 'intro')
    },
    /** 所有 Bot 的外观与运行概况：只读目录，不碰会话。 */
    overview(ownerId: string) {
      const bots = store.list(ownerId)
      const running2 = bots.flatMap((bot) => {
        const state = botRunning(ownerId, bot.id)
        return state ? [{ botId: bot.id, line: state.line, percent: state.percent, updatedAt: state.updatedAt }] : []
      })
      return Promise.resolve({
        bots,
        running: running2.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        order: [],
      })
    },
    runningOf: botRunning,
    /** 只算「谁在跑」的集合，不读历史；入口首帧和变化推送共用。 */
    running(ownerId: string) {
      return { ownerId, running: runningIds(ownerId) }
    },
    /** 只读任务目录，不碰会话、不叫醒任何人；界面用它维持授权卡片。 */
    resolveIntervention(ownerId, botId, taskId, requestId, allow): void {
      store.dirs(ownerId, botId)
      runtime.resolveIntervention(ownerId, botId, taskId, requestId, allow)
    },
    activity(ownerId: string, botId: string): Promise<BotActivity> {
      return Promise.resolve(activityOf(ownerId, botId))
    },
    stop(): void {
      runtime.stop()
      clearInterval(reminderTimer)
    },
  }
}
export type { ChatItem }
