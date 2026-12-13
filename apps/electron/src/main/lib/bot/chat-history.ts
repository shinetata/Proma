/**
 * Bot 对话的分页读取
 *
 * 首屏只要最近一页，向上翻页再补更早的消息。做法与商业版一致：
 * - 顺着 Pi 会话 JSONL 建一份「行 → 字节位置」的索引，文件只追加时增量扩展；
 * - 取页时只重新读这一页涉及的那几行，按 buildChatItems 的规则投影成界面条目；
 * - 行 id 与 buildChatItems(全部消息) 完全一致（msg_<序号>、:ask），通知跳转不受影响；
 * - 工具结果里的 details.libraryItems 投影成交付卡片行 `msg_<序号>:files`。
 *
 * 遇到压缩、分支、注入消息、版本不符或多个会话文件这类「非线性」历史，
 * 退回整段读取（readMessages + buildChatItems）后再切页，保证内容与原先一致。
 */

import { createHash, randomUUID } from 'node:crypto'
import { open, readdir, stat, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { buildChatItems, type ChatAskItem, type ChatItem } from '@proma/bot-core'
import type { BotChatRow, BotHistoryPage, BotHistoryRequest, BotLibraryCard } from '../../../types/proma-bot'
import { LIBRARY_TOOL_NAMES } from './tools/attach-file'
import { DOCUMENT_TOOL_NAMES } from './tools/bot-documents'
import { IMAGE_TOOL_NAMES } from './tools/generate-image'

/** 首屏行数。 */
export const BOT_CHAT_TAIL = 100
/** 每次向上翻页补的行数。 */
export const BOT_CHAT_STEP = 40

/** 会产出交付卡片的工具；其他工具的 details 不进对话。 */
const CARD_TOOLS = new Set<string>([...LIBRARY_TOOL_NAMES, ...DOCUMENT_TOOL_NAMES, ...IMAGE_TOOL_NAMES])
/** 不参与对话投影、可以安全跳过的条目类型。 */
const PASSIVE_ENTRIES = new Set(['model_change', 'thinking_level_change', 'usage', 'custom', 'label', 'session_info'])
const MAX_HEADER_BYTES = 1024 * 1024
const MAX_CARDS_PER_RESULT = 20

/** 与 pi-session 的 PiHistoryMessage 同形；这里独立声明，避免分页读取依赖会话运行时。 */
export interface HistoryMessage {
  role: 'user' | 'assistant'
  content: Array<{ type: 'text' | 'toolCall', text?: string, name?: string, arguments?: unknown }>
}

export interface ChatHistorySource {
  sessionDir: string
  workDir: string
}

export interface ChatHistoryDeps {
  /** 整段读取（非线性历史的退路），生产环境是 pi-session 的 readSessionMessages。 */
  readMessages(source: ChatHistorySource): Promise<HistoryMessage[]>
  /** 当前 Pi 会话格式版本；版本不同的文件交给 SessionManager 迁移，不在这里解析。省略时取 SDK 的 CURRENT_SESSION_VERSION。 */
  sessionVersion?: number
  /** 最多缓存几个会话的索引。 */
  maxIndexes?: number
}

export interface ChatHistory {
  read(source: ChatHistorySource, request: BotHistoryRequest): Promise<BotHistoryPage>
  /** Bot 被删除或会话目录被重建时丢掉缓存。 */
  forget(sessionDir: string): void
}

interface Loc {
  offset: number
  size: number
}

interface RowRef {
  id: string
  /** 消息行与问题卡是一条消息；卡片行可能汇总同一条助手消息的多次工具结果。 */
  locs: Loc[]
  /** 问题卡的回答：回答那条用户消息可能远在本页之外，索引里记住文字。 */
  answer?: string
}

/** 历史不是简单的线性追加，交给整段读取。 */
class NonLinearHistory extends Error {}

/** 同一条消息拆出的多行（正文、问题卡、卡片）不能被分到两页。 */
function splitsMessage(ids: string[], at: number): boolean {
  return at > 0 && at < ids.length && ids[at - 1]!.split(':', 1)[0] === ids[at]!.split(':', 1)[0]
}

/**
 * 计算一页的范围。latest 取最后 BOT_CHAT_TAIL 行；older 取 id 之前的 BOT_CHAT_STEP 行。
 * 找不到 id 时按 latest 处理，界面会因 generation 或位置不连续而整体替换。
 */
export function chatRange(ids: string[], request: BotHistoryRequest): { start: number, end: number } {
  const index = request.kind === 'older' ? ids.indexOf(request.id) : -1
  if (index < 0) {
    let start = Math.max(0, ids.length - BOT_CHAT_TAIL)
    while (splitsMessage(ids, start)) start--
    return { start, end: ids.length }
  }
  let end = index
  while (splitsMessage(ids, end)) end--
  let start = Math.max(0, end - BOT_CHAT_STEP)
  while (splitsMessage(ids, start)) start--
  return { start, end }
}

/** 与 pi-session 的 toHistoryMessages 一致：只取文本与工具调用。 */
function toHistory(message: { role: string, content: unknown }): HistoryMessage {
  const parts: HistoryMessage['content'] = []
  if (typeof message.content === 'string') parts.push({ type: 'text', text: message.content })
  else if (Array.isArray(message.content)) {
    for (const part of message.content as Array<{ type: string, text?: string, name?: string, arguments?: unknown }>) {
      if (part.type === 'text') parts.push({ type: 'text', text: part.text })
      else if (part.type === 'toolCall') parts.push({ type: 'toolCall', name: part.name, arguments: part.arguments })
    }
  }
  return { role: message.role as HistoryMessage['role'], content: parts }
}

/** 单条消息按全局序号投影：复用 buildChatItems，再把 msg_1 改写成真实序号。 */
function project(message: HistoryMessage, ordinal: number): ChatItem[] {
  const id = `msg_${ordinal}`
  return buildChatItems([message]).map((item) => ({ ...item, id: item.id.replace(/^msg_1(?=$|:)/, id) }))
}

function isCard(value: unknown): value is BotLibraryCard {
  if (!value || typeof value !== 'object') return false
  const card = value as Record<string, unknown>
  return typeof card.id === 'string' && /^lib_[0-9a-f]{8}$/.test(card.id)
    && typeof card.name === 'string' && card.name.length > 0 && card.name.length <= 255
    && typeof card.title === 'string' && card.title.length <= 255
    && typeof card.size === 'number' && Number.isSafeInteger(card.size) && card.size >= 0
    && typeof card.mimeType === 'string' && card.mimeType.length <= 255
    && typeof card.uri === 'string' && card.uri.startsWith('proma-bot://library/')
    && typeof card.date === 'string' && card.date.length <= 32
}

/** 工具结果里的交付卡片；出错的调用、非交付工具、形状不对的条目都忽略。 */
function cardsOf(message: Record<string, unknown>): BotLibraryCard[] {
  if (message.role !== 'toolResult' || message.isError === true || !CARD_TOOLS.has(String(message.toolName))) return []
  const list = (message.details as { libraryItems?: unknown } | undefined)?.libraryItems
  if (!Array.isArray(list)) return []
  return list.slice(0, MAX_CARDS_PER_RESULT).filter(isCard).map((card) => ({
    id: card.id, name: card.name, title: card.title, size: card.size, mimeType: card.mimeType, uri: card.uri, date: card.date,
  }))
}

interface ParsedEntry {
  type?: string
  id?: string
  parentId?: string | null
  message?: Record<string, unknown> & { role?: string, content?: unknown }
}

/** 一个会话文件的行索引。只追加时增量扩展；任何不认识的变化都触发重建。 */
class HistoryIndex {
  generation = randomUUID()
  ids: string[] = []
  refs: RowRef[] = []
  /** 已扫描到的字节数，只算到最后一个完整换行。 */
  size = 0
  stamp = ''
  private leaf: string | null = null
  private seen = new Set<string>()
  /** user/assistant 消息的累计序号，与 buildChatItems 的 msg_<n> 对齐。 */
  private ordinal = 0
  private lastAssistant = 0
  /** 等待回答的问题卡：下一条可见的用户消息就是回答。 */
  private pending?: { ref: RowRef, options: string[] }

  constructor(readonly identity: string) {}

  append(entry: ParsedEntry, loc: Loc): void {
    if (!entry.id || this.seen.has(entry.id) || (entry.parentId ?? null) !== this.leaf) throw new NonLinearHistory()
    this.seen.add(entry.id)
    this.leaf = entry.id
    if (entry.type !== 'message') {
      if (!entry.type || !PASSIVE_ENTRIES.has(entry.type)) throw new NonLinearHistory()
      return
    }
    const message = entry.message
    if (!message || message.content == null) throw new NonLinearHistory()

    if (message.role === 'toolResult') {
      const cards = cardsOf(message)
      if (!cards.length || !this.lastAssistant) return
      const id = `msg_${this.lastAssistant}:files`
      const last = this.refs.at(-1)
      if (last?.id === id) last.locs.push(loc)
      else this.push({ id, locs: [loc] })
      return
    }
    if (message.role !== 'user' && message.role !== 'assistant') return

    this.ordinal += 1
    if (message.role === 'assistant') this.lastAssistant = this.ordinal
    const items = project(toHistory(message as { role: string, content: unknown }), this.ordinal)
    for (const item of items) {
      if (item.kind === 'ask') {
        const ref: RowRef = { id: item.id, locs: [loc] }
        this.push(ref)
        this.pending = { ref, options: item.options }
        continue
      }
      // 与 buildChatItems 相同：可见的用户消息先回答待答问题，选项原文不再单独成行。
      if (item.role === 'user' && this.pending) {
        const asked = this.pending
        this.pending = undefined
        asked.ref.answer = item.text
        // 早先的问题卡内容变了：换代，界面把已加载的旧页整体换掉，免得留下仍可点的旧选项。
        this.generation = randomUUID()
        if (asked.options.includes(item.text)) continue
      }
      this.push({ id: item.id, locs: [loc] })
    }
  }

  private push(ref: RowRef): void {
    this.ids.push(ref.id)
    this.refs.push(ref)
  }

  /** 只读本页涉及的行；同一条消息拆出的多行只读一次。 */
  async page(file: FileHandle, request: BotHistoryRequest): Promise<BotHistoryPage> {
    const { start, end } = chatRange(this.ids, request)
    const cache = new Map<number, Record<string, unknown>>()
    const load = async (loc: Loc): Promise<Record<string, unknown>> => {
      const hit = cache.get(loc.offset)
      if (hit) return hit
      const message = (await readEntry(file, loc)).message
      if (!message) throw new NonLinearHistory()
      cache.set(loc.offset, message)
      return message
    }
    const items: BotChatRow[] = []
    for (const ref of this.refs.slice(start, end)) {
      if (ref.id.endsWith(':files')) {
        const cards: BotLibraryCard[] = []
        for (const loc of ref.locs) cards.push(...cardsOf(await load(loc)))
        items.push({ kind: 'files', id: ref.id, items: cards })
        continue
      }
      const message = await load(ref.locs[0]!)
      const ordinal = Number(ref.id.slice(4).split(':', 1)[0])
      const item = project(toHistory(message as { role: string, content: unknown }), ordinal).find((row) => row.id === ref.id)
      if (!item) throw new NonLinearHistory()
      items.push(item.kind === 'ask' && ref.answer !== undefined ? { ...item, answer: ref.answer } as ChatAskItem : item)
    }
    return { start, end, total: this.ids.length, generation: this.generation, items }
  }
}

async function readEntry(file: FileHandle, loc: Loc): Promise<ParsedEntry> {
  const bytes = Buffer.allocUnsafe(loc.size)
  let offset = 0
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, loc.offset + offset)
    if (!bytesRead) throw new NonLinearHistory()
    offset += bytesRead
  }
  return JSON.parse(bytes.toString('utf8')) as ParsedEntry
}

