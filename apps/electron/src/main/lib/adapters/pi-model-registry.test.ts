import { describe, expect, test } from 'bun:test'
import { clampThinkingLevel, streamSimple, type Api, type Model } from '@earendil-works/pi-ai/compat'
import type { AgentThinkingLevel, ProviderType } from '@proma/shared'
import type { PiAgentQueryOptions } from './pi-agent-adapter'
import { buildModel, getCodexCatalogModels, resolvePiReasoningCapability } from './pi-model-registry'

type PiSdk = Parameters<typeof buildModel>[0]
type PiModel = Model<Api>

interface RegisteredProvider {
  models: PiModel[]
}

/**
 * 只实现 buildModel 用到的 ModelRuntime 子集：记录 registerProvider 的模型条目并原样返回，
 * 避免测试读取 ~/.pi 下的认证与模型配置。
 */
function createStubSdk(): PiSdk {
  const providers = new Map<string, RegisteredProvider>()
  const runtime = {
    registerProvider(name: string, config: RegisteredProvider) {
      providers.set(name, config)
    },
    getModel(name: string, id: string): PiModel | undefined {
      const model = providers.get(name)?.models.find((candidate) => candidate.id === id)
      return model ? { ...model, provider: name } : undefined
    },
  }
  return { ModelRuntime: { create: async () => runtime } } as unknown as PiSdk
}

async function buildTestModel(provider: ProviderType, model: string, baseUrl: string): Promise<PiModel> {
  const input = {
    provider,
    model,
    baseUrl,
    apiKey: 'test-key',
    sessionId: 'gemini-4-test',
    channelName: 'Memtensor',
  } as PiAgentQueryOptions
  return (await buildModel(createStubSdk(), input)).model as PiModel
}

const PAYLOAD_CAPTURED = 'payload-captured'

/**
 * 按 Pi Agent 的实际流程构造一次请求：先用 clampThinkingLevel 收敛会话档位，
 * off 时不传 reasoning；在 onPayload 钩子里截获请求体后中止，不发出任何网络请求。
 */
async function capturePayload(model: PiModel, sessionLevel: AgentThinkingLevel): Promise<Record<string, unknown>> {
  const level = clampThinkingLevel(model, sessionLevel)
  let captured: Record<string, unknown> | undefined
  const stream = streamSimple(model, {
    systemPrompt: 'You are a test assistant.',
    messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
  }, {
    apiKey: 'test-key',
    ...(level === 'off' ? {} : { reasoning: level }),
    onPayload: (params) => {
      captured = JSON.parse(JSON.stringify(params)) as Record<string, unknown>
      throw new Error(PAYLOAD_CAPTURED)
    },
  })
  const result = await stream.result()
  expect(result.errorMessage ?? '').toContain(PAYLOAD_CAPTURED)
  if (!captured) throw new Error('未截获请求体')
  return captured
}

describe('MiniMax M4 在 Memtensor 渠道中的 Pi 注册与发包', () => {
  const baseUrl = 'https://api-int.memtensor.cn/v1/messages'
  const modelId = 'MiniMax/MiniMax-M4'

  test('Given 原有 Messages 渠道 When 注册 M4 Then 保留线上的模型 ID 并改走 Chat Completions', async () => {
    const model = await buildTestModel('anthropic-compatible', modelId, baseUrl)
    expect(model.id).toBe(modelId)
    expect(model.api).toBe('openai-completions')
    expect(model.baseUrl).toBe('https://api-int.memtensor.cn/v1')
    expect(model.contextWindow).toBe(1_000_000)
    expect(model.maxTokens).toBe(262_144)
    expect(model.reasoning).toBe(true)
    expect(await resolvePiReasoningCapability('anthropic-compatible', modelId, baseUrl)).toEqual({
      source: 'profile', levels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultLevel: 'high',
    })

    for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(clampThinkingLevel(model, level)).toBe(level)
      const payload = await capturePayload(model, level)
      expect(payload).toMatchObject({ model: modelId, max_tokens: 262_144, reasoning_effort: level })
      for (const field of ['thinking', 'output_config', 'store', 'max_completion_tokens']) {
        expect(payload).not.toHaveProperty(field)
      }
      expect(payload.messages).toContainEqual({ role: 'system', content: 'You are a test assistant.' })
    }
  })

  test('Given 另一个 Messages 模型或中转 When 注册 Then 不改变当前协议', async () => {
    const otherModel = await buildTestModel('anthropic-compatible', 'qwen4-max', baseUrl)
    expect(otherModel.api).toBe('anthropic-messages')
    expect(otherModel.baseUrl).toBe('https://api-int.memtensor.cn')
    const otherGateway = await buildTestModel('anthropic-compatible', modelId, 'https://other.example/v1/messages')
    expect(otherGateway.api).toBe('anthropic-messages')
  })
})

