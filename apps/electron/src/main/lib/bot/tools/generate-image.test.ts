import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLibraryStore } from '../library-store'
import { createImageTools, decodeImage, IMAGE_TOOL_NAMES, type BotImageCredentials, type BotImageHost } from './generate-image'

/** 满足签名校验的最小 PNG：文件头 + IHDR + IEND。 */
function png(seed = 0): Buffer {
  const ihdr = Buffer.alloc(25)
  ihdr.writeUInt32BE(13, 0)
  ihdr.write('IHDR', 4, 'latin1')
  ihdr.writeUInt32BE(1, 8)
  ihdr.writeUInt32BE(1, 12)
  ihdr[16] = 8
  ihdr[21] = seed
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, iend])
}

const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`

interface Call {
  url: string
  headers: Record<string, string>
  body: { model: string, prompt: string, image?: string | string[], n: number }
}

interface Fixture {
  root: string
  workDir: string
  library: ReturnType<typeof createLibraryStore>
  host: BotImageHost
  calls: Call[]
  state: { enabled: boolean, credentials: BotImageCredentials | null, respond: () => Response }
  cleanup: () => void
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'proma-image-'))
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  const library = createLibraryStore((ownerId, botId) => join(root, 'library', ownerId, botId))
  const calls: Call[] = []
  const state = {
    enabled: true,
    credentials: { apiKey: 'sk-test-secret', apiRoot: 'https://cloud.example' } as BotImageCredentials | null,
    respond: () => Response.json({ images: [dataUrl(png(7))] }),
  }
  return {
    root,
    workDir,
    library,
    calls,
    state,
    host: {
      ownerId: 'local',
      botId: 'bot_00000001',
      sessionId: 'main',
      library,
      workDir: () => workDir,
      settings: () => ({ enabled: state.enabled }),
      cloud: {
        credentials: () => state.credentials,
        fetch: async (url, init) => {
          calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Call['body'] })
          return state.respond()
        },
      },
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** 在库里放一张参考图，sessionId 默认与当前会话相同。 */
function seedImage(f: Fixture, name: string, sessionId = 'main', bytes = png(1)): string {
  const path = join(f.root, name)
  writeFileSync(path, bytes)
  return f.library.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: path, source: 'main', sessionId }).id
}

type Tool = ReturnType<typeof createImageTools>[number]

interface CallableTool {
  execute(id: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{
    content: Array<{ text: string }>
    details: { libraryItems?: Array<Record<string, unknown>> }
  }>
}

async function run(target: Tool, args: Record<string, unknown>, signal = new AbortController().signal) {
  const output = await (target as unknown as CallableTool).execute('call-1', args, signal)
  return { body: JSON.parse(output.content[0]!.text) as Record<string, unknown>, details: output.details }
}

describe('Bot 图片生成工具注册', () => {
  test('Given 没配 Proma Cloud Key 或资料库关闭 When 生成工具 Then 不注册', () => {
    const f = fixture()
    try {
      f.state.credentials = null
      expect(createImageTools(f.host)).toEqual([])
      f.state.credentials = { apiKey: 'k', apiRoot: 'https://cloud.example' }
      f.state.enabled = false
      expect(createImageTools(f.host)).toEqual([])
      f.state.enabled = true
      expect(createImageTools(f.host).map((item) => item.name)).toEqual([...IMAGE_TOOL_NAMES])
    } finally {
      f.cleanup()
    }
  })
})

describe('Bot 生成图片', () => {
  test('Given 只有描述 When 生成 Then 按商业版协议请求并交付到资料库，临时文件清理', async () => {
    const f = fixture()
    try {
      const { body, details } = await run(createImageTools(f.host)[0]!, { prompt: '  一只橘猫  ' })

      expect(f.calls).toHaveLength(1)
      expect(f.calls[0]!.url).toBe('https://cloud.example/api/v1/tools/gpt-image/generate')
      expect(f.calls[0]!.headers.Authorization).toBe('Bearer sk-test-secret')
      expect(f.calls[0]!.body).toEqual({ model: 'gpt-image-2.5-flare', prompt: '一只橘猫', n: 1 })

      const card = (body.items as Array<Record<string, unknown>>)[0]!
      expect(card.mimeType).toBe('image/png')
      expect(card.uri).toBe(`proma-bot://library/local/bot_00000001/${card.id as string}`)
      expect(details.libraryItems).toEqual([card])
      const item = f.library.get('local', 'bot_00000001', card.id as string)!
      expect(item.sessionId).toBe('main')
      expect(item.size).toBe(png(7).length)
      expect(readdirSync(f.workDir)).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 本会话的一张图 When 用 imageId 改图 Then 以 data URL 发送单张参考图', async () => {
    const f = fixture()
    try {
      const id = seedImage(f, 'ref.png')
      await run(createImageTools(f.host)[0]!, { prompt: '换成夜景', imageId: id })
      expect(f.calls[0]!.body.model).toBe('gpt-image-2.5-flare')
      expect(f.calls[0]!.body.image).toBe(dataUrl(png(1)))
    } finally {
      f.cleanup()
    }
  })

  test('Given 两张参考图 When 用 imageIds Then 按顺序发送并切换多图模型', async () => {
    const f = fixture()
    try {
      const a = seedImage(f, 'a.png', 'main', png(2))
      const b = seedImage(f, 'b.png', 'main', png(3))
      await run(createImageTools(f.host)[0]!, { prompt: '把 1 的人放进 2 的背景', imageIds: [b, a] })
      expect(f.calls[0]!.body.model).toBe('gpt-image-2.5-sunburst')
      expect(f.calls[0]!.body.image).toEqual([dataUrl(png(3)), dataUrl(png(2))])
    } finally {
      f.cleanup()
    }
  })

  test('Given 参考图来自其他会话、不是图片、已删除或同时传两种参数 When 生成 Then 拒绝且不发请求', async () => {
    const f = fixture()
    try {
      const other = seedImage(f, 'other.png', 'another-session')
      const textPath = join(f.root, 'a.md')
      writeFileSync(textPath, 'x')
      const doc = f.library.attach({ ownerId: 'local', botId: 'bot_00000001', srcPath: textPath, source: 'main', sessionId: 'main' }).id
      const gone = seedImage(f, 'gone.png')
      f.library.remove('local', 'bot_00000001', gone)
      const ok = seedImage(f, 'ok.png')
      const tool = createImageTools(f.host)[0]!

      await expect(run(tool, { prompt: 'x', imageId: other })).rejects.toThrow('第 1 张参考图不可用')
      await expect(run(tool, { prompt: 'x', imageId: doc })).rejects.toThrow('不可用')
      await expect(run(tool, { prompt: 'x', imageIds: [ok, gone] })).rejects.toThrow('第 2 张参考图不可用')
      await expect(run(tool, { prompt: 'x', imageId: ok, imageIds: [ok] })).rejects.toThrow('只能传一个')
      await expect(run(tool, { prompt: '   ' })).rejects.toThrow('有效的图片描述')
      expect(f.calls).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 参考图入库后被改动 When 生成 Then 发现 sha256 不一致并拒绝', async () => {
    const f = fixture()
    try {
      const id = seedImage(f, 'ref.png')
      const item = f.library.get('local', 'bot_00000001', id)!
      writeFileSync(f.library.itemPath('local', 'bot_00000001', item), png(9))
      await expect(run(createImageTools(f.host)[0]!, { prompt: 'x', imageId: id })).rejects.toThrow('文件已变化')
      expect(f.calls).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 云端返回 401 或 402 When 生成 Then 给出可读原因且不泄露 Key', async () => {
    const f = fixture()
    try {
      const tool = createImageTools(f.host)[0]!
      f.state.respond = () => new Response('unauthorized', { status: 401 })
      await expect(run(tool, { prompt: 'x' })).rejects.toThrow('API Key 无效')
      f.state.respond = () => new Response('no money', { status: 402 })
      const error = await run(tool, { prompt: 'x' }).then(
        () => { throw new Error('应当失败却成功了') },
        (caught: unknown) => caught as Error,
      )
      expect(error.message).toContain('额度不足')
      expect(error.message).not.toContain('sk-test-secret')
      expect(f.library.list('local', 'bot_00000001')).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 云端返回的不是合法图片 When 生成 Then 拒绝且资料库与工作目录都不留文件', async () => {
    const f = fixture()
    try {
      const tool = createImageTools(f.host)[0]!
      f.state.respond = () => Response.json({ images: ['data:image/png;base64,aGVsbG8='] })
      await expect(run(tool, { prompt: 'x' })).rejects.toThrow('无效')
      f.state.respond = () => Response.json({ images: [] })
      await expect(run(tool, { prompt: 'x' })).rejects.toThrow('没有返回图片')
      f.state.respond = () => new Response('<html>', { status: 200 })
      await expect(run(tool, { prompt: 'x' })).rejects.toThrow('JSON')
      expect(f.library.list('local', 'bot_00000001')).toEqual([])
      expect(readdirSync(f.workDir)).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 调用前已取消 When 生成 Then 报已取消且不发请求', async () => {
    const f = fixture()
    try {
      const controller = new AbortController()
      controller.abort()
      await expect(run(createImageTools(f.host)[0]!, { prompt: 'x' }, controller.signal)).rejects.toThrow('已取消')
      expect(f.calls).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  test('Given 生成过程中资料库被关掉 When 拿到图片 Then 不交付', async () => {
    const f = fixture()
    try {
      const tool = createImageTools(f.host)[0]!
      f.state.respond = () => {
        f.state.enabled = false
        return Response.json({ images: [dataUrl(png(7))] })
      }
      await expect(run(tool, { prompt: 'x' })).rejects.toThrow('资料库已关闭')
      expect(f.library.list('local', 'bot_00000001')).toEqual([])
    } finally {
      f.cleanup()
    }
  })
})

describe('云端图片解码', () => {
  test('Given 非规范 base64、不支持的类型或签名不符 When 解码 Then 拒绝', () => {
    expect(decodeImage(dataUrl(png(1))).mimeType).toBe('image/png')
    expect(() => decodeImage(`data:image/gif;base64,${png(1).toString('base64')}`)).toThrow('无效')
    expect(() => decodeImage(`data:image/jpeg;base64,${png(1).toString('base64')}`)).toThrow('无效')
    expect(() => decodeImage(`${dataUrl(png(1))}\n`)).toThrow('无效')
    expect(() => decodeImage('https://example.com/a.png')).toThrow('无效')
  })
})
