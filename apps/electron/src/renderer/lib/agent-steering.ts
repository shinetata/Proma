import type { AgentSubmitOrEnqueueInput } from '@proma/shared'
import type { AgentFollowUpMode } from '@/types/settings'

export type SteeringRunIdentity = AgentSubmitOrEnqueueInput['expectedRun']

export function resolveFollowUpDispatch(mode: AgentFollowUpMode, inverted = false): 'steer' | 'after_current' {
  return (mode === 'steer') !== inverted ? 'steer' : 'after_current'
}

interface ComposerEnterKeys {
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}

export function resolveComposerEnterAction(
  keys: ComposerEnterKeys,
  sendWithCommand: boolean,
  canInvert: boolean,
  isMac: boolean,
): 'send' | 'invert' | 'newline' {
  const hasCommand = keys.metaKey || keys.ctrlKey
  const isPlatformCommand = isMac ? keys.metaKey && !keys.ctrlKey : keys.ctrlKey && !keys.metaKey
  if (canInvert && isPlatformCommand && keys.shiftKey && !keys.altKey) return 'invert'
  return (sendWithCommand ? hasCommand : !keys.shiftKey && !hasCommand) ? 'send' : 'newline'
}
