import { describe, expect, test } from 'bun:test'
import { isOfficialAnthropicMessagesBaseUrl, resolvePiPromptCacheRetention } from './pi-prompt-cache-retention'

const claudeModel = {
  api: 'anthropic-messages',
  id: 'claude-opus-5-5',
  baseUrl: 'https://api-int.memtensor.cn/v1/messages',
  promptCache: { short: 300, long: 3600 },
}

describe('isOfficialAnthropicMessagesBaseUrl', () => {
  test('Given 官方端点 Then 为真', () => {
    expect(isOfficialAnthropicMessagesBaseUrl('https://api.anthropic.com/v1/messages')).toBe(true)
  })

  test('Given 第三方中转或空值 Then 为假', () => {
    expect(isOfficialAnthropicMessagesBaseUrl('https://api-int.memtensor.cn/v1/messages')).toBe(false)
    expect(isOfficialAnthropicMessagesBaseUrl(undefined)).toBe(false)
    expect(isOfficialAnthropicMessagesBaseUrl('not a url')).toBe(false)
  })
})

describe('resolvePiPromptCacheRetention', () => {
  test('Given 第三方 Claude 中转 Then 使用 1 小时缓存', () => {
    expect(resolvePiPromptCacheRetention(claudeModel, 'claude-opus-5-5', undefined)).toBe('long')
  })

  test('Given 官方 Anthropic 端点 Then 保留默认 5 分钟缓存', () => {
    expect(resolvePiPromptCacheRetention({
      ...claudeModel,
      baseUrl: 'https://api.anthropic.com/v1/messages',
    }, 'claude-opus-5-5', undefined)).toBeUndefined()
  })

  test('Given 非 Claude 或非 Anthropic 协议 Then 不介入', () => {
    expect(resolvePiPromptCacheRetention({
      ...claudeModel,
      api: 'openai-responses',
    }, 'gpt-6-astra', undefined)).toBeUndefined()
    expect(resolvePiPromptCacheRetention(claudeModel, 'deepseek-v4.1-flash-1017', undefined)).toBeUndefined()
  })

  test('Given 目录只声明 5 分钟缓存 Then 不发 1h', () => {
    expect(resolvePiPromptCacheRetention({
      ...claudeModel,
      promptCache: { short: 300 },
    }, 'claude-opus-5-5', undefined)).toBeUndefined()
  })

  test('Given 非 Anthropic 协议渠道 Then 不介入', () => {
    expect(resolvePiPromptCacheRetention({ ...claudeModel, baseUrl: 'https://api.proma.cool' }, 'claude-opus-5-5', undefined, 'proma')).toBeUndefined()
    expect(resolvePiPromptCacheRetention(claudeModel, 'claude-opus-5-5', undefined, 'deepseek')).toBeUndefined()
    expect(resolvePiPromptCacheRetention(claudeModel, 'claude-opus-5-5', undefined, 'anthropic-compatible')).toBe('long')
  })

  test('Given 环境变量覆盖 Then 按其声明生效', () => {
    expect(resolvePiPromptCacheRetention(claudeModel, 'claude-opus-5-5', {
      PROMA_PROMPT_CACHE_RETENTION: 'short',
    })).toBe('short')
    expect(resolvePiPromptCacheRetention({
      ...claudeModel,
      baseUrl: 'https://api.anthropic.com/v1/messages',
    }, 'claude-opus-5-5', { proma_prompt_cache_retention: 'long' })).toBe('long')
    expect(resolvePiPromptCacheRetention(claudeModel, 'claude-opus-5-5', {
      PROMA_PROMPT_CACHE_RETENTION: 'none',
    })).toBe('none')
  })
})
