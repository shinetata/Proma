import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLibraryStore } from './library-store'

interface Fixture {
  root: string
  workDir: string
  store: ReturnType<typeof createLibraryStore>
  setNow: (date: Date) => void
  cleanup: () => void
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'proma-library-'))
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  let now = new Date('2026-12-13T10:00:00')
  const store = createLibraryStore(
    (ownerId, botId) => join(root, 'users', ownerId, 'bots', 'library', botId),
    { now: () => now },
  )
  return {
    root,
    workDir,
    store,
    setNow: (date) => { now = date },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function source(dir: string, name: string, content: string): string {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}

const SHA = (content: string) => createHash('sha256').update(content).digest('hex')

describe('Bot 资料库', () => {
  test('Given 工作区里的 Markdown When 交付 Then 复制入库并记录名称、大小、sha256、mime 与归档日期', () => {
    const f = fixture()
    try {
      const src = source(f.workDir, '周报.md', '# 周报\n')
      const item = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: src, source: 'main', sessionId: 'main' })

      expect(item.id).toMatch(/^lib_[0-9a-f]{8}$/)
      expect(item.name).toBe('周报.md')
      expect(item.title).toBe('周报.md')
      expect(item.version).toBe(1)
      expect(item.size).toBe(Buffer.byteLength('# 周报\n'))
      expect(item.sha256).toBe(SHA('# 周报\n'))
      expect(item.mimeType).toBe('text/markdown')
      expect(item.kind).toBe('file')
      expect(item.date).toBe('2026-12-13')
      expect(item.sessionId).toBe('main')
      expect(readFileSync(f.store.itemPath('local', 'bot_00000001', item), 'utf8')).toBe('# 周报\n')
    } finally {
      f.cleanup()
    }
  })

  test('Given 同名文件再次交付 When 入库 Then 版本递增且旧版本仍可读取', () => {
    const f = fixture()
    try {
      const src = source(f.workDir, 'report.md', 'v1')
      const first = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: src, source: 'main' })
      writeFileSync(src, 'v2')
      const second = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: src, source: 'main' })

      expect(first.version).toBe(1)
      expect(second.version).toBe(2)
      expect(second.sha256).toBe(SHA('v2'))
      expect(readFileSync(f.store.itemPath('local', 'bot_00000001', first), 'utf8')).toBe('v1')
      expect(readFileSync(f.store.itemPath('local', 'bot_00000001', second), 'utf8')).toBe('v2')
    } finally {
      f.cleanup()
    }
  })

  test('Given 跨两天的交付 When 按日期列表 Then 只返回当天条目并按时间倒序', () => {
    const f = fixture()
    try {
      f.setNow(new Date('2026-12-12T09:00:00'))
      const older = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'a.md', 'a'), source: 'main' })
      f.setNow(new Date('2026-12-13T09:00:00'))
      const newerA = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'b.md', 'b'), source: 'main' })
      f.setNow(new Date('2026-12-13T11:00:00'))
      const newerB = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'c.md', 'c'), source: 'main' })

      const day = f.store.list('local', 'bot_00000001', { date: '2026-12-13' })
      expect(day.map((item) => item.id)).toEqual([newerB.id, newerA.id])
      expect(f.store.list('local', 'bot_00000001', { date: '2026-12-12' }).map((item) => item.id)).toEqual([older.id])
      expect(f.store.list('local', 'bot_00000001', { date: '2026-12-11' })).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 已软删除 When 列表与读取 Then 不再出现且路径不可用', () => {
    const f = fixture()
    try {
      const item = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'a.md', 'a'), source: 'main' })
      expect(f.store.remove('local', 'bot_00000001', item.id)).toBe(true)

      expect(f.store.list('local', 'bot_00000001')).toEqual([])
      expect(f.store.list('local', 'bot_00000001', { includeDeleted: true }).map((row) => row.id)).toEqual([item.id])
      expect(f.store.get('local', 'bot_00000001', item.id)?.deletedAt).toBeTruthy()
      expect(() => f.store.itemPath('local', 'bot_00000001', f.store.get('local', 'bot_00000001', item.id)!)).toThrow('不可用')
      expect(f.store.remove('local', 'bot_00000001', item.id)).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  test('Given 另一个 Bot 或账号 When 读取与列表 Then 互相看不到', () => {
    const f = fixture()
    try {
      const item = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'a.md', 'a'), source: 'main' })
      expect(f.store.get('local', 'bot_00000002', item.id)).toBeUndefined()
      expect(f.store.list('local', 'bot_00000002')).toEqual([])
      expect(f.store.get('other', 'bot_00000001', item.id)).toBeUndefined()
      expect(f.store.list('other', 'bot_00000001')).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 未知扩展名或图片 When 交付 Then mime 回退按类型映射', () => {
    const f = fixture()
    try {
      const bin = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'data.bin', 'x'), source: 'main' })
      const image = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'shot.PNG', 'x'), source: 'main' })
      expect(bin.mimeType).toBe('application/octet-stream')
      expect(bin.kind).toBe('file')
      expect(image.mimeType).toBe('image/png')
      expect(image.kind).toBe('media')
    } finally {
      f.cleanup()
    }
  })

  test('Given 源文件不存在、是目录或标题过长 When 交付 Then 拒绝且不写索引', () => {
    const f = fixture()
    try {
      expect(() => f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: join(f.workDir, 'missing.md'), source: 'main' })).toThrow('文件不存在')
      expect(() => f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: f.workDir, source: 'main' })).toThrow('普通文件')
      expect(() => f.store.attach({
        ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'a.md', 'a'), source: 'main', title: 'x'.repeat(201),
      })).toThrow('标题')
      expect(f.store.list('local', 'bot_00000001')).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 索引文件被换成符号链接 When 读取 Then 拒绝', () => {
    const f = fixture()
    try {
      f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'a.md', 'a'), source: 'main' })
      const index = join(f.root, 'users', 'local', 'bots', 'library', 'bot_00000001', 'index.jsonl')
      unlinkSync(index)
      symlinkSync(join(f.root, 'elsewhere'), index)
      expect(() => f.store.list('local', 'bot_00000001')).toThrow('不可用')
    } finally {
      f.cleanup()
    }
  })

  test('Given 条目文件被换成符号链接 When 取路径 Then 拒绝', () => {
    const f = fixture()
    try {
      const item = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: source(f.workDir, 'a.md', 'a'), source: 'main' })
      const path = f.store.itemPath('local', 'bot_00000001', item)
      unlinkSync(path)
      symlinkSync(join(f.workDir, 'a.md'), path)
      expect(() => f.store.itemPath('local', 'bot_00000001', item)).toThrow('链接')
    } finally {
      f.cleanup()
    }
  })
})

