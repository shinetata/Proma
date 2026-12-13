import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createVaultFileSystem } from '../../vault-service'
import { createLibraryStore } from '../library-store'
import { CONFLICT, createDocumentTools, DOCUMENT_TOOL_NAMES, type BotDocumentsAccess, type BotDocumentsHost, type BotVaultAccess } from './bot-documents'

interface Fixture {
  root: string
  vaultDir: string
  host: BotDocumentsHost
  library: ReturnType<typeof createLibraryStore>
  state: { access: BotDocumentsAccess, vault: BotVaultAccess | undefined }
  cleanup: () => void
}

function fixture(options: { allowAgentWrites?: boolean, access?: Partial<BotDocumentsAccess>, noVault?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'proma-docs-'))
  const vaultDir = join(root, 'vault')
  mkdirSync(vaultDir, { recursive: true })
  const library = createLibraryStore((ownerId, botId) => join(root, 'library', ownerId, botId), {
    now: () => new Date('2026-12-13T10:00:00'),
  })
  const vault: BotVaultAccess = {
    identity: { vaultId: 'vault-a', configuredAt: 1 },
    allowAgentWrites: options.allowAgentWrites ?? true,
    fs: createVaultFileSystem(vaultDir),
  }
  const state = {
    access: { obsidianEnabled: true, libraryEnabled: true, ...options.access },
    vault: options.noVault ? undefined : vault,
  }
  return {
    root,
    vaultDir,
    library,
    state,
    host: {
      ownerId: 'local',
      botId: 'bot_00000001',
      sessionId: 'main',
      library,
      settings: () => state.access,
      vault: () => state.vault,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

type Tool = ReturnType<typeof createDocumentTools>[number]

interface CallableTool {
  execute(id: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{
    content: Array<{ text: string }>
    details: { libraryItems?: Array<Record<string, unknown>> }
  }>
}

function tool(tools: Tool[], name: string): Tool {
  const found = tools.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`缺少工具 ${name}`)
  return found
}

async function run(target: Tool, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const output = await (target as unknown as CallableTool).execute('call-1', args, new AbortController().signal)
  return JSON.parse(output.content[0]!.text) as Record<string, unknown>
}

const SCENE = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [{ type: 'rectangle', x: 0, y: 0, width: 100, height: 50 }, { type: 'text', x: 10, y: 10, width: 80, height: 20, text: '方案' }],
  appState: {},
  files: {},
})

describe('Bot 工具注册', () => {
  test('Given Obsidian 与资料库都开 When 生成工具 Then 注册笔记与画布', () => {
    const f = fixture()
    try {
      expect(createDocumentTools(f.host).map((item) => item.name)).toEqual([...DOCUMENT_TOOL_NAMES])
    } finally {
      f.cleanup()
    }
  })

  test('Given Obsidian 关闭或没有授权 Vault When 生成工具 Then 只剩画布', () => {
    const off = fixture({ access: { obsidianEnabled: false } })
    const none = fixture({ noVault: true })
    try {
      expect(createDocumentTools(off.host).map((item) => item.name)).toEqual(['bot_excalidraw'])
      expect(createDocumentTools(none.host).map((item) => item.name)).toEqual(['bot_excalidraw'])
    } finally {
      off.cleanup()
      none.cleanup()
    }
  })

  test('Given 资料库关闭 When 生成工具 Then 只剩笔记', () => {
    const f = fixture({ access: { libraryEnabled: false } })
    try {
      expect(createDocumentTools(f.host).map((item) => item.name)).toEqual(['bot_obsidian'])
    } finally {
      f.cleanup()
    }
  })
})

