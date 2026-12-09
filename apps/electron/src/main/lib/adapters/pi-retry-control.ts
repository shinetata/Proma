/**
 * Pi native retry 生命周期 → Proma UI 重试事件
 *
 * Pi 自己会在同一 session 内做退避重试；Proma 需要知道它在重试什么、还要重试几次，
 * 才能把「正在恢复」的状态展示给用户。这里负责三件事：
 * 1. `installPromaRetryClassifier` 把 Proma 的失败分类接进 Pi 的重试判定；
 * 2. 把 Pi 的 auto_retry_* 事件翻成 Proma 的 retry 更新；
 * 3. 给每次重试附上 `reasonKind`，供 UI 展示具体原因。
 */

import type { RetryAttempt, RetryReasonKind } from '@proma/shared'
import { isThinkingSignatureError } from '@proma/shared'
import { classifyModelFailure } from '../network/retry-classifier'

/**
 * 前 N 次 Pi native retry 不通知 UI。
 *
 * 取 0 表示从第一次重试开始就展示：重试提示文案已按 reasonKind 说清具体原因
 * （网络中断 / 服务繁忙 / 传输中断），用户看到的是有信息量的状态而不是无意义的跳动；
 * 反过来隐藏前几次会让「已经断了」和「还在等」看起来一样。
 */
export const PI_RETRY_VISIBILITY_THRESHOLD = 0

/** 将 Pi native retry 与当前 renderer stream 绑定，拒绝迟到事件污染下一轮。 */
export interface PiRetryEventContext {
  runStartedAt: number
}

interface PiRetryMetadata {
  attempt: number
  maxAttempts: number
  totalAttempt: number
  maxTotalAttempts: number
  runStartedAt: number
}

export type PiRetryUpdate =
  | ({ status: 'starting'; delaySeconds: number; reason: string; reasonKind: RetryReasonKind; scheduledAt: number } & PiRetryMetadata)
  | ({ status: 'attempt'; attemptData: RetryAttempt } & PiRetryMetadata)
  | ({ status: 'cleared' } & PiRetryMetadata)
  | ({ status: 'failed'; attemptData: RetryAttempt } & PiRetryMetadata)
  | ({ status: 'cancelled'; reason: string; reasonKind: RetryReasonKind } & PiRetryMetadata)

type PiNativeRetryDetails = {
  attempt: number
  maxAttempts?: number
  delayMs?: number
  errorMessage?: string
}

type PiNativeRetryEvent =
  | ({ type: 'auto_retry_start' } & PiNativeRetryDetails)
  | ({ type: 'auto_retry_end'; success: boolean; finalError?: string } & PiNativeRetryDetails)

/**
 * Pi 侧的失败判定入口
 *
 * `_isRetryableError` 是 Pi AgentSession 的私有方法（不在 .d.ts 里导出），
 * 只能在运行时按结构访问；这里用最小接口描述它，避免把 Pi 的内部类型引入本模块。
 */
interface PiRetryClassifierTarget {
  _isRetryableError?: (message: unknown) => boolean
}

/** 仅取 Pi 错误消息里 Proma 关心的两个字段 */
interface PiRetryClassifiableMessage {
  errorMessage?: string
  stopReason?: string
}

export interface PromaRetryClassifierOptions {
  /**
   * 上游以思考块签名错误拒绝请求时调用。返回 true 表示调用方已安排好重试前的思考块剥离，
   * 应由 Pi 在同一 transcript 上原地重试；同一条失败消息可能被询问多次，实现需幂等。
   */
  recoverThinkingSignature?: (failedMessage: object) => boolean
  /**
   * 上游 400 拒绝 `thinking.block_binding` 或 thinking-binding beta 时调用。
   * 实现应关闭后续注入并返回 true，让 Pi 在同一 transcript 上去掉字段后重试一次；
   * 实现需幂等，同一条失败消息可能被询问多次。
   */
  recoverThinkingBinding?: (failedMessage: object, errorMessage: string) => boolean
  /**
   * 流停滞被看门狗中断时调用。Pi 侧这类请求只是 `stopReason: 'aborted'`，默认不会重试；
   * 返回 true 表示调用方希望它在同一 transcript 上重试一次（例如网关把请求路由到了
   * 一个没有命中提示缓存的上游）。实现需幂等，并且必须自行限次。
   */
  recoverStalledStream?: (failedMessage: object) => boolean
  /**
   * 每次遇到失败消息时调用，用于会话级健康检测（连续失败、缓存持续失效）。
   * 返回停止说明表示不应再自动重试。调用方需自行按消息对象去重。
   */
  onFailure?: (failedMessage: object) => { message: string } | undefined
  /**
   * 当前是否应停止自动重试。与 `onFailure` 分离：失败计数可能已在别处（如 message_end）
   * 记录过，但每次重试判定仍需要按当前状态收敛，不能因为“已记录过”就放行。
   */
  shouldStopRetrying?: () => boolean
}

/**
 * Pi native retry 的终态事件门控。
 *
 * Pi 在判定可重试时会先结束一次失败的 agent loop，再在同一 transcript 上 continue。
 * 在确认 `willRetry` 前，调用方不能把 error 或 result 当作最终状态交给外层编排器。
 */
export function createPiRetryTerminalGate<T>(): {
  defer: (error: T) => void
  peek: () => T | undefined
  settle: (willRetry: boolean) => T | undefined
} {
  let pendingError: T | undefined

  return {
    defer(error) {
      pendingError = error
    },
    peek() {
      return pendingError
    },
    settle(willRetry) {
      const terminalError = willRetry ? undefined : pendingError
      pendingError = undefined
      return terminalError
    },
  }
}

