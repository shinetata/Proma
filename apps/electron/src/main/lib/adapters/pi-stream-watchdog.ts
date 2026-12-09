/**
 * 模型流的停滞看门狗。
 *
 * 已证实的问题：Anthropic / OpenAI SDK 的 `timeout` 只覆盖"发出请求到响应头返回"。
 * 响应头到达之后，读取 body 的过程没有任何计时器，因此上游挂住时客户端会一直等下去。
 * 实测会话里出现过 460s、549s 的挂死，而同一批请求在网关侧被内部重放了约 19 次、
 * 每次都按全价计费，客户端最终只拿到 0 token。
 *
 * 方案：包在 AssistantMessageEventStream 的 `push` 上。事件流是 push 模型，
 * 每收到一个事件就重置计时器；超过阈值没有任何事件即判定停滞，回调里由调用方
 * abort 请求。相比依赖 provider 的 `onProviderStreamEvent`，这里对所有协议一致生效
 * （`openai-responses` 并没有该回调）。
 *
 * 阈值必须明显大于正常的静默间隔：长思考阶段虽然不产出可见文本，但仍会持续收到
 * thinking / ping 事件，不会静默。
 */

import type { AssistantMessageEventStream } from '@earendil-works/pi-ai'

/**
 * 默认停滞阈值。取 300s：
 * - 该网关（Memtensor/new-api → AWS Bedrock）的正常首字时间可达 2-3 分钟；
 *   响应头之前的等待由 SDK timeout 覆盖，但响应头之后仍可能有一段较长的静默；
 * - 实测挂死样本的耗时都在 212s 以上，300s 仍能兜住，又不会误杀正常的慢请求；
 * - 阈值必须明显大于正常的静默间隔：长思考阶段虽然不产出可见文本，但仍会持续收到
 *   thinking / ping 事件，不会静默。
 */
export const DEFAULT_STREAM_STALL_TIMEOUT_MS = 300_000

export interface StreamStallWatchdogOptions {
  /** 无事件的静默上限（毫秒）。 */
  timeoutMs?: number
  /** 判定停滞时调用一次；调用方应在此中止请求。 */
  onStall: (silentForMs: number) => void
}

export interface StreamStallWatchdog {
  /** 停止计时并释放资源。流正常结束时应调用。 */
  dispose(): void
  /** 是否已判定为停滞。 */
  readonly stalled: boolean
  /** 距上一次事件（或开始）的静默时长，用于诊断。 */
  readonly silentForMs: number
}

interface PushableStream {
  push(event: unknown): void
}

function positiveOrUndefined(value: number | undefined): number | undefined {
  return value != null && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 给一条 assistant 事件流装上停滞看门狗。
 *
 * 直接改写实例上的 `push`，因此 agent 后续从同一引用消费事件时同样生效，
 * 不需要额外把流替换成代理对象。
 */
export function installStreamStallWatchdog(
  stream: AssistantMessageEventStream | PushableStream,
  options: StreamStallWatchdogOptions,
): StreamStallWatchdog {
  const timeoutMs = positiveOrUndefined(options.timeoutMs) ?? DEFAULT_STREAM_STALL_TIMEOUT_MS
  const target = stream as PushableStream
  const originalPush = target.push.bind(stream)

  let stalled = false
  let lastEventAt = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const arm = (): void => {
    clearTimer()
    timer = setTimeout(() => {
      timer = undefined
      if (stalled) return
      stalled = true
      options.onStall(Date.now() - lastEventAt)
    }, timeoutMs)
    // 不因看门狗本身阻止进程退出。
    timer.unref?.()
  }

  // 请求发出即开始计时：连响应头都拿不到的情形同样属于停滞。
  arm()

  target.push = (event: unknown): void => {
    if (stalled) return
    lastEventAt = Date.now()
    arm()
    originalPush(event)
  }

  return {
    dispose: clearTimer,
    get stalled() {
      return stalled
    },
    get silentForMs() {
      return Date.now() - lastEventAt
    },
  }
}
