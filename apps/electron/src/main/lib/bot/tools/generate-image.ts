/**
 * Bot 的图片生成工具
 *
 * 走 Proma Cloud 的 `/api/v1/tools/gpt-image/generate`，与商业版同一接口与请求体；
 * 凭据沿用开源版能力中心里填写的 Proma Cloud API Key（联网检索用的同一把 Key）。
 * 生成的图片校验格式后落盘并直接交付到资料库，返回卡片元数据。
 *
 * 与商业版的差异：
 * - 凭据来源不同（商业版是登录态的 Agent Inner Key）；
 * - 本构建只有 Main Bot 直接交付，没有任务暂存与用户附件，参考图只能来自本会话已交付的图片；
 * - 不做按调用 ID 的幂等去重，因此工具说明里明确要求不要自动重试；
 * - 图片只做文件签名与长度校验，不经过 sharp 解码（不引入原生依赖）。
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, openSync, closeSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { Type, type TSchema } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { isValidImageBytes } from '../../image-content-validation'
import { libraryItemUri, type BotLibraryStore, type LibraryItem } from '../library-store'
import type { LibraryCard } from './attach-file'

export const IMAGE_TOOL_NAMES = ['generate_image'] as const
const IMAGE_TOOL = IMAGE_TOOL_NAMES[0]

export const MAX_IMAGE_REFERENCES = 8
const MAX_PROMPT = 8000
/** 单张参考图与生成图的上限。 */
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
/** 参考图合计上限。 */
const MAX_REFERENCE_TOTAL = 24 * 1024 * 1024
/** 请求体上限：base64 后的参考图会膨胀约 4/3。 */
const MAX_REQUEST_BYTES = 33 * 1024 * 1024
/** 响应体上限：一张图的 data URL 加少量 JSON。 */
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 300_000
const ITEM_ID = /^lib_[0-9a-f]{8}$/
const REFERENCE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

export const IMAGE_GUIDANCE = '用户要图片时直接用 generate_image 生成或编辑，新图会自动交付，不要再 attach_file。改图用本会话已交付图片的 imageId，多张参考图按用户顺序传 imageIds，并在 prompt 里逐张说明用途。生成会消耗 Proma Cloud 额度，失败不要自动重试。'

/** 面向模型的错误：消息可以直接给用户看，且不含任何凭据。 */
export class ImageError extends Error {}

export interface BotImageCredentials {
  apiKey: string
  /** 已归一化的服务根地址，不带 /api/v1。 */
  apiRoot: string
}

export interface BotImageCloud {
  /** 每次请求前重新取：用户可能刚改了 Key。未配置返回 null。 */
  credentials(): BotImageCredentials | null
  fetch(url: string, init: RequestInit): Promise<Response>
}

export interface BotImageHost {
  ownerId: string
  botId: string
  /** 参考图只允许来自同一会话已交付的图片。 */
  sessionId: string
  library: Pick<BotLibraryStore, 'attach' | 'get' | 'itemPath'>
  /** 生成图先写到这里再入库，入库后删除临时文件。 */
  workDir(): string
  cloud: BotImageCloud
  /** 每次调用都重新读设置：用户可能在这一轮里关掉了资料库。 */
  settings(): { enabled: boolean }
}

type BotTool = ToolDefinition<TSchema>

interface ImageArgs {
  prompt: string
  imageId?: string
  imageIds?: string[]
}

const imageIdSchema = Type.String({ pattern: '^lib_[0-9a-f]{8}$', description: '资料库图片的 lib_ 短 ID，不能传路径、URL 或图片数据。' })

const schema = Type.Object({
  prompt: Type.String({ minLength: 1, maxLength: MAX_PROMPT, description: '画面描述或修改要求。' }),
  imageId: Type.Optional(imageIdSchema),
  imageIds: Type.Optional(Type.Array(imageIdSchema, {
    minItems: 1,
    maxItems: MAX_IMAGE_REFERENCES,
    description: '按用户指定顺序列全参考图 ID，并在 prompt 里说明每张图的用途。不要省略或截断。',
  })),
}, { additionalProperties: false })

