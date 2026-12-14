import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createThumbnailCache, MAX_THUMBNAIL_BASE64_BYTES } from './image-thumbnail'

interface Fixture {
  root: string
  resizes: string[]
  write: (name: string, content: Buffer | string) => string
  cache: ReturnType<typeof createThumbnailCache>
  cleanup: () => void
}

function fixture(
  resize?: (bytes: Uint8Array, mimeType: string) => Promise<{ data: string, mimeType: string } | null>,
  maxEntries?: number,
): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'proma-thumb-'))
  const resizes: string[] = []
  const fake = resize ?? (async (bytes, mimeType) => {
    resizes.push(Buffer.from(bytes).toString())
    return { data: Buffer.from(`thumb:${Buffer.from(bytes).toString()}`).toString('base64'), mimeType: mimeType === 'image/png' ? 'image/jpeg' : mimeType }
  })
  return {
    root,
    resizes,
    write: (name, content) => {
      const path = join(root, name)
      writeFileSync(path, content)
      return path
    },
    cache: createThumbnailCache(fake, maxEntries),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('Bot 缩略图缓存', () => {
  test('Given 一张 PNG When 取缩略图 Then 返回压缩后的小图，再取命中缓存不再压缩', async () => {
    const f = fixture()
    try {
      const path = f.write('a.png', 'original-a')
      const first = await f.cache.get(path, 'image/png')
      expect(first).toEqual({ mimeType: 'image/jpeg', base64: Buffer.from('thumb:original-a').toString('base64') })
      const second = await f.cache.get(path, 'image/png')
      expect(second).toEqual(first)
      expect(f.resizes).toEqual(['original-a'])
    } finally {
      f.cleanup()
    }
  })

  test('Given 原图被改写 When 再取 Then 缓存失效并重新压缩', async () => {
    const f = fixture()
    try {
      const path = f.write('a.png', 'v1')
      await f.cache.get(path, 'image/png')
      writeFileSync(path, 'version-2')
      const next = await f.cache.get(path, 'image/png')
      expect(next?.base64).toBe(Buffer.from('thumb:version-2').toString('base64'))
      expect(f.resizes).toEqual(['v1', 'version-2'])
    } finally {
      f.cleanup()
    }
  })

  test('Given 同样大小的内容被改写且修改时间变了 When 再取 Then 同样失效', async () => {
    const f = fixture()
    try {
      const path = f.write('a.png', 'aaaa')
      await f.cache.get(path, 'image/png')
      writeFileSync(path, 'bbbb')
      const later = new Date(Date.now() + 60_000)
      utimesSync(path, later, later)
      expect((await f.cache.get(path, 'image/png'))?.base64).toBe(Buffer.from('thumb:bbbb').toString('base64'))
      expect(f.resizes).toEqual(['aaaa', 'bbbb'])
    } finally {
      f.cleanup()
    }
  })

  test('Given 同一张图并发请求 When 取缩略图 Then 只压缩一次', async () => {
    const f = fixture()
    try {
      const path = f.write('a.png', 'once')
      const results = await Promise.all(Array.from({ length: 5 }, () => f.cache.get(path, 'image/png')))
      expect(new Set(results.map((item) => item?.base64)).size).toBe(1)
      expect(f.resizes).toEqual(['once'])
    } finally {
      f.cleanup()
    }
  })

  test('Given 不同的图 When 并发请求 Then 压缩串行执行', async () => {
    let running = 0
    let peak = 0
    const f = fixture(async (bytes) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 10))
      running -= 1
      return { data: Buffer.from(bytes).toString('base64'), mimeType: 'image/png' }
    })
    try {
      await Promise.all(['a', 'b', 'c'].map((name) => f.cache.get(f.write(`${name}.png`, name), 'image/png')))
      expect(peak).toBe(1)
    } finally {
      f.cleanup()
    }
  })

  test('Given 缓存条目超过上限 When 继续取图 Then 淘汰最久未用的，常用的保留', async () => {
    const f = fixture(undefined, 2)
    try {
      const a = f.write('a.png', 'a')
      const b = f.write('b.png', 'b')
      const c = f.write('c.png', 'c')
      await f.cache.get(a, 'image/png')
      await f.cache.get(b, 'image/png')
      await f.cache.get(a, 'image/png')
      await f.cache.get(c, 'image/png')
      expect(f.cache.size()).toBe(2)
      f.resizes.length = 0
      await f.cache.get(a, 'image/png')
      expect(f.resizes).toEqual([])
      await f.cache.get(b, 'image/png')
      expect(f.resizes).toEqual(['b'])
    } finally {
      f.cleanup()
    }
  })

  test('Given 不支持的类型、不存在、目录或空文件 When 取缩略图 Then 返回 null 且不压缩', async () => {
    const f = fixture()
    try {
      expect(await f.cache.get(f.write('a.gif', 'x'), 'image/gif')).toBeNull()
      expect(await f.cache.get(join(f.root, 'missing.png'), 'image/png')).toBeNull()
      expect(await f.cache.get(f.root, 'image/png')).toBeNull()
      expect(await f.cache.get(f.write('empty.png', ''), 'image/png')).toBeNull()
      expect(f.resizes).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 压缩失败、结果过大或类型不对 When 取缩略图 Then 返回 null，且失败结果也被缓存', async () => {
    let calls = 0
    const outputs = [
      async () => { throw new Error('decoder missing') },
      async () => ({ data: 'A'.repeat(MAX_THUMBNAIL_BASE64_BYTES + 1), mimeType: 'image/jpeg' }),
      async () => ({ data: 'AAAA', mimeType: 'image/gif' }),
      async () => null,
    ]
    const f = fixture(async () => outputs[calls++ % outputs.length]!())
    try {
      for (const name of ['a', 'b', 'c', 'd']) {
        expect(await f.cache.get(f.write(`${name}.png`, name), 'image/png')).toBeNull()
      }
      expect(calls).toBe(4)
      expect(await f.cache.get(join(f.root, 'a.png'), 'image/png')).toBeNull()
      expect(calls).toBe(4)
    } finally {
      f.cleanup()
    }
  })
})

