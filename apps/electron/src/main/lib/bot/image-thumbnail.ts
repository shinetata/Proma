/**
 * Bot 资料库图片的缩略图缓存
 *
 * 对话里只展示缩略图：每个 Bot 资料库一张原图，界面拿到的是一张压缩后的
 * 小图（≤ 640 px、≤ 256 KB base64），大图不经过 IPC。
 *
 * 缓存键包含文件的 inode、大小与修改时间（inode、大小、mtime、ctime），
 * 文件一变键就变，旧缓存自然失效；原图不存在、过大或不是 PNG/JPEG/WebP 时返回 null，
 * 界面回退成文件图标。
 *
 * 压缩交给 Pi SDK 已有的 resizeImage（Photon/WASM，可选 worker），不引入原生依赖；
 * 测试注入假的 resize，不依赖真实解码器。
 */

import { open, stat } from 'node:fs/promises'
import type { BotLibraryThumbnail } from '../../../types/proma-bot'

/** 原图上限：超过就不生成缩略图，直接让界面显示文件卡片。 */
export const MAX_THUMBNAIL_SOURCE_BYTES = 32 * 1024 * 1024
/** 缩略图长边与 base64 长度上限，和商业版一致。 */
export const THUMBNAIL_EDGE = 640
export const MAX_THUMBNAIL_BASE64_BYTES = 256 * 1024
const THUMBNAIL_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])

export interface ThumbnailCache {
  /** 命中返回缩略图；不可用返回 null（不抛错）。 */
  get(path: string, mimeType: string): Promise<BotLibraryThumbnail | null>
  /** 测试与诊断用：当前缓存的条目数。 */
  size(): number
}

type Resizer = (bytes: Uint8Array, mimeType: string) => Promise<{ data: string, mimeType: string } | null>

/** 生产环境的压缩：交给 Pi SDK 的 resizeImage。 */
const defaultResize: Resizer = async (bytes, mimeType) => {
  const { resizeImage } = await import('@earendil-works/pi-coding-agent')
  return resizeImage(bytes, mimeType, { maxWidth: THUMBNAIL_EDGE, maxHeight: THUMBNAIL_EDGE, maxBytes: MAX_THUMBNAIL_BASE64_BYTES, jpegQuality: 78 })
}

export function createThumbnailCache(resize: Resizer = defaultResize, maxEntries = 96): ThumbnailCache {
  const cache = new Map<string, BotLibraryThumbnail | null>()
  const pending = new Map<string, Promise<BotLibraryThumbnail | null>>()
  /** 压缩串行执行：WASM 解码吃 CPU，同时跑多张只会拖慢其他请求。 */
  let tail: Promise<unknown> = Promise.resolve()

  function remember(key: string, value: BotLibraryThumbnail | null): BotLibraryThumbnail | null {
    cache.set(key, value)
    // 最近使用的移到队尾；Map 的插入顺序就是 LRU 顺序。
    cache.delete(key)
    cache.set(key, value)
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value as string)
    return value
  }

  async function build(path: string, mimeType: string, attrs: { size: number }): Promise<BotLibraryThumbnail | null> {
    try {
      const file = await open(path, 'r')
      try {
        const bytes = Buffer.allocUnsafe(attrs.size)
        if ((await file.read(bytes, { length: bytes.length })).bytesRead !== bytes.length) return null
        const output = await resize(bytes, mimeType)
        if (!output?.data || output.data.length > MAX_THUMBNAIL_BASE64_BYTES || !THUMBNAIL_MIMES.has(output.mimeType)) return null
        return { mimeType: output.mimeType, base64: output.data }
      } finally {
        await file.close()
      }
    } catch {
      // 原图读不了或解码器不可用：当作没有缩略图，不影响对话显示。
      return null
    }
  }

  return {
    async get(path, mimeType) {
      if (!THUMBNAIL_MIMES.has(mimeType)) return null
      const attrs = await stat(path).catch(() => null)
      if (!attrs?.isFile() || attrs.size <= 0 || attrs.size > MAX_THUMBNAIL_SOURCE_BYTES) return null
      const key = JSON.stringify([path, mimeType, attrs.ino, attrs.size, attrs.mtimeMs, attrs.ctimeMs])
      if (cache.has(key)) return remember(key, cache.get(key) ?? null)
      // 同一张图并发请求只压一次。
      const existing = pending.get(key)
      if (existing) return existing

      const job = tail.then(() => build(path, mimeType, attrs)).then((value) => remember(key, value))
      pending.set(key, job)
      tail = job.catch(() => undefined)
      try {
        return await job
      } finally {
        pending.delete(key)
      }
    },
    size() {
      return cache.size
    },
  }
}