/**
 * 从 index.size 读到文件末尾，逐行喂给索引。
 * 末尾没有换行的半行是写入方还没写完，留到下次再读。
 */
async function extend(index: HistoryIndex, file: FileHandle, size: number, workDir: string, version: number): Promise<void> {
  if (size <= index.size) return
  let offset = index.size
  let pending: Buffer[] = []
  const input = file.createReadStream({ start: index.size, end: size - 1, autoClose: false })
  for await (const chunk of input as AsyncIterable<Buffer>) {
    let pos = 0
    for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, pos)) {
      const tail = chunk.subarray(pos, nl)
      const line = pending.length ? Buffer.concat([...pending, tail]) : tail
      pending = []
      if (offset === 0) {
        const header = JSON.parse(line.toString('utf8')) as { type?: string, version?: number, id?: string, cwd?: string }
        if (line.length > MAX_HEADER_BYTES || header.type !== 'session' || header.version !== version
          || typeof header.id !== 'string' || !header.id || typeof header.cwd !== 'string' || resolve(header.cwd) !== resolve(workDir)) {
          throw new NonLinearHistory()
        }
      } else if (line.length) {
        index.append(JSON.parse(line.toString('utf8')) as ParsedEntry, { offset, size: line.length })
      }
      offset += line.length + 1
      pos = nl + 1
    }
    if (pos < chunk.length) pending.push(chunk.subarray(pos))
  }
  index.size = offset
}

