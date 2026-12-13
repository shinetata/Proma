/**
 * Bot 的文件交付工具
 *
 * 把会话工作区里的文件复制进资料库，并在对话里返回卡片元数据。
 * 分层与 planning 工具一致：工具只做参数校验与措辞，存储与广播由 host 注入。
 *
 * 与商业版的差异：本构建只有 Main Bot 一个交付入口，没有任务暂存（staged）
 * 和用户附件短 ID，因此路径只允许来自调用方给出的工作目录。
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { Type, type TSchema } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { libraryItemUri, type BotLibraryStore, type LibraryAttachInput, type LibraryItem } from '../library-store'

export const LIBRARY_TOOL_NAMES = ['attach_file'] as const
const ATTACH = LIBRARY_TOOL_NAMES[0]
const MAX_PATH = 4096
const MAX_TITLE = 200
const MAX_DESCRIPTION = 500

/** 资料库交付开关，来自设置里的 Bot 资料库能力，默认开启。 */
export interface BotLibraryAccess {
  enabled: boolean
}

export interface BotLibraryHost {
  ownerId: string
  botId: string
  /** 只依赖 attach，测试可注入假实现。 */
  store: Pick<BotLibraryStore, 'attach'>
  source: LibraryItem['source']
  sessionId?: string
  taskId?: string
  /** 每次调用都重新取：工作目录可能随任务变化，目录不存在时应拒绝而不是静默跳过。 */
  allowedDirs(): string[]
  /** 每次调用都重新读设置：用户可能在这一轮里关掉了开关。 */
  settings(): BotLibraryAccess
}

export const LIBRARY_GUIDANCE = '要给用户看的结果文件用 attach_file 交付：只发截图、文档、HTML、PDF、Markdown、CSV 这类用户会打开的成品，不要发脚本、日志或临时中间产物。交付后直接说明文件名，不要再粘贴一遍正文。'

/** 卡片元数据：id、名称、大小、mime、uri，加上标题与归档日期供界面分组。 */
export interface LibraryCard {
  id: string
  name: string
  title: string
  size: number
  mimeType: string
  uri: string
  date: string
}

interface LibraryToolResult {
  content: { type: 'text', text: string }[]
  details: { libraryItems?: LibraryCard[] }
}

function cardOf(item: LibraryItem): LibraryCard {
  return {
    id: item.id,
    name: item.name,
    title: item.title,
    size: item.size,
    mimeType: item.mimeType,
    uri: libraryItemUri(item),
    date: item.date,
  }
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** target 是否在 dir 之内；等于 dir 也算在内，交给后续的「普通文件」检查拒绝。 */
function containedIn(target: string, dir: string): boolean {
  const rel = relative(dir, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 把模型给的路径解析成允许目录里的真实文件。
 * 相对路径依次尝试每个允许目录；符号链接按 realpath 判断，避免借链接读到目录外。
 */
function resolveAllowed(rawPath: string, allowedDirs: string[]): string | null {
  if (!rawPath) return null
  const candidates = isAbsolute(rawPath) ? [rawPath] : allowedDirs.map((dir) => join(dir, rawPath))
  let missing: string | undefined
  for (const candidate of candidates) {
    const abs = resolve(candidate)
    for (const dir of allowedDirs) {
      if (!containedIn(abs, resolve(dir))) continue
      if (!existsSync(abs)) {
        missing ??= abs
        continue
      }
      if (containedIn(realOrResolved(abs), realOrResolved(dir))) return abs
    }
  }
  return missing ?? null
}

const schema = Type.Object({
  path: Type.String({ minLength: 1, maxLength: MAX_PATH, description: '工作目录里的文件路径，绝对或相对都行。' }),
  title: Type.Optional(Type.String({ maxLength: MAX_TITLE, description: '用户看到的文件标题（可选，不填就用文件名）。' })),
  description: Type.Optional(Type.String({ maxLength: MAX_DESCRIPTION, description: '资料库里的一句话说明（可选）。' })),
}, { additionalProperties: false })

interface AttachArgs {
  path: string
  title?: string
  description?: string
}

/**
 * 生成 Bot 的交付工具；开关关闭时返回空数组，调用方不必判断。
 * assertActive 用于在每次真正落盘前确认会话仍在运行，避免停在旧轮次继续写库。
 */
export function createLibraryTools(host: BotLibraryHost, assertActive: () => void = () => undefined): BotTool[] {
  if (!host.settings().enabled) return []

  const tool: BotTool = {
    name: ATTACH,
    label: '发文件给用户',
    parameters: schema,
    description: '把工作目录里的文件发给用户，它会出现在对话里并保存到资料库。适合截图、生成的图片、文档、HTML、PDF、Markdown、CSV 等用户需要看到的东西；不适合脚本、临时文件、日志、中间产物。同一个 title 再次调用会生成新版本，不会出现两个同名文件。',
    async execute(_call, raw, signal) {
      signal?.throwIfAborted()
      assertActive()
      if (!host.settings().enabled) throw new Error('资料库交付已关闭。')

      const args = raw as unknown as AttachArgs
      const rawPath = typeof args.path === 'string' ? args.path.trim() : ''
      if (!rawPath) throw new Error('path 不能为空。')

      const allowedDirs = host.allowedDirs()
      const resolved = resolveAllowed(rawPath, allowedDirs)
      if (!resolved) throw new Error(`路径不在允许目录内：${rawPath}`)
      let info
      try {
        info = statSync(resolved)
      } catch {
        throw new Error(`文件不存在：${resolved}`)
      }
      if (!info.isFile()) throw new Error('只能交付普通文件。')

      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined
      const description = typeof args.description === 'string' && args.description.trim() ? args.description.trim() : undefined
      const input: LibraryAttachInput = {
        ownerId: host.ownerId,
        botId: host.botId,
        srcPath: resolved,
        source: host.source,
        ...(host.sessionId === undefined ? {} : { sessionId: host.sessionId }),
        ...(host.taskId === undefined ? {} : { taskId: host.taskId }),
        title,
        description,
      }

      const item = host.store.attach(input)
      const card = cardOf(item)
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, message: `已交付给用户：${item.title}（${item.id}）`, items: [card] }) }],
        details: { libraryItems: [card] },
      }
    },
  }

  return [tool]
}

export type BotTool = ToolDefinition<TSchema>
