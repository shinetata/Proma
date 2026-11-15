import { describe, expect, test } from 'bun:test'
import { AnthropicAdapter } from './anthropic-adapter.ts'
import { OpenAIAdapter } from './openai-adapter.ts'

const anthropicAdapter = new AnthropicAdapter('anthropic-compatible')
const openaiAdapter = new OpenAIAdapter('openai')

function buildAnthropicTitle(prompt: string, thinkingLevel: 'low' | 'off' | undefined) {
  return anthropicAdapter.buildTitleRequest({
    baseUrl: 'https://api-int.memtensor.cn/v1/messages',
    apiKey: 'sk-test',
    modelId: 'deepseek-v4.1-flash-1017',
    prompt,
    ...(thinkingLevel ? { thinkingLevel } : {}),
  })
}

describe('标题请求的思考参数', () => {
  test('Given DeepSeek v4 标题请求 When 指定 low 档位 Then 发 enabled + output_config.effort=low', () => {
    const request = buildAnthropicTitle('根据用户消息生成标题', 'low')
    const body = JSON.parse(request.body) as Record<string, unknown>

    expect(body.thinking).toEqual({ type: 'enabled' })
    expect(body.output_config).toEqual({ effort: 'low' })
    // 开思考后 50 tokens 会被思考内容吃掉，必须给足预算让正文产出。
    expect(body.max_tokens).toBe(2048)
  })

  test('Given DeepSeek v4 标题请求 When 未指定档位 Then 保持显式禁用思考', () => {
    const request = buildAnthropicTitle('根据用户消息生成标题', undefined)
    const body = JSON.parse(request.body) as Record<string, unknown>

    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.output_config).toBeUndefined()
  })

  test('Given OpenAI 协议的 DeepSeek 标题请求 When 指定 low 档位 Then 携带 reasoning_effort=low', () => {
    const request = openaiAdapter.buildTitleRequest({
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test',
      modelId: 'deepseek-v4.1-flash-1017',
      prompt: '根据用户消息生成标题',
      thinkingLevel: 'low',
    })
    const body = JSON.parse(request.body) as Record<string, unknown>

    expect(body.reasoning_effort).toBe('low')
  })

  test('Given 非 reasoning 模型 When 指定 low 档位 Then 不发送 reasoning 参数', () => {
    const request = openaiAdapter.buildTitleRequest({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      modelId: 'gpt-4.1-mini',
      prompt: '根据用户消息生成标题',
      thinkingLevel: 'low',
    })
    const body = JSON.parse(request.body) as Record<string, unknown>

    expect(body.reasoning_effort).toBeUndefined()
  })
})
