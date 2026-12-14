import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildChatItems } from '@proma/bot-core'
import type { BotChatRow, BotHistoryPage } from '../../../types/proma-bot'
import { BOT_CHAT_STEP, BOT_CHAT_TAIL, chatRange, createChatHistory, type HistoryMessage } from './chat-history'

const PI_SESSION_VERSION = 3

const USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }

function card(id: string, name = 'a.png') {
  return { id, name, title: name, size: 3, mimeType: 'image/png', uri: `proma-bot://library/local/bot_00000001/${id}`, date: '2026-12-13' }
}

/** 按 Pi v3 会话格式手写 JSONL：可以精确控制半行、压缩与改写。 */
class SessionFile {
  readonly path: string
  private leaf: string | null = null
  private count = 0

  constructor(readonly sessionDir: string, readonly workDir: string) {
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    this.path = join(sessionDir, '2026-12-13T00-00-00-000Z_s1.jsonl')
    writeFileSync(this.path, `${JSON.stringify({ type: 'session', version: PI_SESSION_VERSION, id: 's1', timestamp: '2026-12-13T00:00:00.000Z', cwd: workDir })}\n`)
    this.entry({ type: 'model_change', provider: 'p', modelId: 'm' })
  }

  entry(fields: Record<string, unknown>, raw = false): string {
    this.count += 1
    const id = `e${this.count}`
    const line = JSON.stringify({ id, parentId: this.leaf, timestamp: '2026-12-13T00:00:00.000Z', ...fields })
    this.leaf = id
    if (!raw) appendFileSync(this.path, `${line}\n`)
    return line
  }

  user(text: string): void {
    this.entry({ type: 'message', message: { role: 'user', content: text, timestamp: 1 } })
  }

  assistant(text: string, calls: Array<{ name: string, arguments: unknown }> = []): void {
    const content = [
      ...(text ? [{ type: 'text', text }] : []),
      ...calls.map((call, index) => ({ type: 'toolCall', id: `call_${this.count}_${index}`, name: call.name, arguments: call.arguments })),
    ]
    this.entry({
      type: 'message',
      message: { role: 'assistant', content, api: 'anthropic-messages', provider: 'p', model: 'm', usage: USAGE, stopReason: calls.length ? 'toolUse' : 'stop', timestamp: 1 },
    })
  }

  toolResult(toolName: string, details: unknown, isError = false): void {
    this.entry({
      type: 'message',
      message: { role: 'toolResult', toolCallId: 'c', toolName, content: [{ type: 'text', text: 'ok' }], details, isError, timestamp: 1 },
    })
  }

  ask(question: string, options: string[]): void {
    this.assistant('', [{ name: 'ask_user', arguments: { question, options } }])
    this.toolResult('ask_user', {})
  }
}

/** 将测试中的 Pi JSONL 消息转成整段历史读取结果。 */
function canonicalRead(source: { sessionDir: string, workDir: string }): HistoryMessage[] {
  const sessionFile = readdirSync(source.sessionDir).find((name) => name.endsWith('.jsonl'))
  if (!sessionFile) return []
  const rows: HistoryMessage[] = []
  for (const line of readFileSync(join(source.sessionDir, sessionFile), 'utf-8').split(/\r?\n/)) {
    if (!line) continue
    let entry: { type?: unknown, message?: { role?: unknown, content?: unknown } }
    try {
      entry = JSON.parse(line) as typeof entry
    } catch {
      continue
    }
    const message = entry.message
    if (entry.type !== 'message' || (message?.role !== 'user' && message?.role !== 'assistant')) continue
    const content: HistoryMessage['content'] = []
    if (typeof message.content === 'string') content.push({ type: 'text', text: message.content })
    else if (Array.isArray(message.content)) {
      for (const part of message.content as Array<{ type: string, text?: string, name?: string, arguments?: unknown }>) {
        if (part.type === 'text') content.push({ type: 'text', text: part.text })
        else if (part.type === 'toolCall') content.push({ type: 'toolCall', name: part.name, arguments: part.arguments })
      }
    }
    rows.push({ role: message.role, content })
  }
  return rows
}

