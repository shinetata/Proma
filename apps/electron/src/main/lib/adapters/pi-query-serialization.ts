/**
 * Pi query 选项的跨进程序列化。
 *
 * utility runtime 路径会把 query 选项经 MessagePort 结构化克隆到 runtime 进程，
 * 函数无法克隆。这里集中登记「已在 runtime 进程内重建」的回调键名：
 * 新增回调必须同时出现在 `RUNTIME_REBUILT_CALLBACK_KEYS` 与
 * `agent-runtime.ts` 的 `utilityInput` 里，否则整个会话会以
 * 「不可序列化的函数」直接失败。
 */

/** runtime 进程会用 sendCallback 重建的回调；序列化时一律剔除。 */
export const RUNTIME_REBUILT_CALLBACK_KEYS = [
  'onSessionId',
  'onPiEntryBindings',
  'onModelResolved',
  'onContextWindow',
  'onRetry',
  'onSkillActivated',
  'onSessionUsage',
  'onCodexOAuthCredentialsRefreshed',
  'onGithubCopilotOAuthCredentialsRefreshed',
  'onXaiOAuthCredentialsRefreshed',
] as const

/** 只在主进程有效、不能跨进程的选项。 */
const MAIN_PROCESS_ONLY_KEYS = ['abortSignal', 'canUseTool'] as const

export function serializeQueryInput(input: object): Record<string, unknown> {
  const source = input as Record<string, unknown>
  const serializable: Record<string, unknown> = {}
  const skipped = new Set<string>([
    ...MAIN_PROCESS_ONLY_KEYS,
    ...RUNTIME_REBUILT_CALLBACK_KEYS,
    'customTools',
  ])
  for (const [key, value] of Object.entries(source)) {
    if (!skipped.has(key)) serializable[key] = value
  }
  // 提前给出可定位的错误，替代 MessagePort 的 "An object could not be cloned."。
  for (const [key, value] of Object.entries(serializable)) {
    if (typeof value === 'function') {
      throw new Error(`Pi query 选项包含不可序列化的函数: ${key}；请改为传纯数据并在 runtime 进程内解析`)
    }
  }
  const rawTools = source.customTools
  const serializedCustomTools = (Array.isArray(rawTools) ? rawTools : []).map((tool) => {
    const { execute: _execute, ...descriptor } = tool as Record<string, unknown>
    return descriptor
  })
  return {
    ...serializable,
    ...(serializedCustomTools.length > 0 ? { customTools: serializedCustomTools } : {}),
  }
}
