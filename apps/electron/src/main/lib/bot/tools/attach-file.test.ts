import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LibraryAttachInput, LibraryItem } from '../library-store'
import { createLibraryTools, LIBRARY_TOOL_NAMES, type BotLibraryAccess, type BotLibraryHost } from './attach-file'

interface FakeState {
  calls: LibraryAttachInput[]
  access: BotLibraryAccess
}

function attachInput(input: LibraryAttachInput): LibraryItem {
  return {
    id: 'lib_deadbeef',
    ownerId: input.ownerId,
    botId: input.botId,
    version: 1,
    name: 'report.md',
    title: input.title ?? 'report.md',
    mimeType: 'text/markdown',
    kind: 'file',
    size: 3,
    sha256: '0'.repeat(64),
    source: input.source,
    date: '2026-12-13',
    createdAt: '2026-12-13T10:00:00.000Z',
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input.description === undefined ? {} : { description: input.description }),
  }
}

function fakeHost(dirs: string[], access: BotLibraryAccess = { enabled: true }): { host: BotLibraryHost, state: FakeState } {
  const state: FakeState = { calls: [], access }
  return {
    state,
    host: {
      ownerId: 'local',
      botId: 'bot_00000001',
      source: 'main',
      sessionId: 'main',
      allowedDirs: () => dirs,
      settings: () => state.access,
      store: {
        attach: (input) => {
          state.calls.push(input)
          return attachInput(input)
        },
      },
    },
  }
}

function workspace(): { root: string, workDir: string, cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'proma-attach-'))
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  return { root, workDir, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

interface CallableTool {
  execute(id: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{
    content: Array<{ text: string }>
    details: { libraryItems?: Array<Record<string, unknown>> }
  }>
}

type Tool = ReturnType<typeof createLibraryTools>[number]

async function run(target: Tool, args: Record<string, unknown>): Promise<{
  body: Record<string, unknown>
  details: { libraryItems?: Array<Record<string, unknown>> }
}> {
  const output = await (target as unknown as CallableTool).execute('call-1', args, new AbortController().signal)
  return { body: JSON.parse(output.content[0]!.text) as Record<string, unknown>, details: output.details }
}

describe('Bot 交付文件工具', () => {
  test('Given 开关关闭 When 生成工具 Then 不注册', () => {
    const { host } = fakeHost([], { enabled: false })
    expect(createLibraryTools(host)).toEqual([])
  })

  test('Given 工作目录内的相对路径 When 交付 Then 入库并返回卡片元数据', async () => {
    const f = workspace()
    try {
      mkdirSync(join(f.workDir, 'out'))
      writeFileSync(join(f.workDir, 'out', 'report.md'), 'abc')
      const { host, state } = fakeHost([f.workDir])
      const tool = createLibraryTools(host)[0]!

      expect(tool.name).toBe(LIBRARY_TOOL_NAMES[0])
      const { body, details } = await run(tool, { path: 'out/report.md' })

      const items = body.items as Array<Record<string, unknown>>
      expect(items).toHaveLength(1)
      expect(items[0]).toEqual({
        id: 'lib_deadbeef',
        name: 'report.md',
        title: 'report.md',
        size: 3,
        mimeType: 'text/markdown',
        uri: 'proma-bot://library/local/bot_00000001/lib_deadbeef',
        date: '2026-12-13',
      })
      expect(details.libraryItems).toEqual(items)
      expect(state.calls[0]).toEqual({
        ownerId: 'local',
        botId: 'bot_00000001',
        srcPath: join(f.workDir, 'out', 'report.md'),
        source: 'main',
        sessionId: 'main',
        title: undefined,
        description: undefined,
      } as unknown as LibraryAttachInput)
    } finally {
      f.cleanup()
    }
  })

  test('Given 绝对路径与第二个允许目录 When 交付 Then 都能解析', async () => {
    const f = workspace()
    const second = join(f.root, 'second')
    mkdirSync(second)
    try {
      writeFileSync(join(f.workDir, 'a.md'), 'a')
      writeFileSync(join(second, 'b.md'), 'b')
      const { host, state } = fakeHost([f.workDir, second])
      const tool = createLibraryTools(host)[0]!

      await run(tool, { path: join(f.workDir, 'a.md') })
      await run(tool, { path: 'b.md' })
      expect(state.calls.map((call) => call.srcPath)).toEqual([join(f.workDir, 'a.md'), join(second, 'b.md')])
    } finally {
      f.cleanup()
    }
  })

  test('Given 标题和说明 When 交付 Then 去除空白后原样传入', async () => {
    const f = workspace()
    try {
      writeFileSync(join(f.workDir, 'a.md'), 'a')
      const { host, state } = fakeHost([f.workDir])
      await run(createLibraryTools(host)[0]!, { path: 'a.md', title: '  周报  ', description: '  本周进展  ' })
      expect(state.calls[0]!.title).toBe('周报')
      expect(state.calls[0]!.description).toBe('本周进展')
    } finally {
      f.cleanup()
    }
  })

  test('Given 空白标题 When 交付 Then 交给资料库使用默认标题', async () => {
    const f = workspace()
    try {
      writeFileSync(join(f.workDir, 'a.md'), 'a')
      const { host, state } = fakeHost([f.workDir])
      await run(createLibraryTools(host)[0]!, { path: 'a.md', title: '   ' })
      expect(state.calls[0]!.title).toBeUndefined()
    } finally {
      f.cleanup()
    }
  })

  test('Given 路径越出允许目录 When 交付 Then 拒绝且不写库', async () => {
    const f = workspace()
    try {
      writeFileSync(join(f.root, 'secret.md'), 'secret')
      mkdirSync(join(f.root, 'outside'))
      writeFileSync(join(f.root, 'outside', 'x.md'), 'x')
      const { host, state } = fakeHost([f.workDir])
      const tool = createLibraryTools(host)[0]!

      await expect(run(tool, { path: '../outside/x.md' })).rejects.toThrow('允许目录')
      await expect(run(tool, { path: join(f.root, 'outside', 'x.md') })).rejects.toThrow('允许目录')
      expect(state.calls).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 指向目录外的符号链接 When 交付 Then 拒绝', async () => {
    const f = workspace()
    try {
      const outside = join(f.root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'secret.md'), 'secret')
      symlinkSync(join(outside, 'secret.md'), join(f.workDir, 'link.md'))
      const { host, state } = fakeHost([f.workDir])
      await expect(run(createLibraryTools(host)[0]!, { path: 'link.md' })).rejects.toThrow('允许目录')
      expect(state.calls).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 路径为空、不存在或是目录 When 交付 Then 各自报错', async () => {
    const f = workspace()
    try {
      const { host } = fakeHost([f.workDir])
      const tool = createLibraryTools(host)[0]!
      await expect(run(tool, { path: '  ' })).rejects.toThrow('不能为空')
      await expect(run(tool, { path: 'missing.md' })).rejects.toThrow('文件不存在')
      await expect(run(tool, { path: '.' })).rejects.toThrow('普通文件')
    } finally {
      f.cleanup()
    }
  })

  test('Given 生成工具后开关被关掉 When 交付 Then 拒绝执行', async () => {
    const f = workspace()
    try {
      writeFileSync(join(f.workDir, 'a.md'), 'a')
      const { host, state } = fakeHost([f.workDir])
      const tool = createLibraryTools(host)[0]!
      state.access = { enabled: false }
      await expect(run(tool, { path: 'a.md' })).rejects.toThrow('已关闭')
      expect(state.calls).toEqual([])
    } finally {
      f.cleanup()
    }
  })
})