async function currentSessionVersion(): Promise<number> {
  return (await import('@earendil-works/pi-coding-agent')).CURRENT_SESSION_VERSION
}

export function createChatHistory(deps: ChatHistoryDeps): ChatHistory {
  const indexes = new Map<string, HistoryIndex>()
  const maxIndexes = deps.maxIndexes ?? 8
  let queue: Promise<unknown> = Promise.resolve()

  /** 整段读取：内容与原先的快照完全一致，再按同样的规则切页。 */
  async function canonical(source: ChatHistorySource, request: BotHistoryRequest): Promise<BotHistoryPage> {
    const rows: BotChatRow[] = buildChatItems(await deps.readMessages(source))
    const { start, end } = chatRange(rows.map((row) => row.id), request)
    // 整段读取没有增量索引，代号取全部内容的摘要：内容没变代号就不变，向上翻页才接得上；
    // 内容一变（新消息、压缩）代号随之变化，界面整体换成新页。
    const generation = createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 32)
    return { start, end, total: rows.length, generation, items: rows.slice(start, end) }
  }

  async function load(source: ChatHistorySource, request: BotHistoryRequest): Promise<BotHistoryPage> {
    const key = source.sessionDir
    try {
      const files = (await readdir(key)).filter((name) => name.endsWith('.jsonl'))
      if (files.length !== 1) throw new NonLinearHistory()
      const path = join(key, files[0]!)
      const file = await open(path, 'r')
      try {
        const info = await file.stat({ bigint: true })
        if (!info.isFile() || !info.size) throw new NonLinearHistory()
        const identity = `${path}:${info.dev}:${info.ino}:${info.birthtimeNs}`
        const stamp = String(info.mtimeNs)
        const size = Number(info.size)
        let index = indexes.get(key)
        // 换了文件、文件变短，或同样大小却被改写过：索引作废，从头建。
        if (!index || index.identity !== identity || size < index.size || (size === index.size && stamp !== index.stamp)) {
          index = new HistoryIndex(identity)
        }
        await extend(index, file, size, source.workDir, deps.sessionVersion ?? await currentSessionVersion())
        index.stamp = stamp
        const page = await index.page(file, request)
        // 读的过程中文件被替换：这次结果不可信，丢掉索引，按整段读取。
        const after = await stat(path, { bigint: true })
        if (after.ino !== info.ino || after.size < info.size) throw new NonLinearHistory()
        indexes.delete(key)
        indexes.set(key, index)
        while (indexes.size > maxIndexes) indexes.delete(indexes.keys().next().value as string)
        return page
      } finally {
        await file.close()
      }
    } catch (error) {
      indexes.delete(key)
      if (error instanceof NonLinearHistory || error instanceof SyntaxError) return canonical(source, request)
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return canonical(source, request)
      throw error
    }
  }

  return {
    read(source, request) {
      // 同一进程内串行：索引是可变状态，不能两次读取交错扩展。
      const result = queue.then(() => load(source, request))
      queue = result.catch(() => undefined)
      return result
    },
    forget(sessionDir) {
      indexes.delete(sessionDir)
    },
  }
}