function referenceIds(args: ImageArgs): string[] {
  if (args.imageId !== undefined && args.imageIds !== undefined) throw new ImageError('imageId 和 imageIds 只能传一个。')
  if (args.imageIds !== undefined && (!Array.isArray(args.imageIds) || !args.imageIds.length || args.imageIds.length > MAX_IMAGE_REFERENCES)) {
    throw new ImageError(`imageIds 需传 1–${MAX_IMAGE_REFERENCES} 张参考图，不能截断或省略。`)
  }
  const ids = args.imageId !== undefined ? [args.imageId] : [...args.imageIds ?? []]
  if (new Set(ids).size !== ids.length) throw new ImageError('参考图不能重复。')
  return ids
}

/** 参考图授权：同一 Bot、同一会话、未删除、PNG/JPEG/WebP，大小在上限内。 */
function authorizedReferences(host: BotImageHost, ids: string[]): LibraryItem[] {
  let total = 0
  return ids.map((id, index) => {
    const position = index + 1
    const item = ITEM_ID.test(id) ? host.library.get(host.ownerId, host.botId, id) : undefined
    if (!item || item.deletedAt || item.vaultRef || item.sessionId !== host.sessionId || !REFERENCE_MIMES.has(item.mimeType)) {
      throw new ImageError(`第 ${position} 张参考图不可用，请使用本会话已交付的 PNG/JPEG/WebP 图片。`)
    }
    if (!Number.isSafeInteger(item.size) || item.size < 1) throw new ImageError(`第 ${position} 张参考图大小无效。`)
    if (item.size > MAX_IMAGE_BYTES) throw new ImageError(`第 ${position} 张参考图超过 16 MiB。`)
    total += item.size
    if (total > MAX_REFERENCE_TOTAL) throw new ImageError('参考图合计超过 24 MiB，请减小图片或减少张数。')
    return item
  })
}

/** 读参考图并核对大小、sha256 与文件签名，确认入库后没被改过。 */
function referenceDataUrl(host: BotImageHost, item: LibraryItem, position: number): string {
  let data: Buffer
  try {
    data = readFileSync(host.library.itemPath(host.ownerId, host.botId, item))
  } catch {
    throw new ImageError(`第 ${position} 张参考图无法读取。`)
  }
  if (data.length !== item.size
    || createHash('sha256').update(data).digest('hex') !== item.sha256
    || !isValidImageBytes(item.mimeType, data)) {
    throw new ImageError(`第 ${position} 张参考图格式无效或文件已变化。`)
  }
  return `data:${item.mimeType};base64,${data.toString('base64')}`
}

/** 分块读响应，超过上限立刻取消，避免异常响应占满内存。 */
async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw new ImageError('云端没有返回图片。')
  const chunks: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    bytes += value.byteLength
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw new ImageError('云端图片过大。')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function statusError(status: number, multi: boolean): ImageError {
  if (status === 401) return new ImageError('Proma Cloud API Key 无效或已被撤销，请在能力中心更新后再试。')
  if (status === 402) return new ImageError('Proma Cloud 额度不足。')
  if (status === 403) return new ImageError('当前 Proma Cloud API Key 没有图片生成权限。')
  if (status === 413) return new ImageError('云端拒绝了过大的请求，请减小参考图或减少张数。')
  if (status === 429) return new ImageError('图片请求过于频繁，请稍后再试。')
  if (multi) return new ImageError(`云端未接受多图请求（HTTP ${status}），未删减参考图或自动重试。`)
  return new ImageError(`图片请求失败（HTTP ${status}）。`)
}

/** 云端返回 data URL；只接受 PNG/JPEG/WebP，base64 必须规范且签名与声明一致。 */
export function decodeImage(url: string): { data: Buffer, mimeType: string } {
  const prefix = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(url)
  if (prefix) {
    const mimeType = prefix[1]!
    const encoded = url.slice(prefix[0].length)
    const data = Buffer.from(encoded, 'base64')
    if (data.length > 0 && data.length <= MAX_IMAGE_BYTES && data.toString('base64') === encoded && isValidImageBytes(mimeType, data)) {
      return { data, mimeType }
    }
  }
  throw new ImageError('云端返回的图片无效或过大。')
}

