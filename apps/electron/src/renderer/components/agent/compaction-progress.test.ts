import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import {
  getContextCompactionProgress,
  hasRenderableAssistantTurnContent,
  isCompactionControlHistoryGroup,
  shouldRenderCompactionRunningLine,
  shouldRenderLiveAssistantTurn,
} from './AgentMessages'
import { shouldRetainTaskProgress } from './TaskProgressOverlay'

function systemMessage(fields: Record<string, unknown>): SDKMessage {
  return { type: 'system', ...fields } as unknown as SDKMessage
}

function assistantMessage(): SDKMessage {
  return { type: 'assistant', message: { content: [] } } as unknown as SDKMessage
}

describe('context compaction progress', () => {
  test('keeps the optimistic timer shell until a live assistant turn has visible content', () => {
    const assistantTurn = (content: unknown[], error?: { message: string }) => ({
      type: 'assistant-turn',
      assistantMessages: [{
        type: 'assistant',
        message: { content },
        parent_tool_use_id: null,
        error,
      }],
      turnMessages: [],
    } as Parameters<typeof hasRenderableAssistantTurnContent>[0])

    const emptyTextTurn = assistantTurn([{ type: 'text', text: '' }])
    const contentTurn = assistantTurn([{ type: 'text', text: '开始执行' }])

    expect(hasRenderableAssistantTurnContent(assistantTurn([]))).toBe(false)
    expect(hasRenderableAssistantTurnContent(emptyTextTurn)).toBe(false)
    expect(hasRenderableAssistantTurnContent(assistantTurn([{ type: 'thinking', thinking: '' }]))).toBe(false)
    expect(hasRenderableAssistantTurnContent(assistantTurn([{ type: 'tool_use', name: 'TaskUpdate' }]))).toBe(true)
    expect(hasRenderableAssistantTurnContent(contentTurn)).toBe(true)
    expect(hasRenderableAssistantTurnContent(assistantTurn([{ type: 'tool_use', name: 'Bash' }]))).toBe(true)
    expect(hasRenderableAssistantTurnContent(assistantTurn([{ type: 'custom_block' }]))).toBe(true)
    expect(hasRenderableAssistantTurnContent(assistantTurn([], { message: '请求失败' }))).toBe(true)

    expect(shouldRenderLiveAssistantTurn(emptyTextTurn, true)).toBe(false)
    expect(shouldRenderLiveAssistantTurn(emptyTextTurn, false)).toBe(true)
    expect(shouldRenderLiveAssistantTurn(contentTurn, true)).toBe(true)
  })

  test('hides /compact control messages but keeps compaction results in conversation history', () => {
    expect(isCompactionControlHistoryGroup({
      type: 'user',
      message: { type: 'user', message: { content: [{ type: 'text', text: '/compact' }] } },
    } as never)).toBe(true)
    // success / noop 现在渲染为对话内分隔行，不能再被历史分组过滤掉。
    expect(isCompactionControlHistoryGroup({
      type: 'system',
      message: { type: 'system', subtype: 'compact_boundary' },
    } as never)).toBe(false)
    expect(isCompactionControlHistoryGroup({
      type: 'system',
      message: { type: 'system', subtype: 'status', compact_result: 'noop', message: '无需压缩' },
    } as never)).toBe(false)
    // 压缩中的 system 提示由对话内运行行承载，不重复渲染分隔行。
    expect(isCompactionControlHistoryGroup({
      type: 'system',
      message: { type: 'system', subtype: 'compacting' },
    } as never)).toBe(true)
    expect(isCompactionControlHistoryGroup({
      type: 'user',
      message: { type: 'user', message: { content: [{ type: 'text', text: '继续处理当前任务' }] } },
    } as never)).toBe(false)
  })

  test('shows the inline running line before the SDK emits a compacting message', () => {
    const running = getContextCompactionProgress([], true, undefined)

    expect(running).toMatchObject({
      status: 'running',
      label: '正在压缩中',
    })
    expect(shouldRenderCompactionRunningLine(running)).toBe(true)
    expect(shouldRenderCompactionRunningLine(undefined)).toBe(false)
    expect(shouldRenderCompactionRunningLine({
      status: 'success',
      label: '上下文已压缩',
    })).toBe(false)
  })

  test('does not render the running line after a terminal state is reached', () => {
    expect(shouldRenderCompactionRunningLine(getContextCompactionProgress([], false, {
      status: 'noop',
      message: '当前上下文较小，暂时无需压缩。',
    }))).toBe(false)
  })

  test('maps successful compaction to a terminal state', () => {
    expect(getContextCompactionProgress([
      systemMessage({ subtype: 'compact_boundary', summary: '已完成的工作已整理。' }),
    ], false, undefined)).toMatchObject({
      status: 'success',
      label: '上下文已压缩',
      summary: '已完成的工作已整理。',
    })
  })

  test('does not revive an old compaction boundary after Pi continues with assistant or task work', () => {
    const compactionBoundary = systemMessage({ subtype: 'compact_boundary', summary: '已完成的工作已整理。' })

    expect(getContextCompactionProgress([
      compactionBoundary,
      assistantMessage(),
    ], false, { status: 'success' })).toBeUndefined()
    expect(getContextCompactionProgress([
      compactionBoundary,
      systemMessage({ subtype: 'task_started', task_id: 'continued-task' }),
    ], false, { status: 'success' })).toBeUndefined()
  })

  test('maps a no-op result to a clear terminal state', () => {
    expect(getContextCompactionProgress([
      systemMessage({
        subtype: 'status',
        compact_result: 'noop',
        message: '当前上下文较小，暂时无需压缩。',
      }),
    ], false, undefined)).toMatchObject({
      status: 'noop',
      label: '当前上下文无需压缩',
    })
  })

  test('keeps compaction failures visible with their error details', () => {
    expect(getContextCompactionProgress([
      systemMessage({
        subtype: 'status',
        compact_result: 'failed',
        compact_error: 'provider unavailable',
      }),
    ], false, undefined)).toMatchObject({
      status: 'failed',
      detail: 'provider unavailable',
    })
  })
})

describe('task progress overlay', () => {
  test('only retains finished task progress after the run ends', () => {
    expect(shouldRetainTaskProgress(false, true)).toBe(true)
    expect(shouldRetainTaskProgress(true, true)).toBe(false)
    expect(shouldRetainTaskProgress(false, false)).toBe(false)
  })
})
