import { describe, expect, test } from 'bun:test'
import { normalizeAgentFollowUpMode } from '../../types/settings'
import { resolveComposerEnterAction, resolveFollowUpDispatch } from './agent-steering'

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