async function requestImage(cloud: BotImageCloud, prompt: string, images: string[], signal: AbortSignal): Promise<string> {
  const multi = images.length > 1
  // 与商业版一致：单图走 Flare，多图参考走 Sunburst。
  const model = multi ? 'gpt-image-2.5-sunburst' : 'gpt-image-2.5-flare'
  const body = JSON.stringify({ model, prompt, ...(images.length ? { image: multi ? images : images[0] } : {}), n: 1 })
  if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) throw new ImageError('图片请求体超过 33 MiB，请减小参考图。')
  const credentials = cloud.credentials()
  if (!credentials?.apiKey) throw new ImageError('未配置 Proma Cloud API Key，请先在能力中心填写。')
  signal.throwIfAborted()

  let response: Response
  try {
    response = await cloud.fetch(`${credentials.apiRoot.replace(/\/+$/, '')}/api/v1/tools/gpt-image/generate`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { Authorization: `Bearer ${credentials.apiKey}`, 'Content-Type': 'application/json' },
      body,
    })
  } catch (error) {
    signal.throwIfAborted()
    // 网络错误的原文可能带地址等细节，这里只给概括，避免把配置信息带进对话。
    throw new ImageError(`图片请求失败：${error instanceof Error && error.name === 'TypeError' ? '网络不可达' : '连接异常'}。`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw statusError(response.status, multi)
  }
  let payload: unknown
  try {
    payload = JSON.parse(await readLimited(response))
  } catch (error) {
    if (error instanceof ImageError) throw error
    throw new ImageError('云端返回的不是有效 JSON。')
  }
  const images0 = (payload as { images?: unknown } | null)?.images
  if (!Array.isArray(images0) || typeof images0[0] !== 'string') throw new ImageError('云端没有返回图片。')
  return images0[0]
}

function cardOf(item: LibraryItem): LibraryCard {
  return { id: item.id, name: item.name, title: item.title, size: item.size, mimeType: item.mimeType, uri: libraryItemUri(item), date: item.date }
}

/**
 * 生成图片工具；资料库关闭或没配 Key 时不注册。
 * assertActive 在请求前后都确认会话仍在运行，避免旧轮次把图塞进新对话。
 */
export function createImageTools(host: BotImageHost, assertActive: () => void = () => undefined): BotTool[] {
  if (!host.settings().enabled || !host.cloud.credentials()) return []

  const tool: BotTool = {
    name: IMAGE_TOOL,
    label: '生成或编辑图片',
    parameters: schema,
    description: `调用 Proma Cloud 生成一张新图片，按实际用量计费。改图传 imageId，或按用户顺序传 imageIds，二选一；只能用本会话已交付的 PNG/JPEG/WebP 图片，最多 ${MAX_IMAGE_REFERENCES} 张，每张 ≤16 MiB，合计 ≤24 MiB，不覆盖原图。新图直接交付给用户，无需 attach_file。不要自动重试。`,
    async execute(_call, raw, signal) {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
      const check = () => {
        combined.throwIfAborted()
        assertActive()
        if (!host.settings().enabled) throw new ImageError('资料库已关闭，图片无法交付。')
      }
      try {
        const args = raw as unknown as ImageArgs
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (!prompt || prompt.length > MAX_PROMPT) throw new ImageError('请提供有效的图片描述。')
        check()
        const references = authorizedReferences(host, referenceIds(args))
        const images = references.map((item, index) => referenceDataUrl(host, item, index + 1))

        const url = await requestImage(host.cloud, prompt, images, combined)
        check()
        const { data, mimeType } = decodeImage(url)

        const dir = host.workDir()
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const path = join(dir, `image-${randomUUID()}.${EXT[mimeType]}`)
        // 独占创建：不覆盖工作目录里的任何已有文件。
        const fd = openSync(path, 'wx', 0o600)
        try {
          writeSync(fd, data)
        } finally {
          closeSync(fd)
        }
        try {
          check()
          const item = host.library.attach({
            ownerId: host.ownerId,
            botId: host.botId,
            srcPath: path,
            source: 'main',
            sessionId: host.sessionId,
          })
          const card = cardOf(item)
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, message: `图片已交付：${item.id}。继续编辑用此 imageId。`, items: [card] }) }],
            details: { libraryItems: [card] },
          }
        } finally {
          // 资料库已复制一份，工作目录里的临时文件不再需要。
          try { unlinkSync(path) } catch { /* 尽力清理 */ }
        }
      } catch (error) {
        if (combined.aborted) {
          throw new ImageError(signal?.aborted ? '图片请求已取消。' : '图片请求超时，请勿自动重试。')
        }
        if (error instanceof ImageError) throw error
        throw new ImageError(`图片生成或保存失败：${error instanceof Error ? error.message : '未知错误'}。请勿自动重试。`)
      }
    },
  }

  return [tool]
}
