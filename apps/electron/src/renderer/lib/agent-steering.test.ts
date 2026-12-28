import { describe, expect, test } from 'bun:test'
import { normalizeAgentFollowUpMode } from '../../types/settings'
import { advanceSteeringProjection, removeSteeringProjection, resolveComposerEnterAction, resolveFollowUpDispatch, settleSteeringRun, type SteeringProjection } from './agent-steering'

const run = { startedAt: 123, runGeneration: 7 }
const pending: SteeringProjection = { message: { id: 'follow-up', text: '先核对前端反馈', createdAt: 125 }, target: run, status: 'sending' }
const keys = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }

describe('运行中消息的编辑器行为', () => {
  test('旧设置默认引导，平台快捷键仅反转本次行为', () => {
    const mode = normalizeAgentFollowUpMode(undefined)
    expect(mode).toBe('steer')
    expect(normalizeAgentFollowUpMode('queue')).toBe('queue')
    expect(normalizeAgentFollowUpMode('invalid')).toBe('steer')
    expect(resolveFollowUpDispatch(mode)).toBe('steer')
    expect(resolveFollowUpDispatch(mode, true)).toBe('after_current')
    expect(resolveFollowUpDispatch('queue', true)).toBe('steer')
    expect(resolveFollowUpDispatch('queue')).toBe('after_current')
  })

  test('Mac 和 Windows 正常发送、换行与单条反转保持独立', () => {
    const mac = { ...keys, metaKey: true, shiftKey: true }
    const windows = { ...keys, ctrlKey: true, shiftKey: true }
    expect(resolveComposerEnterAction(mac, false, true, true)).toBe('invert')
    expect(resolveComposerEnterAction(mac, true, true, true)).toBe('invert')
    expect(resolveComposerEnterAction(mac, false, false, true)).toBe('newline')
    expect(resolveComposerEnterAction(windows, false, true, false)).toBe('invert')
    expect(resolveComposerEnterAction(windows, false, true, true)).toBe('newline')
    expect(resolveComposerEnterAction(keys, false, true, true)).toBe('send')
    expect(resolveComposerEnterAction({ ...keys, shiftKey: true }, false, true, true)).toBe('newline')
    expect(resolveComposerEnterAction({ ...keys, metaKey: true }, true, true, true)).toBe('send')
  })
})

describe('引导消息先回显再确认', () => {
  test('接纳回执只是等待；消费事件才移除投影', () => {
    const waiting = advanceSteeringProjection([pending], pending.message.id, 'waiting')
    expect(waiting[0]?.status).toBe('waiting')
    expect(removeSteeringProjection(waiting, pending.message.id)).toEqual([])
  })

  test('消费先于 IPC 回执时不重新插入投影', () => {
    const consumed = removeSteeringProjection([pending], pending.message.id)
    expect(advanceSteeringProjection(consumed, pending.message.id, 'waiting')).toBe(consumed)
  })

  test('本轮结束后留下可取回的消息，迟到接纳不改回等待', () => {
    const ended = settleSteeringRun([pending], run)
    expect(ended[0]?.status).toBe('not-applied')
    expect(advanceSteeringProjection(ended, pending.message.id, 'waiting')).toBe(ended)
  })

  test('迟到的旧轮完成不会影响新轮，已有正式消息也不会显示为失败', () => {
    const items = [pending]
    expect(settleSteeringRun(items, { ...run, runGeneration: 6 })).toBe(items)
    expect(settleSteeringRun(items, { ...run, messages: [
      { id: pending.message.id, role: 'user', content: pending.message.text, createdAt: 125 },
    ] })).toEqual([])
  })
})