const GEMINI_4_MODELS = ['gemini-4-argon', 'gemini-4-carbon'] as const
const GEMINI_4_THINKING_LEVEL_MAP = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null }

describe('Gemini 4 在 Google 原生协议下的 Pi 注册', () => {
  for (const modelId of GEMINI_4_MODELS) {
    test(`Given ${modelId} When 注册 google 渠道 Then 1,048,576 / 65,536 且只开放 low/medium/high`, async () => {
      const model = await buildTestModel('google', modelId, 'https://api-int.memtensor.cn')
      expect(model.api).toBe('google-generative-ai')
      expect(model.baseUrl).toBe('https://api-int.memtensor.cn/v1beta')
      expect(model.contextWindow).toBe(1_048_576)
      expect(model.maxTokens).toBe(65_536)
      expect(model.reasoning).toBe(true)
      expect(model.thinkingLevelMap).toEqual(GEMINI_4_THINKING_LEVEL_MAP)
      expect(model.input).toEqual(['text', 'image'])
    })

    test(`Given ${modelId} When 会话档位 medium Then 请求体写入 thinkingConfig.thinkingLevel=MEDIUM`, async () => {
      const model = await buildTestModel('google', modelId, 'https://api-int.memtensor.cn')
      const payload = await capturePayload(model, 'medium')
      expect(payload.model).toBe(modelId)
      const config = payload.config as Record<string, unknown>
      expect(config.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'MEDIUM' })
      expect(config.maxOutputTokens).toBe(65_536)
    })
  }

  test('Given 沿用的旧档位 xhigh / off When 构造请求 Then 分别收敛为 HIGH / LOW，不会报错', async () => {
    const model = await buildTestModel('google', 'gemini-4-argon', 'https://api-int.memtensor.cn')
    const high = await capturePayload(model, 'xhigh')
    expect((high.config as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' })
    const low = await capturePayload(model, 'off')
    expect((low.config as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' })
  })

  test('Given google 渠道 When 解析会话 capability Then 展示 low/medium/high、默认 medium', async () => {
    for (const modelId of GEMINI_4_MODELS) {
      expect(await resolvePiReasoningCapability('google', modelId)).toEqual({
        source: 'profile',
        levels: ['low', 'medium', 'high'],
        defaultLevel: 'medium',
      })
    }
  })
})

describe('Gemini 4 Neon 通过 Pi 与 Google SDK 发出原生思考档位', () => {
  test('Given Google 渠道 When 使用四档发请求 Then HTTP 请求体分别发送 LOW / MEDIUM / HIGH / XHIGH', async () => {
    const requests: Array<{ pathname: string; body: Record<string, unknown> }> = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        requests.push({
          pathname: new URL(request.url).pathname,
          body: await request.json() as Record<string, unknown>,
        })
        return new Response('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    try {
      const modelId = 'gemini-4-neon'
      const model = await buildTestModel('google', modelId, server.url.origin)
      expect(model.contextWindow).toBe(1_048_576)
      expect(model.maxTokens).toBe(65_536)
      expect(model.thinkingLevelMap?.xhigh).toBe('xhigh')
      expect(await resolvePiReasoningCapability('google', modelId)).toEqual({
        source: 'pi-catalog', levels: ['low', 'medium', 'high', 'xhigh'], defaultLevel: 'high',
      })
      for (const level of ['low', 'medium', 'high', 'xhigh'] as const) {
        const stream = streamSimple(model, {
          messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
        }, { apiKey: 'test-key', reasoning: level, signal: AbortSignal.timeout(2_000) })
        expect((await stream.result()).stopReason).toBe('stop')
      }
      expect(requests).toHaveLength(4)
      for (const [index, apiLevel] of ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'].entries()) {
        expect(requests[index]?.pathname).toBe('/v1beta/models/gemini-4-neon:streamGenerateContent')
        expect(requests[index]?.body.generationConfig).toMatchObject({
          maxOutputTokens: 65_536,
          thinkingConfig: { includeThoughts: true, thinkingLevel: apiLevel },
        })
        const { thinkingConfig } = requests[index]?.body.generationConfig as { thinkingConfig: object }
        expect(thinkingConfig).not.toHaveProperty('thinkingBudget')
      }
    } finally {
      server.stop(true)
    }
  }, 10_000)
})

describe('Gemini 4 在 Anthropic 兼容协议下的 Pi 注册', () => {
  const baseUrl = 'https://api-int.memtensor.cn/v1/messages'

  for (const modelId of GEMINI_4_MODELS) {
    test(`Given ${modelId} When 注册 anthropic-compatible 渠道 Then 尺寸固定且声明为不可调推理`, async () => {
      const model = await buildTestModel('anthropic-compatible', modelId, baseUrl)
      expect(model.api).toBe('anthropic-messages')
      expect(model.contextWindow).toBe(1_048_576)
      expect(model.maxTokens).toBe(65_536)
      expect(model.reasoning).toBe(false)
      expect(model.thinkingLevelMap).toBeUndefined()
    })

    test(`Given ${modelId} When 解析会话 capability Then 不展示思考档位`, async () => {
      expect(await resolvePiReasoningCapability('anthropic-compatible', modelId)).toBeUndefined()
    })
  }

  for (const level of ['xhigh', 'high', 'medium', 'off'] as const) {
    test(`Given 会话沿用 ${level} When 构造请求 Then 不出现 thinking / output_config，也不加 interleaved beta`, async () => {
      const model = await buildTestModel('anthropic-compatible', 'gemini-4-argon', baseUrl)
      expect(clampThinkingLevel(model, level)).toBe('off')
      const payload = await capturePayload(model, level)
      expect(payload.model).toBe('gemini-4-argon')
      expect(payload.max_tokens).toBe(65_536)
      expect(payload).not.toHaveProperty('thinking')
      expect(payload).not.toHaveProperty('output_config')
      expect(JSON.stringify(payload.betas ?? [])).not.toContain('interleaved-thinking')
    })
  }

  test('Given 未经收敛直接传入 reasoning=xhigh When 构造请求 Then 仍不发送思考字段', async () => {
    const model = await buildTestModel('anthropic-compatible', 'gemini-4-carbon', baseUrl)
    let captured: Record<string, unknown> | undefined
    const stream = streamSimple(model, {
      messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
    }, {
      apiKey: 'test-key',
      reasoning: 'xhigh',
      onPayload: (params) => {
        captured = JSON.parse(JSON.stringify(params)) as Record<string, unknown>
        throw new Error(PAYLOAD_CAPTURED)
      },
    })
    await stream.result()
    expect(captured).toBeDefined()
    expect(captured).not.toHaveProperty('thinking')
    expect(captured).not.toHaveProperty('output_config')
  })
})

describe('非 Gemini 4 模型不受影响', () => {
  test('Given anthropic-compatible 的 Claude 模型 When 注册 Then 仍按 catalog 声明推理能力，请求保留 thinking', async () => {
    const model = await buildTestModel('anthropic-compatible', 'claude-opus-4-6', 'https://api.example.com')
    expect(model.reasoning).toBe(true)
    // 对照：同一截获方式能看到推理模型的 thinking 字段，证明上面的「不出现」断言有效。
    const payload = await capturePayload(model, 'high')
    expect(payload).toHaveProperty('thinking')
  })

  test('Given google 渠道的 Gemini 3.7 Flash When 注册 Then minimal 仍被排除', async () => {
    const capability = await resolvePiReasoningCapability('google', 'gemini-3.7-flash')
    expect(capability?.levels).not.toContain('minimal')
  })
})

const QWEN4_MAX_THINKING_LEVEL_MAP = {
  minimal: 'low',
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
}

describe('Qwen4 Max 的 Pi 注册', () => {
  const anthropicBaseUrl = 'https://api-int.memtensor.cn/v1/messages'

  test('Given anthropic-compatible 渠道 When 注册 Then 1M / 262144、adaptive 档位与原生视觉', async () => {
    const model = await buildTestModel('anthropic-compatible', 'qwen4-max', anthropicBaseUrl)
    expect(model.api).toBe('anthropic-messages')
    expect(model.contextWindow).toBe(1_000_000)
    expect(model.maxTokens).toBe(262_144)
    expect(model.reasoning).toBe(true)
    expect(model.thinkingLevelMap).toEqual(QWEN4_MAX_THINKING_LEVEL_MAP)
    expect((model.compat as { forceAdaptiveThinking?: boolean } | undefined)?.forceAdaptiveThinking).toBe(true)
    expect(model.input).toEqual(['text', 'image'])
  })

  test('Given anthropic-compatible 渠道 When 解析 capability Then off/low/high/xhigh、默认 high', async () => {
    expect(await resolvePiReasoningCapability('anthropic-compatible', 'qwen4-max')).toEqual({
      source: 'profile',
      levels: ['off', 'low', 'high', 'xhigh'],
      defaultLevel: 'high',
    })
  })

  for (const [level, effort] of [['low', 'low'], ['high', 'high'], ['xhigh', 'xhigh']] as const) {
    test(`Given 会话档位 ${level} When 构造 Anthropic 请求 Then 发送 adaptive + output_config.effort=${effort}`, async () => {
      const model = await buildTestModel('anthropic-compatible', 'qwen4-max', anthropicBaseUrl)
      const payload = await capturePayload(model, level)
      expect(payload.model).toBe('qwen4-max')
      expect(payload.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
      expect(payload.output_config).toEqual({ effort })
      expect(payload.max_tokens).toBe(262_144)
      // adaptive 路径不再下发 budget，避免网关的 max_tokens 必须大于 thinking_budget 约束。
      expect(JSON.stringify(payload.thinking)).not.toContain('budget_tokens')
    })
  }

  test('Given 关闭思考 When 构造 Anthropic 请求 Then 只发 thinking disabled', async () => {
    const model = await buildTestModel('anthropic-compatible', 'qwen4-max', anthropicBaseUrl)
    const payload = await capturePayload(model, 'off')
    expect(payload.thinking).toEqual({ type: 'disabled' })
    expect(payload).not.toHaveProperty('output_config')
  })

  test('Given qwen 渠道（OpenAI 兼容）When 构造请求 Then 发送 reasoning_effort 且 off 映射 none', async () => {
    const model = await buildTestModel('qwen', 'qwen4-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1')
    expect(model.api).toBe('openai-completions')
    expect(model.contextWindow).toBe(1_000_000)
    expect(model.maxTokens).toBe(262_144)

    const xhigh = await capturePayload(model, 'xhigh')
    expect(xhigh.reasoning_effort).toBe('xhigh')

    const off = await capturePayload(model, 'off')
    expect(off.reasoning_effort).toBe('none')
  })

  test('Given qwen-token-plan 渠道 When 解析 capability Then 不展示档位', async () => {
    expect(await resolvePiReasoningCapability('qwen-token-plan', 'qwen4-max')).toBeUndefined()
  })

  test('Given qwen-token-plan 渠道 When 构造请求 Then 不继承其他渠道的思考参数', async () => {
    const model = await buildTestModel(
      'qwen-token-plan',
      'qwen4-max',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1/messages',
    )
    expect(model.reasoning).toBe(false)
    expect(model.thinkingLevelMap).toBeUndefined()
    expect((model.compat as { forceAdaptiveThinking?: boolean } | undefined)?.forceAdaptiveThinking).toBeUndefined()
    const payload = await capturePayload(model, 'high')
    expect(payload).not.toHaveProperty('output_config')
    expect(payload).not.toHaveProperty('thinking')
  })
})

describe('GPT-6.3 Astra 在 Memtensor 渠道中的 Pi 注册与发包', () => {
  const memtensorResponsesBaseUrl = 'https://api-int.memtensor.cn/v1'
  const modelId = 'gpt-6.3-astra'
  const GPT_63_THINKING_LEVEL_MAP = { off: 'low', minimal: 'low', xhigh: 'xhigh', max: 'max' }

  test('Given Memtensor Responses 渠道 When 注册 6.3 Astra Then 开推理、带 Astra 档位映射且窗口 272K', async () => {
    const model = await buildTestModel('openai-responses', modelId, memtensorResponsesBaseUrl)
    expect(model.api).toBe('openai-responses')
    expect(model.reasoning).toBe(true)
    expect(model.thinkingLevelMap).toEqual(GPT_63_THINKING_LEVEL_MAP)
    expect((model.compat as { supportsReasoningEffort?: boolean } | undefined)?.supportsReasoningEffort).toBe(true)
    expect(model.contextWindow).toBe(272_000)
    expect(await resolvePiReasoningCapability('openai-responses', modelId)).toEqual({
      source: 'profile',
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'low',
    })
  })

  test('Given Codex OAuth 目录 When 补齐 6.3 Astra Then 带 Astra 档位、272K 窗口与 128K 输出', async () => {
    const models = await getCodexCatalogModels()
    const model = models.find((candidate) => candidate.id === 'gpt-6.3-astra')
    expect(model).toBeDefined()
    expect(model?.name).toBe('GPT-6.3 Astra')
    expect(model?.api).toBe('openai-codex-responses')
    expect(model?.reasoning).toBe(true)
    expect(model?.thinkingLevelMap).toEqual(GPT_63_THINKING_LEVEL_MAP)
    expect(model?.contextWindow).toBe(272_000)
    expect(model?.maxTokens).toBe(128_000)
    expect(model?.compat).toMatchObject({
      supportsOpenAIGrammarTools: true,
      supportsAdditionalTools: true,
      supportsToolSearch: true,
      supportsMidConvoSystemMessages: true,
      supportsMidConvoEffort: true,
    })
  })

  test('Given 会话档位 When 构造 Responses 请求 Then 每档写入对应 reasoning.effort', async () => {
    const model = await buildTestModel('openai-responses', modelId, memtensorResponsesBaseUrl)
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(clampThinkingLevel(model, level)).toBe(level)
      const payload = await capturePayload(model, level)
      expect(payload.model).toBe(modelId)
      expect(payload.reasoning).toMatchObject({ effort: level })
    }
    // off 归一为 low，避免 Astra 因关闭思考而失去推理能力。
    expect((await capturePayload(model, 'off')).reasoning).toMatchObject({ effort: 'low' })
  })
})

describe('GPT-6.2 Sol / Astra 的 Pi 注册', () => {
  const memtensorOpenAiBaseUrl = 'https://api-int.memtensor.cn/v1'
  const GPT_62_THINKING_LEVEL_MAP = { off: 'low', minimal: 'low', xhigh: 'xhigh', max: 'max' }

  for (const [modelId, contextWindow] of [['gpt-6.2-sol', 500_000], ['gpt-6.2-astra', 372_000]] as const) {
    test(`Given ${modelId} When 注册 custom 渠道 Then 开推理、带档位映射且窗口按 Codex 基线`, async () => {
      const model = await buildTestModel('custom', modelId, memtensorOpenAiBaseUrl)
      expect(model.api).toBe('openai-completions')
      expect(model.reasoning).toBe(true)
      expect(model.thinkingLevelMap).toEqual(GPT_62_THINKING_LEVEL_MAP)
      expect((model.compat as { supportsReasoningEffort?: boolean } | undefined)?.supportsReasoningEffort).toBe(true)
      expect(model.contextWindow).toBe(contextWindow)
    })
  }

  test('Given GPT-6.2 When 解析 capability Then 与 Astra 同档位、默认 low', async () => {
    expect(await resolvePiReasoningCapability('custom', 'gpt-6.2-astra')).toEqual({
      source: 'profile',
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'low',
    })
  })

  test('Given 会话档位 off When 构造请求 Then reasoning_effort 归一为 low', async () => {
    const model = await buildTestModel('custom', 'gpt-6.2-sol', memtensorOpenAiBaseUrl)
    const payload = await capturePayload(model, 'off')
    expect(payload.reasoning_effort).toBe('low')
  })
})