/** 对外的失败原因归类，供 UI 与日志使用 */
export function classifyPiRetryReason(errorMessage?: string): RetryReasonKind {
  return classifyModelFailure(errorMessage).reasonKind
}

/**
 * 把 Proma 的失败分类接进 Pi 的重试判定
 *
 * Pi 自己的 `_isRetryableError` 只认它内置的模式库，遇到网关特有错误（例如
 * 积分不足、订阅额度耗尽、代理拦截返回的 HTML 错误页）会反复重试到上限。
 * 这里在 Pi 判定之后再叠加一层：仍以 Pi 判定为兜底，但当错误是
 * `stopReason === 'error'` 且带 `errorMessage` 时，以 Proma 分类为准。
 *
 * 签名错误是 400，按常规分类不可重试；传入 `recoverThinkingSignature` 后由调用方决定是否剥离思考块再重试。
 *
 * 返回 false 表示当前 Pi 版本的 session 上没有这个方法，调用方应记录警告；
 * 此时功能退化为 Pi 原生行为，不影响正常使用。
 */
export function installPromaRetryClassifier(session: unknown, options: PromaRetryClassifierOptions = {}): boolean {
  const target = session as PiRetryClassifierTarget | null | undefined
  const original = target?._isRetryableError
  if (!target || typeof original !== 'function') return false

  target._isRetryableError = function promaRetryClassifier(this: unknown, message: unknown): boolean {
    const piRetryable = original.call(this, message)
    if (!message || typeof message !== 'object') return piRetryable

    const classifiable = message as PiRetryClassifiableMessage
    const errorMessage = typeof classifiable.errorMessage === 'string' ? classifiable.errorMessage : undefined
    // 看门狗中断的流在 Pi 侧没有错误文本，需要在 errorMessage 判定之前放行。
    if (classifiable.stopReason === 'aborted'
      && options.recoverStalledStream
      && options.recoverStalledStream(message)) {
      return true
    }
    if (classifiable.stopReason !== 'error' || !errorMessage) return piRetryable

    if (options.recoverThinkingSignature && isThinkingSignatureError(errorMessage) && options.recoverThinkingSignature(message)) {
      return true
    }
    // 上游拒绝 thinking.block_binding / beta 时关闭注入并原地重试，对齐 Claude Code 的字段降级。
    if (options.recoverThinkingBinding && options.recoverThinkingBinding(message, errorMessage)) {
      return true
    }
    // 会话级健康检测：连续失败或缓存持续失效时不再重试，避免重发同一份完整上下文。
    if (options.onFailure && options.onFailure(message)) {
      return false
    }
    if (options.shouldStopRetrying?.()) {
      return false
    }
    return classifyModelFailure(errorMessage, piRetryable).retryable
  }

  return true
}

function retryMetadata(event: PiNativeRetryDetails, context: PiRetryEventContext): PiRetryMetadata {
  return {
    attempt: event.attempt,
    maxAttempts: event.maxAttempts ?? event.attempt,
    totalAttempt: event.attempt,
    maxTotalAttempts: event.maxAttempts ?? event.attempt,
    runStartedAt: context.runStartedAt,
  }
}

function retryAttempt(event: PiNativeRetryDetails, timestamp: number, errorMessage: string): RetryAttempt {
  return {
    attempt: event.attempt,
    totalAttempt: event.attempt,
    maxTotalAttempts: event.maxAttempts ?? event.attempt,
    timestamp,
    reason: errorMessage,
    reasonKind: classifyPiRetryReason(errorMessage),
    errorMessage,
    // 这里记录的是本次 retry 实际开始前已经等待的退避时间。
    delaySeconds: (event.delayMs ?? 0) / 1_000,
  }
}

/** Pi 0.84 只暴露连续失败段的 attempt；超过阈值才向 UI 展示重试生命周期。 */
function shouldExposePiRetry(event: PiNativeRetryDetails): boolean {
  return event.attempt > PI_RETRY_VISIBILITY_THRESHOLD
}

/**
 * 将 Pi native retry 生命周期转换为 Proma UI 已识别的 retry 事件。
 * 未超过展示阈值的完整生命周期都会被过滤；若最终未恢复，终态 assistant error 仍会正常展示。
 */
export function mapPiNativeRetryEvent(
  event: PiNativeRetryEvent,
  context: PiRetryEventContext,
  timestamp = Date.now(),
): PiRetryUpdate[] {
  if (!shouldExposePiRetry(event)) return []

  const metadata = retryMetadata(event, context)

  if (event.type === 'auto_retry_start') {
    const reason = event.errorMessage ?? '未知错误'
    return [{
      status: 'starting',
      ...metadata,
      scheduledAt: timestamp,
      delaySeconds: (event.delayMs ?? 0) / 1_000,
      reason,
      reasonKind: classifyPiRetryReason(reason),
    }]
  }

  if (event.type === 'auto_retry_end' && event.success) {
    return [{ status: 'cleared', ...metadata }]
  }

  const error = event.type === 'auto_retry_end' ? event.finalError ?? '未知错误' : 'Retry cancelled'

  // 用户主动停止会把 Pi 的重试流程标记为 cancelled；这不是失败，
  // 单独上报可以避免 UI 弹出「自动恢复未完成」的终态错误。
  if (event.type === 'auto_retry_end' && /(?:retry\s+)?cancelled/i.test(error)) {
    return [{
      status: 'cancelled',
      ...metadata,
      reason: error,
      reasonKind: classifyPiRetryReason(error),
    }]
  }

  return [{
    status: 'failed',
    ...metadata,
    attemptData: retryAttempt(event, timestamp, error),
  }]
}