describe('Bot Obsidian 笔记', () => {
  test('Given 关键词出现在文件名或正文 When search Then 都能找到且跳过隐藏目录', async () => {
    const f = fixture()
    try {
      mkdirSync(join(f.vaultDir, '项目'))
      mkdirSync(join(f.vaultDir, '.obsidian'))
      writeFileSync(join(f.vaultDir, '项目', '周报.md'), '本周完成接口联调')
      writeFileSync(join(f.vaultDir, '随笔.md'), '周报 写在这里')
      writeFileSync(join(f.vaultDir, '.obsidian', '周报.md'), 'hidden')
      writeFileSync(join(f.vaultDir, '其他.md'), '无关')
      const result = await run(tool(createDocumentTools(f.host), 'bot_obsidian'), { action: 'search', query: '周报' })
      expect((result.paths as string[]).sort()).toEqual(['随笔.md', '项目/周报.md'])
      expect(result.truncated).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('Given 已有笔记 When read Then 返回正文与 revision', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.vaultDir, 'a.md'), '# 标题\n')
      const result = await run(tool(createDocumentTools(f.host), 'bot_obsidian'), { action: 'read', path: 'a.md' })
      expect(result.content).toBe('# 标题\n')
      expect(result.revision).toMatch(/^[0-9a-f]{64}$/)
    } finally {
      f.cleanup()
    }
  })

  test('Given 允许写入 When 新建笔记 Then 写入 Vault 并在资料库登记引用卡片而不复制', async () => {
    const f = fixture()
    try {
      const result = await run(tool(createDocumentTools(f.host), 'bot_obsidian'), { action: 'write', path: 'Inbox/会议.md', content: '要点' })
      expect(readFileSync(join(f.vaultDir, 'Inbox', '会议.md'), 'utf8')).toBe('要点')
      const card = (result.items as Array<Record<string, unknown>>)[0]!
      expect(card.name).toBe('会议.md')
      expect(card.mimeType).toBe('text/markdown')
      const item = f.library.get('local', 'bot_00000001', card.id as string)!
      expect(item.vaultRef).toEqual({ vaultId: 'vault-a', configuredAt: 1, relativePath: 'Inbox/会议.md' })
      expect(() => f.library.itemPath('local', 'bot_00000001', item)).toThrow('Vault 不可用')
    } finally {
      f.cleanup()
    }
  })

  test('Given Vault 未允许 Agent 写入 When write Then 拒绝且文件不出现', async () => {
    const f = fixture({ allowAgentWrites: false })
    try {
      await expect(run(tool(createDocumentTools(f.host), 'bot_obsidian'), { action: 'write', path: 'a.md', content: 'x' }))
        .rejects.toThrow('未允许 Agent 写入')
      expect(f.library.list('local', 'bot_00000001')).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 带最新 revision When 更新 Then 覆盖成功；旧 revision Then 报冲突', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.vaultDir, 'a.md'), 'v1')
      const notes = tool(createDocumentTools(f.host), 'bot_obsidian')
      const first = await run(notes, { action: 'read', path: 'a.md' })
      await run(notes, { action: 'write', path: 'a.md', content: 'v2', revision: first.revision })
      expect(readFileSync(join(f.vaultDir, 'a.md'), 'utf8')).toBe('v2')
      await expect(run(notes, { action: 'write', path: 'a.md', content: 'v3', revision: first.revision })).rejects.toThrow(CONFLICT)
      expect(readFileSync(join(f.vaultDir, 'a.md'), 'utf8')).toBe('v2')
    } finally {
      f.cleanup()
    }
  })

  test('Given 同名笔记已存在 When 不带 revision 新建 Then 拒绝覆盖', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.vaultDir, 'a.md'), 'keep')
      await expect(run(tool(createDocumentTools(f.host), 'bot_obsidian'), { action: 'write', path: 'a.md', content: 'x' }))
        .rejects.toThrow('先 read')
      expect(readFileSync(join(f.vaultDir, 'a.md'), 'utf8')).toBe('keep')
    } finally {
      f.cleanup()
    }
  })

  test('Given Excalidraw 插件笔记 When read 或 write Then 拒绝', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.vaultDir, 'draw.md'), '---\nexcalidraw-plugin: parsed\n---\n# Drawing\n')
      const notes = tool(createDocumentTools(f.host), 'bot_obsidian')
      await expect(run(notes, { action: 'read', path: 'draw.md' })).rejects.toThrow('插件画布')
      await expect(run(notes, { action: 'write', path: 'new.md', content: '---\nexcalidraw-plugin: parsed\n---\n' })).rejects.toThrow('插件画布')
    } finally {
      f.cleanup()
    }
  })

  test('Given 越界、绝对路径、非 Markdown 或软链接 When read Then 都被 Vault 边界拒绝', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.root, 'secret.md'), 'secret')
      symlinkSync(join(f.root, 'secret.md'), join(f.vaultDir, 'link.md'))
      const notes = tool(createDocumentTools(f.host), 'bot_obsidian')
      await expect(run(notes, { action: 'read', path: '../secret.md' })).rejects.toThrow()
      await expect(run(notes, { action: 'read', path: join(f.root, 'secret.md') })).rejects.toThrow('绝对路径')
      await expect(run(notes, { action: 'read', path: 'a.txt' })).rejects.toThrow('Markdown')
      await expect(run(notes, { action: 'read', path: 'link.md' })).rejects.toThrow('软链接')
    } finally {
      f.cleanup()
    }
  })

  test('Given 会话中 Vault 被切换 When 再次调用 Then 拒绝使用旧上下文', async () => {
    const f = fixture()
    try {
      writeFileSync(join(f.vaultDir, 'a.md'), 'a')
      const notes = tool(createDocumentTools(f.host), 'bot_obsidian')
      await run(notes, { action: 'read', path: 'a.md' })
      f.state.vault = { ...f.state.vault!, identity: { vaultId: 'vault-b', configuredAt: 2 } }
      await expect(run(notes, { action: 'read', path: 'a.md' })).rejects.toThrow('已切换')
    } finally {
      f.cleanup()
    }
  })

  test('Given 生成工具后 Obsidian 被关掉 When 调用 Then 拒绝', async () => {
    const f = fixture()
    try {
      const notes = tool(createDocumentTools(f.host), 'bot_obsidian')
      f.state.access = { ...f.state.access, obsidianEnabled: false }
      await expect(run(notes, { action: 'search', query: 'x' })).rejects.toThrow('已关闭')
    } finally {
      f.cleanup()
    }
  })
})

