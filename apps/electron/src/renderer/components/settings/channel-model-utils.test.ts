import { describe, expect, test } from 'bun:test'
import type { ChannelModel } from '@proma/shared'
import { dedupeChannelModels, normalizeModelKey } from './channel-model-utils'

describe('dedupeChannelModels', () => {
  test('Given 拉取条目未启用、手动条目已启用 Then 合并为一条已启用且保留手动显示名', () => {
    const models: ChannelModel[] = [
      { id: 'claude-opus-5-5', name: 'claude-opus-5-5', enabled: false },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true, source: 'manual' },
    ]

    expect(dedupeChannelModels(models)).toEqual([
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', enabled: true, source: 'manual' },
    ])
  })

  test('Given 拉取条目已启用、手动条目未启用 Then 合并为已启用且保留手动显示名', () => {
    const models: ChannelModel[] = [
      { id: 'deepseek-v4.1-flash-1017', name: 'deepseek-v4.1-flash-1017', enabled: true },
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', enabled: false, source: 'manual' },
    ]

    expect(dedupeChannelModels(models)).toEqual([
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', enabled: true, source: 'manual' },
    ])
  })

  test('Given 大小写或空白不同的同一模型 Then 合并为首次出现位置的一条', () => {
    const models: ChannelModel[] = [
      { id: 'Kimi-K3', name: 'Kimi K3', enabled: false, source: 'fetched' },
      { id: 'other-model', name: 'Other', enabled: false, source: 'fetched' },
      { id: ' kimi-k3 ', name: 'kimi-k3', enabled: true },
    ]

    const deduped = dedupeChannelModels(models)
    expect(deduped).toHaveLength(2)
    expect(deduped[0]).toEqual({ id: 'Kimi-K3', name: 'Kimi K3', enabled: true, source: 'fetched' })
    expect(deduped[1]).toEqual({ id: 'other-model', name: 'Other', enabled: false, source: 'fetched' })
  })

  test('Given 无重复条目 Then 原样返回新数组', () => {
    const models: ChannelModel[] = [
      { id: 'kimi-k3', name: 'Kimi K3', enabled: true, source: 'manual' },
      { id: 'MiniMax/MiniMax-M4', name: 'MiniMax M4', enabled: true, source: 'manual' },
    ]

    const deduped = dedupeChannelModels(models)
    expect(deduped).toEqual(models)
    expect(deduped).not.toBe(models)
  })
})

describe('normalizeModelKey', () => {
  test('去掉首尾空白并转小写', () => {
    expect(normalizeModelKey('  Kimi-K3 ')).toBe('kimi-k3')
  })
})