/** 最小合法 PNG：2x2 的 RGB 像素，CRC 由 zlib 计算。 */
function tinyPng(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (data: Buffer) => {
    let c = 0xffffffff
    for (const byte of data) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc(body), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(2, 0)
  ihdr.writeUInt32BE(2, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0, 0])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

describe('Bot 缩略图：真实压缩器', () => {
  test('Given 一张真实 PNG When 用 Pi 的 resizeImage 压缩 Then 得到合法的缩略图', async () => {
    const root = mkdtempSync(join(tmpdir(), 'proma-thumb-real-'))
    try {
      const path = join(root, 'tiny.png')
      writeFileSync(path, tinyPng())
      const script = `
        import { createThumbnailCache } from ${JSON.stringify(new URL('./image-thumbnail.ts', import.meta.url).href)}
        const thumbnail = await createThumbnailCache().get(${JSON.stringify(path)}, 'image/png')
        if (!thumbnail) throw new Error('Pi resizeImage did not produce a thumbnail')
        console.log(JSON.stringify({ mimeType: thumbnail.mimeType, byteLength: Buffer.from(thumbnail.base64, 'base64').length }))
      `
      const result = spawnSync(process.execPath, ['-e', script], {
        cwd: join(import.meta.dir, '../../../../../../'),
        encoding: 'utf8',
      })
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
      const thumbnail = JSON.parse(result.stdout.trim()) as { mimeType: string, byteLength: number }
      expect(['image/png', 'image/jpeg', 'image/webp']).toContain(thumbnail.mimeType)
      expect(thumbnail.byteLength).toBeGreaterThan(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
