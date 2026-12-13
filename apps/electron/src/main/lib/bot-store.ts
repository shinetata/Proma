/**
 * Proma Bot 档案与目录
 *
 * 只负责「Bot 是谁」以及它的数据该放哪：catalog.json 存档案，
 * 每个 Bot 一份会话/工作/Agent 目录。对话与任务不在这里读写。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  createBotCatalog,
  type BotCatalog,
  type BotRecord,
  type BotCreateInput,
  type BotIdentityInput,
  type BotProfile,
} from '@proma/bot-core'
import { botAccountRootIn, getBotAccountRoot } from './bot-owner'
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

/**
 * 按 Bot 分目录存放的数据；删除时逐个清理，漏掉哪类都会留下孤儿目录。
 * 任务是平铺的（tasks/task_xxx，归属记在 task.json 的 botId 里），单独按归属清理。
 */
export const BOT_DATA_KINDS = ['sessions', 'work', 'agent', 'library'] as const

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
  /** 删除 Bot 的档案与全部磁盘数据：先清目录、最后删档案，中途失败留下可重试的档案。 */
  remove(ownerId: string, botId: string): Promise<void>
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

/**
 * @param configRoot 返回配置根目录；返回空串时用应用默认的配置目录（生产环境），
 *   测试传入临时目录，数据就落在那里，不会碰到真实的 ~/.proma。
 */
export function createPromaBotStore(
  configRoot: () => string,
  nextId?: () => string,
): BotStore {
  /** 账号根：先确认账号再用，所有读写在同一个账号下闭环。 */
  function accountRoot(expected: string): string {
    if (!expected) throw new Error('请先登录 Proma。')
    const root = configRoot()
    return root ? botAccountRootIn(root, expected) : getBotAccountRoot(expected)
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
    async remove(ownerId: string, botId: string): Promise<void> {
      const id = checkBotId(botId)
      const account = accountRoot(ownerId)
      // 档案不存在就报错：路径只由校验过的 id 拼出，不会对不认识的目录做递归删除。
      catalog.get(ownerId, id)
      const bots = join(account, 'bots')
      const assertDirectory = (path: string): void => {
        const info = lstatSync(path, { throwIfNoEntry: false })
        if (info && !info.isDirectory()) throw new Error('Bot 数据目录不是普通目录，请检查后重试。')
      }
      const clean = async (): Promise<void> => {
        for (const path of [dirname(account), account, bots]) assertDirectory(path)
        for (const kind of BOT_DATA_KINDS) {
          const parent = join(bots, kind)
          assertDirectory(parent)
          // force：目录本来就不存在（从没产生过这类数据）不算失败；符号链接只删链接本身。
          await rm(join(parent, id), { recursive: true, force: true, maxRetries: 3 })
        }
        // 任务按 task.json 里的归属清理：读不出归属的坏任务不认领，也就不会误删别人的。
        const tasks = taskRoot(account)
        assertDirectory(tasks)
        if (!existsSync(tasks)) return
        for (const name of readdirSync(tasks)) {
          if (!TASK_ID.test(name)) continue
          let owner: unknown
          try {
            owner = (JSON.parse(readFileSync(join(tasks, name, 'task.json'), 'utf8')) as { botId?: unknown }).botId
          } catch {
            continue
          }
          if (owner === id) await rm(join(tasks, name), { recursive: true, force: true, maxRetries: 3 })
        }
      }
      try {
        await clean()
        catalog.remove(ownerId, id)
      } catch (cause) {
        const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
        if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
          throw new Error('本机文件未能清理完，请检查文件权限后重试。', { cause })
        }
        if (code === 'EBUSY' || code === 'ENOTEMPTY') {
          throw new Error('部分文件仍被占用，请关闭正在使用它们的程序后重试。', { cause })
        }
        throw cause
      }
      // 档案已摘除，运行时不会再枚举到它；再扫一遍，清掉删除期间被后台写回的残留。
      await clean().catch(() => undefined)
    },
  }
}
