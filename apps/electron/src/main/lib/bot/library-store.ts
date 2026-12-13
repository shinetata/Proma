/**
 * Bot 资料库
 *
 * Bot 生成或整理好的文件落到这里，按「账号 → Bot → 会话」隔离：
 * - 磁盘上每个 Bot 一个库根目录，条目再按 `items/<id>/v<版本>/<文件名>` 分开；
 * - 条目里的 ownerId / botId / sessionId 让上层能按会话筛选，读接口也据此拒绝跨库访问；
 * - 索引是只追加的 JSONL（与商业版一致），重复 id 以最后一行为准，便于软删除与改标题。
 *
 * 只做落盘与索引，不碰 Electron、不碰 IPC；界面刷新由 onChange 交给调用方广播。
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  copyFileSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { appendTextFileAtomic } from '../safe-file'

/** 条目 ID：与商业版一致，lib_ 前缀 + 8 位十六进制。 */
const ITEM_ID = /^lib_[0-9a-f]{8}$/
const INDEX_FILE = 'index.jsonl'
const ITEM_SUBDIR = 'items'
const MAX_TITLE = 200
const MAX_DESCRIPTION = 500
/** 单次读文件做 sha256 的缓冲区；大文件也按块读完，不整体载入内存。 */
const HASH_CHUNK = 1024 * 1024

/** 资料库里的一条文件记录。字段只保留交付与归档需要的部分。 */
export interface LibraryItem {
  id: string
  ownerId: string
  botId: string
  /** 同名文件再次交付时递增，历史版本仍可读取。 */
  version: number
  /** 磁盘上的原始文件名。 */
  name: string
  /** 用户看到的标题，默认等于文件名。 */
  title: string
  mimeType: string
  /** 图片/音视频归为 media，其余是普通文件；供界面选预览方式。 */
  kind: 'media' | 'file'
  size: number
  sha256: string
  /** 谁交付的：Main Bot、任务角色，或用户主动添加。 */
  source: 'main' | 'task' | 'user'
  sessionId?: string
  taskId?: string
  description?: string
  /** 归档日期（本地时区 YYYY-MM-DD），按它做日期列表。 */
  date: string
  createdAt: string
  deletedAt?: string
  /** Obsidian 笔记引用：只记索引不复制，打开时回到 Vault 原文。 */
  vaultRef?: LibraryVaultRef
}

/** 笔记引用绑定授权时的 Vault 身份；Vault 切换或重新授权后旧引用失效。 */
export interface LibraryVaultRef {
  vaultId: string
  configuredAt: number
  relativePath: string
}

interface LibraryInputBase {
  ownerId: string
  botId: string
  source: LibraryItem['source']
  sessionId?: string
  taskId?: string
  title?: string
  description?: string
}

export interface LibraryAttachInput extends LibraryInputBase {
  srcPath: string
}

/** 直接以文本内容入库（画布）或只登记笔记引用（vaultRef）。 */
export interface LibraryContentInput extends LibraryInputBase {
  name: string
  mimeType: string
  content: string
  vaultRef?: LibraryVaultRef
}

/** 读回入库的文本；revision 是内容的 sha256，供乐观锁比对。 */
export interface LibraryText {
  item: LibraryItem
  content: string
  revision: string
}

export interface LibraryListQuery {
  /** 只看这一天归档的条目。 */
  date?: string
  /** 只列某个会话交付的条目。 */
  sessionId?: string
  /** 连软删除的条目一起返回，默认 false。 */
  includeDeleted?: boolean
}

/** 资料库的最小接口：工具层只依赖 attach，测试可以注入假实现。 */
export interface BotLibraryStore {
  attach(input: LibraryAttachInput): LibraryItem
  storeContent(input: LibraryContentInput): LibraryItem
  /** 读库内文本条目；笔记引用不在这里读，要回到 Vault。 */
  readText(ownerId: string, botId: string, itemId: string, maxBytes: number): LibraryText
  get(ownerId: string, botId: string, itemId: string): LibraryItem | undefined
  list(ownerId: string, botId: string, query?: LibraryListQuery): LibraryItem[]
  /** 条目的绝对路径；已删除或路径含链接时拒绝。 */
  itemPath(ownerId: string, botId: string, item: LibraryItem): string
  /** 软删除：只写 deletedAt，不动磁盘文件。 */
  remove(ownerId: string, botId: string, itemId: string): boolean
  /** 未删除条目的总大小。 */
  totalSize(ownerId: string, botId: string): number
}