describe('Bot 资料库文本与笔记引用', () => {
  test('Given 文本内容 When storeContent Then 落盘并能按 revision 读回', () => {
    const f = fixture()
    try {
      const item = f.store.storeContent({
        ownerId: 'local', botId: 'bot_00000001', source: 'main', name: '图.excalidraw', mimeType: 'application/vnd.excalidraw+json', content: '{"a":"中"}',
      })
      const text = f.store.readText('local', 'bot_00000001', item.id, 1024)
      expect(text.content).toBe('{"a":"中"}')
      expect(text.revision).toBe(SHA('{"a":"中"}'))
      expect(item.sha256).toBe(text.revision)
      expect(item.size).toBe(Buffer.byteLength('{"a":"中"}'))
    } finally {
      f.cleanup()
    }
  })

  test('Given 笔记引用 When storeContent Then 只写索引不复制，路径交给 Vault 解析', () => {
    const root = mkdtempSync(join(tmpdir(), 'proma-library-ref-'))
    try {
      const resolved: string[] = []
      const store = createLibraryStore((ownerId, botId) => join(root, ownerId, botId), {
        resolveVaultPath: (ref) => {
          resolved.push(ref.relativePath)
          return join('/vault', ref.relativePath)
        },
      })
      const item = store.storeContent({
        ownerId: 'local', botId: 'bot_00000001', source: 'main', name: 'a.md', mimeType: 'text/markdown', content: '正文',
        vaultRef: { vaultId: 'v', configuredAt: 1, relativePath: 'Inbox/a.md' },
      })
      expect(existsSync(join(root, 'local', 'bot_00000001', 'items'))).toBe(false)
      expect(store.itemPath('local', 'bot_00000001', item)).toBe(join('/vault', 'Inbox/a.md'))
      expect(resolved).toEqual(['Inbox/a.md'])
      expect(() => store.readText('local', 'bot_00000001', item.id, 1024)).toThrow('Vault')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given 超过上限或非 UTF-8 的条目 When readText Then 拒绝', () => {
    const f = fixture()
    try {
      const big = f.store.storeContent({ ownerId: 'local', botId: 'bot_00000001', source: 'main', name: 'a.txt', mimeType: 'text/plain', content: 'x'.repeat(2048) })
      expect(() => f.store.readText('local', 'bot_00000001', big.id, 1024)).toThrow('上限')
      const binPath = join(f.workDir, 'b.bin')
      writeFileSync(binPath, Buffer.from([0xff, 0xfe, 0xfd]))
      const bin = f.store.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: binPath, source: 'main' })
      expect(() => f.store.readText('local', 'bot_00000001', bin.id, 1024)).toThrow('UTF-8')
    } finally {
      f.cleanup()
    }
  })
})
