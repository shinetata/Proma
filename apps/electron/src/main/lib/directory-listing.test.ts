/**
 * 目录枚举：异步 readdir + 按固定并发的 stat，保证大目录不再阻塞主进程。
 *
 * 这些断言锁住文件面板的可见行为：隐藏系统文件过滤、目录优先排序、
 * 条目在枚举与 stat 之间消失时跳过而不是让整个面板报错。
 */

import { describe, expect, test } from 'bun:test'
import type { Dirent, Stats } from 'node:fs'
import { STAT_CONCURRENCY, listShallowDirectory } from './directory-listing'

interface FakeEntry {
  name: string
  isDirectory: boolean
  size?: number
}

interface FakeFsOptions {
  entries: FakeEntry[]
  /** readdir 抛出的错误（用于模拟目录被删除）。 */
  readdirError?: NodeJS.ErrnoException
  /** 指定条目在 stat 时抛错（用于模拟条目消失或权限异常）。 */
  statErrors?: Record<string, NodeJS.ErrnoException>
  /** 每次 stat 调用后执行，用于观察并发度。 */
  onStat?: (path: string) => void
}

function createFs(options: FakeFsOptions): {
  fs: {
    readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
    stat(path: string): Promise<Stats>
  }
  statPaths: string[]
} {
  const statPaths: string[] = []
  return {
    fs: {
      async readdir(): Promise<Dirent[]> {
        if (options.readdirError) throw options.readdirError
        return options.entries.map((entry) => ({
          name: entry.name,
          isDirectory: () => entry.isDirectory,
          isFile: () => !entry.isDirectory,
        })) as unknown as Dirent[]
      },
      async stat(path: string): Promise<Stats> {
        const name = path.split('/').pop() ?? ''
        statPaths.push(name)
        options.onStat?.(path)
        const error = options.statErrors?.[name]
        if (error) throw error
        const entry = options.entries.find((candidate) => candidate.name === name)
        if (!entry) {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        }
        return { size: entry.size ?? 0 } as Stats
      },
    },
    statPaths,
  }
}

function enoent(): NodeJS.ErrnoException {
  return Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
}

describe('listShallowDirectory', () => {
  test('lists files and directories with directory-first, hidden-last ordering', async () => {
    const { fs } = createFs({
      entries: [
        { name: 'zeta.txt', isDirectory: false, size: 12 },
        { name: '.env', isDirectory: false, size: 3 },
        { name: '.DS_Store', isDirectory: false, size: 1 },
        { name: 'src', isDirectory: true },
        { name: 'Alpha', isDirectory: true },
        { name: 'Thumbs.db', isDirectory: false, size: 2 },
      ],
    })

    const entries = await listShallowDirectory('/repo', fs)

    expect(entries.map((entry) => entry.name)).toEqual(['Alpha', 'src', 'zeta.txt', '.env'])
    expect(entries[0]).toMatchObject({ name: 'Alpha', path: '/repo/Alpha', isDirectory: true })
    expect(entries[0]!.size).toBeUndefined()
    expect(entries[2]).toMatchObject({ name: 'zeta.txt', isDirectory: false, size: 12 })
  })

  test('returns an empty list when the directory no longer exists', async () => {
    const { fs } = createFs({ entries: [], readdirError: enoent() })

    expect(await listShallowDirectory('/gone', fs)).toEqual([])
  })

  test('propagates non-ENOENT readdir failures', async () => {
    const { fs } = createFs({
      entries: [],
      readdirError: Object.assign(new Error('permission denied'), { code: 'EACCES' }),
    })

    await expect(listShallowDirectory('/root', fs)).rejects.toThrow('permission denied')
  })

  test('skips entries that disappear before stat, keeping the rest', async () => {
    const { fs } = createFs({
      entries: [
        { name: 'kept.txt', isDirectory: false, size: 5 },
        { name: 'vanished.txt', isDirectory: false },
      ],
      statErrors: { 'vanished.txt': enoent() },
    })

    const entries = await listShallowDirectory('/repo', fs)

    expect(entries.map((entry) => entry.name)).toEqual(['kept.txt'])
  })

  test('propagates non-ENOENT stat failures', async () => {
    const { fs } = createFs({
      entries: [{ name: 'locked.txt', isDirectory: false }],
      statErrors: { 'locked.txt': Object.assign(new Error('operation not permitted'), { code: 'EPERM' }) },
    })

    await expect(listShallowDirectory('/repo', fs)).rejects.toThrow('operation not permitted')
  })

  test('never exceeds the stat concurrency limit on large directories', async () => {
    const entries = Array.from({ length: 100 }, (_, index) => ({
      name: `file-${String(index).padStart(3, '0')}.ts`,
      isDirectory: false,
      size: index,
    }))
    let inFlight = 0
    let peak = 0
    const { fs, statPaths } = createFs({
      entries,
      onStat: () => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        queueMicrotask(() => { inFlight -= 1 })
      },
    })

    const result = await listShallowDirectory('/repo', fs)

    expect(result).toHaveLength(100)
    expect(statPaths).toHaveLength(100)
    expect(peak).toBeLessThanOrEqual(STAT_CONCURRENCY)
  })

  test('includes only one size lookup per file and none for directories', async () => {
    const { fs, statPaths } = createFs({
      entries: [
        { name: 'a.ts', isDirectory: false, size: 1 },
        { name: 'b.ts', isDirectory: false, size: 2 },
        { name: 'dir', isDirectory: true },
      ],
    })

    await listShallowDirectory('/repo', fs)

    expect(statPaths.sort()).toEqual(['a.ts', 'b.ts'])
  })
})