interface Fixture {
  file: SessionFile
  history: ReturnType<typeof createChatHistory>
  canonicalCalls: number
  latest: () => Promise<BotHistoryPage>
  older: (id: string) => Promise<BotHistoryPage>
  cleanup: () => void
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'proma-history-'))
  const file = new SessionFile(join(root, 'sessions'), join(root, 'work'))
  const state = { canonicalCalls: 0 }
  const history = createChatHistory({
    sessionVersion: PI_SESSION_VERSION,
    readMessages: async (source) => {
      state.canonicalCalls += 1
      return canonicalRead(source)
    },
  })
  const source = { sessionDir: file.sessionDir, workDir: file.workDir }
  return {
    file,
    history,
    get canonicalCalls() { return state.canonicalCalls },
    latest: () => history.read(source, { kind: 'latest' }),
    older: (id) => history.read(source, { kind: 'older', id }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

const ids = (rows: BotChatRow[]) => rows.map((row) => row.id)

describe('Bot 对话分页：首页与翻页', () => {
  test('Given 250 条消息 When 打开对话 Then 只给最近 100 行并报告总数', async () => {
    const f = fixture()
    try {
      for (let i = 1; i <= 125; i++) {
        f.file.user(`问题 ${i}`)
        f.file.assistant(`回答 ${i}`)
      }
      const page = await f.latest()
      expect(page.total).toBe(250)
      expect(page.end).toBe(250)
      expect(page.start).toBe(250 - BOT_CHAT_TAIL)
      expect(page.items).toHaveLength(BOT_CHAT_TAIL)
      expect(page.items.at(-1)).toEqual({ kind: 'message', id: 'msg_250', role: 'assistant', text: '回答 125' })
      expect(f.canonicalCalls).toBe(0)
    } finally {
      f.cleanup()
    }
  })

  test('Given 已在首页 When 一路向上翻 Then 每次补 40 行、到顶为空页，且拼起来与整段投影一致', async () => {
    const f = fixture()
    try {
      for (let i = 1; i <= 75; i++) {
        f.file.user(`问题 ${i}`)
        f.file.assistant(`回答 ${i}`)
      }
      const first = await f.latest()
      const rows = [...first.items]
      let page = first
      while (page.start > 0) {
        page = await f.older(rows[0]!.id)
        expect(page.generation).toBe(first.generation)
        expect(page.end).toBe(page.start + page.items.length)
        expect(page.items.length).toBeLessThanOrEqual(BOT_CHAT_STEP)
        rows.unshift(...page.items)
      }
      expect(page.start).toBe(0)
      expect(rows).toEqual(buildChatItems(canonicalRead({ sessionDir: f.file.sessionDir, workDir: f.file.workDir })))
      const top = await f.older(rows[0]!.id)
      expect(top).toMatchObject({ start: 0, end: 0, items: [] })
    } finally {
      f.cleanup()
    }
  })

  test('Given 未知 id When 向上翻 Then 退回最近一页', async () => {
    const f = fixture()
    try {
      f.file.user('a')
      f.file.assistant('b')
      const page = await f.older('msg_999')
      expect(ids(page.items)).toEqual(['msg_1', 'msg_2'])
    } finally {
      f.cleanup()
    }
  })

  test('Given 页边界落在同一条消息的正文与问题卡之间 When 切页 Then 不拆开', () => {
    const rows = ['msg_1', 'msg_2', 'msg_3', 'msg_3:ask', 'msg_4']
    expect(chatRange(rows, { kind: 'older', id: 'msg_3:ask' })).toEqual({ start: 0, end: 2 })
    // 共 BOT_CHAT_TAIL + 2 行时，朴素起点正好落在 msg_2 与 msg_2:ask 之间。
    const rest = Array.from({ length: BOT_CHAT_TAIL - 1 }, (_, i) => `msg_${i + 3}`)
    const withSplit = ['msg_1', 'msg_2', 'msg_2:ask', ...rest]
    expect(withSplit.length - BOT_CHAT_TAIL).toBe(2)
    expect(withSplit[1]!.split(':')[0]).toBe(withSplit[2]!.split(':')[0])
    const { start } = chatRange(withSplit, { kind: 'latest' })
    expect(withSplit[start]).toBe('msg_2')
    expect(start).toBe(1)
  })
})

describe('Bot 对话分页：内容投影', () => {
  test('Given 隐藏轮次、问题卡与选项回答 When 读取 Then 与 buildChatItems 整段投影逐行一致', async () => {
    const f = fixture()
    try {
      f.file.user('<proma-hidden-turn>你刚被创建')
      f.file.ask('想让我做什么？', ['写周报', '查资料'])
      f.file.user('写周报')
      f.file.assistant('好的')
      f.file.ask('要几段？', ['两段', '三段'])
      f.file.user('四段吧')
      f.file.assistant('收到')
      const page = await f.latest()
      expect(page.items).toEqual(buildChatItems(canonicalRead({ sessionDir: f.file.sessionDir, workDir: f.file.workDir })))
      expect(page.items.find((row) => row.id === 'msg_2:ask')).toMatchObject({ kind: 'ask', answer: '写周报' })
    } finally {
      f.cleanup()
    }
  })

  test('Given 工具交付了文件 When 读取 Then 在那条助手消息后出现卡片行，出错或非交付工具忽略', async () => {
    const f = fixture()
    try {
      f.file.user('画张图')
      f.file.assistant('', [{ name: 'generate_image', arguments: { prompt: 'x' } }])
      f.file.toolResult('generate_image', { libraryItems: [card('lib_00000001')] })
      f.file.toolResult('attach_file', { libraryItems: [card('lib_00000002', 'b.md')] })
      f.file.toolResult('attach_file', { libraryItems: [card('lib_00000003')] }, true)
      f.file.toolResult('WebSearch', { libraryItems: [card('lib_00000004')] })
      f.file.toolResult('attach_file', { libraryItems: [{ id: '../evil', name: 'x' }] })
      f.file.assistant('图好了')
      const page = await f.latest()
      expect(ids(page.items)).toEqual(['msg_1', 'msg_2:files', 'msg_3'])
      expect(page.items[1]).toEqual({ kind: 'files', id: 'msg_2:files', items: [card('lib_00000001'), card('lib_00000002', 'b.md')] })
    } finally {
      f.cleanup()
    }
  })
})

describe('Bot 对话分页：索引增量与失效', () => {
  test('Given 已读过一次 When 继续追加消息 Then 增量扩展、代号不变、早先行 id 不变', async () => {
    const f = fixture()
    try {
      f.file.user('a')
      f.file.assistant('b')
      const before = await f.latest()
      f.file.user('c')
      f.file.assistant('d')
      const after = await f.latest()
      expect(after.generation).toBe(before.generation)
      expect(ids(after.items)).toEqual(['msg_1', 'msg_2', 'msg_3', 'msg_4'])
      expect(f.canonicalCalls).toBe(0)
    } finally {
      f.cleanup()
    }
  })

  test('Given 早先的问题卡被回答 When 再读 Then 换代，界面会整体替换旧页', async () => {
    const f = fixture()
    try {
      f.file.ask('选哪个？', ['甲', '乙'])
      const before = await f.latest()
      f.file.user('甲')
      const after = await f.latest()
      expect(after.generation).not.toBe(before.generation)
      expect(after.items).toEqual([{ kind: 'ask', id: 'msg_1:ask', question: '选哪个？', options: ['甲', '乙'], answer: '甲' }])
    } finally {
      f.cleanup()
    }
  })

  test('Given 末尾半行还没写完 When 读取 Then 先忽略，写完后再出现', async () => {
    const f = fixture()
    try {
      f.file.user('a')
      const line = f.file.entry({ type: 'message', message: { role: 'user', content: '写了一半', timestamp: 1 } }, true)
      appendFileSync(f.file.path, line.slice(0, 20))
      expect(ids((await f.latest()).items)).toEqual(['msg_1'])
      appendFileSync(f.file.path, `${line.slice(20)}\n`)
      expect(ids((await f.latest()).items)).toEqual(['msg_1', 'msg_2'])
      expect(f.canonicalCalls).toBe(0)
    } finally {
      f.cleanup()
    }
  })

  test('Given 会话被压缩 When 读取 Then 退回整段读取', async () => {
    const f = fixture()
    try {
      f.file.user('a')
      f.file.assistant('b')
      f.file.entry({ type: 'compaction', summary: '摘要', firstKeptEntryId: 'e3', tokensBefore: 10 })
      await f.latest()
      expect(f.canonicalCalls).toBe(1)
    } finally {
      f.cleanup()
    }
  })

  test('Given 退回整段读取 When 内容没变再读 Then 代号稳定，内容一变代号随之变化', async () => {
    const f = fixture()
    try {
      f.file.user('a')
      f.file.assistant('b')
      f.file.entry({ type: 'compaction', summary: '摘要', firstKeptEntryId: 'e3', tokensBefore: 10 })
      const first = await f.latest()
      const again = await f.latest()
      expect(again.generation).toBe(first.generation)
      f.file.user('后来的消息')
      expect((await f.latest()).generation).not.toBe(first.generation)
    } finally {
      f.cleanup()
    }
  })

  test('Given 文件被改写变短 When 再读 Then 重建索引并换代', async () => {
    const f = fixture()
    try {
      f.file.user('a')
      f.file.assistant('b')
      f.file.user('c')
      const before = await f.latest()
      const fresh = new SessionFile(f.file.sessionDir, f.file.workDir)
      fresh.user('重来')
      const after = await f.latest()
      expect(after.generation).not.toBe(before.generation)
      expect(ids(after.items)).toEqual(['msg_1'])
      expect(readdirSync(f.file.sessionDir)).toHaveLength(1)
    } finally {
      f.cleanup()
    }
  })

  test('Given 会话目录有两个文件或还不存在 When 读取 Then 交给整段读取', async () => {
    const f = fixture()
    try {
      f.file.user('a')
      writeFileSync(join(f.file.sessionDir, 'other.jsonl'), '')
      await f.latest()
      expect(f.canonicalCalls).toBe(1)
      const empty = createChatHistory({ sessionVersion: PI_SESSION_VERSION, readMessages: async () => [] })
      const page = await empty.read({ sessionDir: join(f.file.sessionDir, 'missing'), workDir: f.file.workDir }, { kind: 'latest' })
      expect(page).toMatchObject({ start: 0, end: 0, total: 0, items: [] })
    } finally {
      f.cleanup()
    }
  })
})
