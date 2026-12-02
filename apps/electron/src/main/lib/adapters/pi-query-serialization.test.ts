import { describe, expect, test } from 'bun:test'
import { RUNTIME_REBUILT_CALLBACK_KEYS, serializeQueryInput } from './pi-query-serialization'

function withAllCallbacks(): Record<string, unknown> {
  const input: Record<string, unknown> = {
    sessionId: 'session-1',
    prompt: 'hi',
    model: 'claude-opus-5-5',
    permissionMode: 'bypassPermissions',
    canUseTool: async () => ({ behavior: 'allow' }),
    abortSignal: new AbortController().signal,
  }
  for (const key of RUNTIME_REBUILT_CALLBACK_KEYS) input[key] = () => {}
  return input
}

describe('serializeQueryInput', () => {
  test('Given 全部回调都已登记 Then 结果只含纯数据', () => {
    const serialized = serializeQueryInput(withAllCallbacks())
    for (const value of Object.values(serialized)) {
      expect(typeof value).not.toBe('function')
    }
    expect(serialized.prompt).toBe('hi')
    expect(serialized.sessionId).toBe('session-1')
  })

  test('Given 主进程专用选项 Then 一并剔除', () => {
    const serialized = serializeQueryInput(withAllCallbacks())
    expect('canUseTool' in serialized).toBe(false)
    expect('abortSignal' in serialized).toBe(false)
  })

  test('Given 未登记的函数型选项 Then 抛出可定位的错误', () => {
    expect(() => serializeQueryInput({ prompt: 'hi', somethingNew: () => {} }))
      .toThrow(/不可序列化的函数: somethingNew/)
  })

  test('Given 自定义工具 Then 只保留描述、去掉 execute', () => {
    const serialized = serializeQueryInput({
      prompt: 'hi',
      customTools: [{
        name: 'demo',
        description: 'd',
        parameters: { type: 'object', properties: {} },
        execute: () => {},
      }],
    })
    const tools = serialized.customTools as Array<Record<string, unknown>>
    expect(tools).toHaveLength(1)
    expect(tools[0]?.name).toBe('demo')
    expect(tools[0] && 'execute' in tools[0]).toBe(false)
  })
})