export interface LibraryStoreOptions {
  /** 索引变化后通知界面；失败不影响落盘。 */
  onChange?: (ownerId: string, botId: string) => void
  /** 测试注入时钟，控制归档日期。 */
  now?: () => Date
  /** 把笔记引用解析成 Vault 内的绝对路径；身份不匹配时应抛错。未注入时笔记引用没有本地路径。 */
  resolveVaultPath?: (ref: LibraryVaultRef) => string
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
  md: 'text/markdown',
  markdown: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  excalidraw: 'application/vnd.excalidraw+json',
  zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function guessMime(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return EXT_MIME[ext] ?? 'application/octet-stream'
}

function kindOf(mimeType: string): LibraryItem['kind'] {
  return mimeType.startsWith('image/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/')
    ? 'media'
    : 'file'
}

/** 归档日期用本地时区，用户看到的「今天」与系统一致。 */
function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function newLibraryId(): string {
  return `lib_${randomBytes(4).toString('hex')}`
}

/** 路径里的每一段都不允许分隔符、隐藏目录或相对路径。 */
function assertName(name: string): void {
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw new Error('无效的文件名。')
}

/**
 * 拼接并校验库内路径：每一段都 lstat，禁止符号链接、硬链接和非普通文件，
 * 再与 realpath 结果比对，防止目录被重定向到库外。
 */
function boundedPath(root: string, parts: string[], creating = false): string {
  if (!parts.length) throw new Error('无效的文件路径。')
  for (const part of parts) assertName(part)
  let current = resolve(root)
  const rootInfo = lstatSync(current, { throwIfNoEntry: false })
  if (!rootInfo || !rootInfo.isDirectory()) throw new Error('资料库目录不可用。')
  const canonical = realpathSync(current)
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (!info && creating) continue
    if (!info || info.isSymbolicLink()
      || (index === parts.length - 1 ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) {
      throw new Error('文件不存在，或路径含链接、非常规文件。')
    }
    if (realpathSync(current) !== join(canonical, ...parts.slice(0, index + 1))) throw new Error('目录重定向。')
  }
  return current
}

/** 分块读取做 sha256，避免把大文件整个读进内存。 */
function sha256File(filePath: string): string {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(HASH_CHUNK)
  const fd = openSync(filePath, 'r')
  try {
    let bytesRead = 0
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

/** 卡片上展示的 URI；渲染层后续按这个地址取文件。 */
export function libraryItemUri(item: Pick<LibraryItem, 'ownerId' | 'botId' | 'id'>): string {
  return `proma-bot://library/${item.ownerId}/${item.botId}/${item.id}`
}

export function createLibraryStore(
  libraryRoot: (ownerId: string, botId: string) => string,
  options: LibraryStoreOptions = {},
): BotLibraryStore {
  const now = options.now ?? (() => new Date())

  function rootOf(ownerId: string, botId: string): string {
    if (!ownerId || !botId) throw new Error('缺少账号或 Bot 标识。')
    return libraryRoot(ownerId, botId)
  }

  function indexPath(ownerId: string, botId: string): string {
    const path = join(rootOf(ownerId, botId), INDEX_FILE)
    const info = lstatSync(path, { throwIfNoEntry: false })
    // 索引只能是普通文件，且不能是硬链接，避免有人用链接把写入引到别处。
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('资料库索引不可用。')
    return path
  }

  function itemDir(ownerId: string, botId: string, itemId: string, version: number, name: string): string {
    return join(rootOf(ownerId, botId), ITEM_SUBDIR, itemId, `v${version}`, name)
  }

  /** 读索引：同一 id 以最后一行为准；坏行跳过，不让一条脏数据拖垮整库。 */
  function allItems(ownerId: string, botId: string): LibraryItem[] {
    const path = indexPath(ownerId, botId)
    if (!existsSync(path)) return []
    const entries = new Map<string, LibraryItem>()
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line) continue
      try {
        const record = JSON.parse(line) as LibraryItem
        if (typeof record.id === 'string' && record.id) entries.set(record.id, record)
      } catch {
        // 截断或半行写入：忽略这一行，其余条目照常可用。
      }
    }
    return Array.from(entries.values())
  }

  function append(ownerId: string, botId: string, items: LibraryItem[]): void {
    appendTextFileAtomic(indexPath(ownerId, botId), items.map((item) => `${JSON.stringify(item)}\n`).join(''))
  }

  function getItem(ownerId: string, botId: string, itemId: string): LibraryItem | undefined {
    if (!ITEM_ID.test(itemId)) return undefined
    return allItems(ownerId, botId).find((item) => item.id === itemId)
  }

  function available(ownerId: string, botId: string, item: LibraryItem | undefined): LibraryItem {
    if (!item || item.ownerId !== ownerId || item.botId !== botId || item.deletedAt) throw new Error('文件不可用。')
    return item
  }

  function notify(ownerId: string, botId: string): void {
    try {
      options.onChange?.(ownerId, botId)
    } catch (error) {
      console.warn('[Proma Bot] 资料库已更新，通知失败', error)
    }
  }

  /** 条目的绝对路径：库内文件逐段校验，笔记引用交给 Vault 解析并核对身份。 */
  function pathOf(ownerId: string, botId: string, item: LibraryItem): string {
    const record = available(ownerId, botId, item)
    if (!ITEM_ID.test(record.id) || !Number.isSafeInteger(record.version) || record.version < 1) {
      throw new Error('无效的资料库条目。')
    }
    if (record.vaultRef) {
      if (!options.resolveVaultPath) throw new Error('Vault 不可用，无法打开笔记引用。')
      return options.resolveVaultPath(record.vaultRef)
    }
    return boundedPath(rootOf(ownerId, botId), [ITEM_SUBDIR, record.id, `v${record.version}`, record.name])
  }

  /** 校验标题与说明并分配版本号：同一标题的未删除条目越多，版本越高。 */
  function prepare(input: LibraryInputBase, name: string, mimeType: string, size: number, sha256: string): LibraryItem {
    assertName(name)
    const title = input.title?.trim() || name
    if (title.length > MAX_TITLE) throw new Error(`标题不能超过 ${MAX_TITLE} 字。`)
    if (input.description !== undefined && input.description.length > MAX_DESCRIPTION) {
      throw new Error(`说明不能超过 ${MAX_DESCRIPTION} 字。`)
    }
    const existing = allItems(input.ownerId, input.botId).filter((item) => item.title === title && !item.deletedAt)
    const created = now()
    return {
      id: newLibraryId(),
      ownerId: input.ownerId,
      botId: input.botId,
      version: existing.length ? Math.max(...existing.map((item) => item.version)) + 1 : 1,
      name,
      title,
      mimeType,
      kind: kindOf(mimeType),
      size,
      sha256,
      source: input.source,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      ...(input.description ? { description: input.description } : {}),
      date: localDate(created),
      createdAt: created.toISOString(),
    }
  }

  /**
   * 落盘并写索引：先独占创建 items/<id>/v<版本>/ 再写文件，最后追加索引；
   * 任一步失败都尽力回滚目录，索引里不会留下没有文件的条目。
   */
  function commit(item: LibraryItem, write: (dest: string) => void): LibraryItem {
    const { ownerId, botId } = item
    mkdirSync(rootOf(ownerId, botId), { recursive: true, mode: 0o700 })
    const dest = itemDir(ownerId, botId, item.id, item.version, item.name)
    const dir = dirname(dest)
    const parent = dirname(dir)
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    try {
      mkdirSync(dir, { mode: 0o700 })
      write(dest)
      append(ownerId, botId, [item])
    } catch (error) {
      try { unlinkSync(dest) } catch { /* 落盘失败时的尽力清理 */ }
      try { rmdirSync(dir) } catch { /* 同上 */ }
      try { rmdirSync(parent) } catch { /* 同上 */ }
      throw error
    }
    notify(ownerId, botId)
    return item
  }

  return {
    attach(input) {
      let info
      try {
        info = statSync(input.srcPath)
      } catch {
        throw new Error(`文件不存在：${input.srcPath}`)
      }
      if (!info.isFile()) throw new Error('只能添加普通文件。')
      rootOf(input.ownerId, input.botId)
      const name = basename(input.srcPath)
      assertName(name)
      const item = prepare(input, name, guessMime(name), info.size, sha256File(input.srcPath))
      return commit(item, (dest) => copyFileSync(input.srcPath, dest, constants.COPYFILE_EXCL))
    },

    storeContent(input) {
      const bytes = Buffer.from(input.content, 'utf8')
      const item: LibraryItem = {
        ...prepare(input, input.name, input.mimeType, bytes.byteLength, createHash('sha256').update(bytes).digest('hex')),
        ...(input.vaultRef ? { vaultRef: { ...input.vaultRef } } : {}),
      }
      // 笔记引用只登记索引：原文仍归 Vault 所有，资料库不复制一份。
      if (item.vaultRef) {
        mkdirSync(rootOf(item.ownerId, item.botId), { recursive: true, mode: 0o700 })
        append(item.ownerId, item.botId, [item])
        notify(item.ownerId, item.botId)
        return item
      }
      return commit(item, (dest) => writeFileSync(dest, bytes, { flag: 'wx', mode: 0o600 }))
    },

    readText(ownerId, botId, itemId, maxBytes) {
      const item = available(ownerId, botId, getItem(ownerId, botId, itemId))
      if (item.vaultRef) throw new Error('这是 Obsidian 笔记引用，请回到 Vault 读取原文。')
      const path = pathOf(ownerId, botId, item)
      if (statSync(path).size > maxBytes) throw new Error(`文件超过 ${Math.floor(maxBytes / 1024 / 1024)} MB 读取上限。`)
      const bytes = readFileSync(path)
      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        throw new Error('文件不是有效的 UTF-8 文本。')
      }
      return { item, content, revision: createHash('sha256').update(bytes).digest('hex') }
    },

    get(ownerId, botId, itemId) {
      return getItem(ownerId, botId, itemId)
    },

    list(ownerId, botId, query = {}) {
      return allItems(ownerId, botId)
        .filter((item) => (query.includeDeleted || !item.deletedAt)
          && (query.date === undefined || item.date === query.date)
          && (query.sessionId === undefined || item.sessionId === query.sessionId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
    },

    itemPath: pathOf,

    remove(ownerId, botId, itemId) {
      const item = getItem(ownerId, botId, itemId)
      if (!item || item.deletedAt) return false
      append(ownerId, botId, [{ ...item, deletedAt: now().toISOString() }])
      notify(ownerId, botId)
      return true
    },

    totalSize(ownerId, botId) {
      return allItems(ownerId, botId)
        .filter((item) => !item.deletedAt)
        .reduce((sum, item) => sum + item.size, 0)
    },
  }
}
