import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import { serializeCodexCredentials } from '@proma/shared'

type ChannelManagerModule = typeof import('./channel-manager')

let channelManager: ChannelManagerModule
let tempHome: string
const originalHome = process.env.HOME
const originalPromaDev = process.env.PROMA_DEV

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? tempHome, 'Library', 'Application Support'),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
  shell: {
    openExternal: async () => undefined,
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

function writeChannels(channels: unknown[], extra: Record<string, unknown> = {}): void {
  const configDir = join(tempHome, '.proma')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(
    join(configDir, 'channels.json'),
    JSON.stringify({ version: 2, channels, ...extra }),
    'utf-8',
  )
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-channel-runtime-key-'))
  process.env.HOME = tempHome
  process.env.PROMA_DEV = '0'
  channelManager = await import('./channel-manager')
})

beforeEach(() => {
  rmSync(join(tempHome, '.proma'), { recursive: true, force: true })
})

afterAll(() => {
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('渠道运行时认证解析', () => {
  test('Given ChatGPT OAuth 渠道 When 解析运行时 key Then 返回 access token 而不是凭据 JSON', async () => {
    writeChannels([
      {
        id: 'codex-channel',
        name: 'ChatGPT',
        provider: 'openai-codex',
        baseUrl: '',
        apiKey: serializeCodexCredentials({
          access: 'oauth-access-token',
          refresh: 'oauth-refresh-token',
          expires: Date.now() + 3_600_000,
        }),
        models: [],
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ])

    await expect(channelManager.resolveChannelRuntimeApiKey('codex-channel'))
      .resolves.toBe('oauth-access-token')
  })

  test('Given 普通渠道 When 解析运行时 key Then 返回解密后的 API Key', async () => {
    writeChannels([
      {
        id: 'api-key-channel',
        name: 'Anthropic',
        provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'plain-api-key',
        models: [],
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ])

    await expect(channelManager.resolveChannelRuntimeApiKey('api-key-channel'))
      .resolves.toBe('plain-api-key')
  })
})

describe('DeepSeek 预设渠道', () => {
  const deepSeekChannel = {
    id: 'deepseek-channel',
    name: 'DeepSeek',
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/anthropic',
    apiKey: '',
    models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', enabled: true }],
    enabled: false,
    createdAt: 1,
    updatedAt: 1,
  }

  function readRawConfig(): { channels: unknown[]; deepseekPresetSeeded?: boolean } {
    return JSON.parse(readFileSync(join(tempHome, '.proma', 'channels.json'), 'utf-8'))
  }

  test('Given 全新空配置 When 列出渠道 Then 自动创建 DeepSeek 预设且只创建一次', () => {
    writeChannels([])

    const first = channelManager.listChannels()
    expect(first.filter((c) => c.provider === 'deepseek')).toHaveLength(1)
    expect(readRawConfig().deepseekPresetSeeded).toBe(true)

    channelManager.listChannels()
    expect(readRawConfig().channels).toHaveLength(1)
  })

  test('Given 新建的 DeepSeek 预设 When 删除后再列出 Then 不会被重新补回', () => {
    writeChannels([])
    const deepseek = channelManager.listChannels().find((c) => c.provider === 'deepseek')!

    channelManager.deleteChannel(deepseek.id)

    expect(channelManager.listChannels().some((c) => c.provider === 'deepseek')).toBe(false)
    expect(readRawConfig().channels).toHaveLength(0)
  })

  test('Given 已有 DeepSeek 渠道的旧配置（无标记）When 删除后再列出 Then 补记标记且不再补回', () => {
    writeChannels([deepSeekChannel])

    const before = channelManager.listChannels()
    expect(before).toHaveLength(1)
    expect(readRawConfig().deepseekPresetSeeded).toBe(true)

    channelManager.deleteChannel(deepSeekChannel.id)

    expect(channelManager.listChannels()).toHaveLength(0)
    expect(readRawConfig().channels).toHaveLength(0)
  })

  test('Given 已标记且没有 DeepSeek 的配置 When 列出渠道 Then 不补回', () => {
    writeChannels([], { deepseekPresetSeeded: true })

    expect(channelManager.listChannels()).toHaveLength(0)
  })
})