describe('Bot Excalidraw 画布', () => {
  test('Given 合法场景 When write 新画布 Then 入库并返回卡片，可 list 与 read', async () => {
    const f = fixture()
    try {
      const canvas = tool(createDocumentTools(f.host), 'bot_excalidraw')
      const written = await run(canvas, { action: 'write', name: '方案.excalidraw', content: SCENE })
      const card = (written.items as Array<Record<string, unknown>>)[0]!
      expect(card.mimeType).toBe('application/vnd.excalidraw+json')
      expect(written.version).toBe(1)

      const listed = await run(canvas, { action: 'list' })
      expect((listed.canvases as Array<{ itemId: string }>).map((row) => row.itemId)).toEqual([written.itemId as string])

      const read = await run(canvas, { action: 'read', itemId: written.itemId })
      expect(read.content).toBe(SCENE)
      expect(read.revision).toBe(written.revision)
    } finally {
      f.cleanup()
    }
  })

  test('Given 带正确 revision 改图 When write Then 生成新版本且旧版仍可读', async () => {
    const f = fixture()
    try {
      const canvas = tool(createDocumentTools(f.host), 'bot_excalidraw')
      const v1 = await run(canvas, { action: 'write', name: '方案.excalidraw', content: SCENE })
      const next = SCENE.replace('方案', '方案二')
      const v2 = await run(canvas, { action: 'write', itemId: v1.itemId, revision: v1.revision, content: next })
      expect(v2.version).toBe(2)
      expect(v2.name).toBe('方案.excalidraw')
      expect((await run(canvas, { action: 'read', itemId: v1.itemId })).content).toBe(SCENE)
      expect((await run(canvas, { action: 'read', itemId: v2.itemId })).content).toBe(next)
    } finally {
      f.cleanup()
    }
  })

  test('Given 改图缺 revision 或新建却带 revision When write Then 报冲突', async () => {
    const f = fixture()
    try {
      const canvas = tool(createDocumentTools(f.host), 'bot_excalidraw')
      const v1 = await run(canvas, { action: 'write', name: 'a.excalidraw', content: SCENE })
      await expect(run(canvas, { action: 'write', itemId: v1.itemId, content: SCENE })).rejects.toThrow(CONFLICT)
      await expect(run(canvas, { action: 'write', name: 'b.excalidraw', content: SCENE, revision: v1.revision })).rejects.toThrow(CONFLICT)
    } finally {
      f.cleanup()
    }
  })

  test('Given 非法场景或错误扩展名 When write Then 拒绝且不入库', async () => {
    const f = fixture()
    try {
      const canvas = tool(createDocumentTools(f.host), 'bot_excalidraw')
      await expect(run(canvas, { action: 'write', name: 'a.excalidraw', content: '{not json' })).rejects.toThrow('JSON')
      await expect(run(canvas, { action: 'write', name: 'a.excalidraw', content: JSON.stringify({ type: 'excalidraw', elements: [{ type: 'script', x: 0, y: 0, width: 1, height: 1 }] }) }))
        .rejects.toThrow('不支持')
      await expect(run(canvas, { action: 'write', name: 'a.excalidraw', content: JSON.stringify({ type: 'excalidraw', elements: [], files: { f: { dataURL: 'https://evil' } } }) }))
        .rejects.toThrow('内嵌')
      await expect(run(canvas, { action: 'write', name: 'a.json', content: SCENE })).rejects.toThrow('.excalidraw')
      expect(f.library.list('local', 'bot_00000001')).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 普通文件的 itemId When read 画布 Then 拒绝', async () => {
    const f = fixture()
    try {
      const doc = f.library.storeContent({ ownerId: 'local', botId: 'bot_00000001', source: 'main', name: 'a.md', mimeType: 'text/markdown', content: 'x' })
      await expect(run(tool(createDocumentTools(f.host), 'bot_excalidraw'), { action: 'read', itemId: doc.id })).rejects.toThrow('Excalidraw')
    } finally {
      f.cleanup()
    }
  })
})
