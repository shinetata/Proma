/**
 * Proma Bot 档案与目录
 *
 * 只负责「Bot 是谁」以及它的数据该放哪：catalog.json 存档案，
 * 每个 Bot 一份会话/工作/Agent 目录。对话与任务不在这里读写。
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  createBotCatalog,
  type BotCatalog,
  type BotRecord,
  type BotCreateInput,
  type BotIdentityInput,
  type BotProfile,
} from '@proma/bot-core'
import { getBotAccountRoot } from './bot-owner'
import { writePrivateFileAtomic } from './safe-file'

const BOT_ID = /^bot_[0-9a-f]{8}$/
const TASK_ID = /^task_[0-9a-f]{8}$/
const SUBAGENT_ID = /^sub_[0-9a-f]{8}$/

export interface BotDirs {
  sessionDir: string
  workDir: string
  agentDir: string
}

export interface TaskSessionDirs {
  sessionDir: string
  workDir: string
  agentDir: string
}

export interface TaskDirs {
  root: string
  taskFile: string
  eventsFile: string
  boardFile: string
  organizer: TaskSessionDirs
  pacer: TaskSessionDirs
  sub: (agentId: string) => TaskSessionDirs
}

export interface BotStore {
  list(ownerId: string): BotRecord[]
  get(ownerId: string, botId: string): BotRecord
  ensureDefault(ownerId: string): BotRecord[]
  create(ownerId: string, input: BotCreateInput): BotRecord
  updateProfile(ownerId: string, botId: string, profile: BotProfile): BotRecord
  updateIdentity(ownerId: string, botId: string, identity: BotIdentityInput): BotRecord
  taskRoot(ownerId: string): string
  taskDirs(ownerId: string, taskId: string): TaskDirs
  dirs(ownerId: string, botId: string): BotDirs
  /** 资料库根：<账号根>/bots/library/<botId>，Bot 归属由这里先验证。 */
  libraryRoot(ownerId: string, botId: string): string
}

function checkBotId(botId: string): string {
  if (typeof botId !== 'string' || !BOT_ID.test(botId)) throw new Error('Bot ID 无效。')
  return botId
}

function checkTaskId(taskId: string): string {
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) throw new Error('任务 ID 无效。')
  return taskId
}

function checkAgentId(agentId: string): string {
  if (typeof agentId !== 'string' || !SUBAGENT_ID.test(agentId)) throw new Error('执行者 ID 无效。')
  return agentId
}

function botDirs(accountRoot: string, botId: string): BotDirs {
  const id = checkBotId(botId)
  return {
    sessionDir: join(accountRoot, 'bots', 'sessions', id),
    workDir: join(accountRoot, 'bots', 'work', id),
    agentDir: join(accountRoot, 'bots', 'agent', id),
  }
}

export function createPromaBotStore(
  configRoot: () => string,
  nextId?: () => string,
): BotStore {
  /** 账号根：先确认账号再用，所有读写在同一个账号下闭环。 */
  function accountRoot(expected: string): string {
    if (!expected) throw new Error('请先登录 Proma。')
    return getBotAccountRoot(expected)
  }

  function read(expected: string): string | null {
    try {
      return readFileSync(join(accountRoot(expected), 'bots', 'catalog.json'), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null
      throw error
    }
  }

  const storage = {
    read,
    /** catalog 已生成完整 JSON。原子替换档案文件，不追加到会话 JSONL。 */
    write(expected: string, text: string): void {
      const path = join(accountRoot(expected), 'bots', 'catalog.json')
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      writePrivateFileAtomic(path, text)
    },
  }

  const catalog: BotCatalog = createBotCatalog(storage, nextId)
  // configRoot 由调用方注入（主进程传入 getConfigDir），这里保留以便未来区分多根目录。
  void configRoot

  function taskRoot(account: string): string {
    return join(account, 'bots', 'tasks')
  }

  function taskDirsOf(account: string, taskId: string): TaskDirs {
    const id = checkTaskId(taskId)
    const root = join(taskRoot(account), id)
    const session = (name: string): TaskSessionDirs => ({
      sessionDir: join(root, name, 'sessions'),
      workDir: join(root, name, 'work'),
      agentDir: join(root, name, 'agent'),
    })
    return {
      root,
      taskFile: join(root, 'task.json'),
      eventsFile: join(root, 'events.jsonl'),
      boardFile: join(root, 'board.jsonl'),
      organizer: session('organizer'),
      pacer: session('pacer'),
      sub: (agentId: string) => session(join('sub', checkAgentId(agentId))),
    }
  }

  return {
    /** 返回当前账号的 Bot 档案列表，不加载各 Bot 的聊天历史。 */
    list(ownerId: string): BotRecord[] {
      return catalog.list(ownerId)
    },
    /** 按 ID 取当前账号下的一份档案副本；Main Bot 构建提示词时也通过这里读取职责和指令。 */
    get(ownerId: string, botId: string): BotRecord {
      return catalog.get(ownerId, checkBotId(botId))
    },
    /** 首次进入时由 catalog 处理默认 Bot：只有未初始化且列表为空才创建，不会每次打开都新增。 */
    ensureDefault(ownerId: string): BotRecord[] {
      return catalog.ensureDefault(ownerId)
    },
    /** 由 catalog 校验新建参数、分配 ID 并保存档案；这里不启动 Pi，也不发送自我介绍。 */
    create(ownerId: string, input: BotCreateInput): BotRecord {
      return catalog.create(ownerId, input)
    },
    /** 手动编辑与模型的 update_bot 最终都到这里。 */
    updateProfile(ownerId: string, botId: string, profile: BotProfile): BotRecord {
      return catalog.updateProfile(ownerId, checkBotId(botId), profile)
    },
    /** 只更新名称与头像；由 catalog 校验并原子写回 catalog.json。 */
    updateIdentity(ownerId: string, botId: string, identity: BotIdentityInput): BotRecord {
      return catalog.updateIdentity(ownerId, checkBotId(botId), identity)
    },
    /** 任务根目录；不检查 Bot 归属，调用方先通过 dirs 或 get 确认过。 */
    taskRoot(ownerId: string): string {
      return taskRoot(accountRoot(ownerId))
    },
    /** 任务目录：只拼路径，不创建。任务是否属于当前账号由调用方读取 task.json 后核对 botId。 */
    taskDirs(ownerId: string, taskId: string): TaskDirs {
      return taskDirsOf(accountRoot(ownerId), taskId)
    },
    /** 给会话层提供目录：先确认这个 Bot 确实在该账号的档案中，再返回路径。 */
    dirs(ownerId: string, botId: string): BotDirs {
      const base = accountRoot(ownerId)
      catalog.get(ownerId, checkBotId(botId))
      return botDirs(base, botId)
    },
    /** 资料库目录：与 sessions/work/agent 平级，先验证 Bot 归属再拼路径。 */
    libraryRoot(ownerId: string, botId: string): string {
      const base = accountRoot(ownerId)
      catalog.get(ownerId, checkBotId(botId))
      return join(base, 'bots', 'library', checkBotId(botId))
    },
  }
}
