/**
 * Anthropic 思考块「前缀失配即丢弃」请求形态
 *
 * 背景：Anthropic Messages 协议会给 thinking 块签名，签名绑定 top-level `system`、
 * `tools` 集合以及该块之前的全部消息。任何前缀变化（记忆/项目规则刷新、上下文压缩、
 * 裁剪历史、工具集变化、丢图片）都会让旧思考块失效；默认策略是直接 400：
 *
 * `Invalid signature in thinking block ... set thinking.block_binding.prefix_mismatch_behavior
 * to "drop_block"`。
 *
 * 第三方中转（如 Memtensor/new-api → AWS Bedrock）对同一模型按严格模式校验，而 Pi 只有在
 * `model.compat.supportsMidConvoEffort === true` 时才补 `block_binding` 与
 * `thinking-binding-controls-2026-08-01` beta。Proma 重新注册第三方渠道模型时只保留了
 * `forceAdaptiveThinking`，请求因此缺少这两个字段。Claude Code 对同一模型默认发送它们，
 * 并在上游拒绝时去掉后重试一次；本模块对齐该行为：
 *
 * - 仅 Anthropic Messages 协议下的 Claude 模型生效；
 * - `thinking.type` 为 `adaptive` / `enabled` 时补 `block_binding`（`disabled` 时上游明确拒绝）；
 * - beta 合并进 `payload.betas`，Pi 的 `client.beta.messages.create` 会把它转成
 *   `anthropic-beta` 头；
 * - 上游 400 拒绝字段或 beta 时置位降级状态，本次 query 后续请求不再注入，由 Pi 原地重试。
 *
 * 2026-12-07 真机验证补充：Memtensor 网关**接受**该字段（首次请求 200），但改变 system
 * 回放旧思考块时仍 400——仅 header、body 双写、加发 mid-conversation beta、流式请求
 * 都一样，说明字段没有被转发给上游。因此本扩展只是对齐 Claude Code 的请求形态，
 * 真正兜底的是 `resolveDefaultThinkingReplayMode`：非官方端点默认 `none`，
 * 不再回传任何带签名的历史思考块。
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { isClaudeFamilyModelId } from './pi-thinking-replay'

type ProviderPayload = Record<string, unknown>

/** 启用 `thinking.block_binding` 所需的 beta 名称。 */
export const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'

/** 前缀失配时的处理策略：丢弃失配块并继续请求，而不是 400。 */
export const THINKING_PREFIX_MISMATCH_BEHAVIOR = 'drop_block'

/**
 * 上游明确拒绝字段/beta 的文本形态：
 * - `Extra inputs are not permitted`：严格 schema 拒绝 `block_binding` 或 `betas`；
 * - 点名 `thinking-binding-controls`：网关不支持该 beta。
 */
const THINKING_BINDING_REJECTION = /extra inputs are not permitted|thinking-binding-controls/i

/** 一次 query 内的注入与降级状态；由 adapter 创建并同时交给 extension 与重试判定。 */
export interface AnthropicThinkingBindingState {
  /** 上游拒绝过该字段/beta 后置位；本次 query 后续请求不再注入。 */
  disabled: boolean
  /** 已安排过重试的失败消息；Pi 对同一条失败消息会多次询问是否可重试。 */
  handled: WeakSet<object>
}

/** 创建注入状态；每次 adapter.query 独立一份，避免降级跨会话泄漏。 */
export function createAnthropicThinkingBindingState(): AnthropicThinkingBindingState {
  return { disabled: false, handled: new WeakSet() }
}

function isProviderPayload(payload: unknown): payload is ProviderPayload {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
}

/** `thinking` 是否处于可以携带 block_binding 的形态；disabled 时 Anthropic 会拒绝该字段。 */
function acceptsBlockBinding(thinking: unknown): thinking is ProviderPayload {
  return isProviderPayload(thinking) && (thinking.type === 'adaptive' || thinking.type === 'enabled')
}

/**
 * 把 beta 合并进 `betas`：
 * - 不存在时新建；
 * - 已存在时去重并追加；
 * - 已经包含或不是数组时返回 undefined，表示无需改写。
 */
function mergeThinkingBindingBeta(betas: unknown): unknown[] | undefined {
  if (betas === undefined) return [THINKING_BINDING_BETA]
  if (!Array.isArray(betas)) return undefined
  const merged = [...new Set(betas)]
  if (merged.some((beta) => beta === THINKING_BINDING_BETA)) return undefined
  return [...merged, THINKING_BINDING_BETA]
}

/**
 * 给 Anthropic Messages 请求补 `thinking.block_binding` 与
 * `thinking-binding-controls-2026-08-01` beta。没有改动时返回入参本身。
 *
 * 已存在的 `block_binding` 保持调用方/上游的值，不覆盖。
 */
export function injectAnthropicThinkingBinding(
  payload: unknown,
  state?: AnthropicThinkingBindingState,
): unknown {
  if (!isProviderPayload(payload) || state?.disabled) return payload
  if (!isClaudeFamilyModelId(typeof payload.model === 'string' ? payload.model : undefined)) return payload

  const thinking = payload.thinking
  if (!acceptsBlockBinding(thinking)) return payload

  let nextThinking = thinking
  let changed = false
  if (thinking.block_binding == null) {
    nextThinking = {
      ...thinking,
      block_binding: { prefix_mismatch_behavior: THINKING_PREFIX_MISMATCH_BEHAVIOR },
    }
    changed = true
  }

  const nextBetas = mergeThinkingBindingBeta(payload.betas)
  if (!changed && nextBetas === undefined) return payload

  return {
    ...payload,
    thinking: nextThinking,
    ...(nextBetas !== undefined ? { betas: nextBetas } : {}),
  }
}

/** 渠道协议与模型是否应启用注入；`anthropic` 与 `anthropic-compatible` 都解析为 anthropic-messages。 */
export function shouldEnableAnthropicThinkingBinding(
  api: string | undefined,
  modelId: string | undefined,
): boolean {
  return api === 'anthropic-messages' && isClaudeFamilyModelId(modelId)
}

/** 判断错误文本是否是上游对 `block_binding` / beta 的明确拒绝。 */
export function isThinkingBindingRejection(errorMessage: string | null | undefined): boolean {
  return typeof errorMessage === 'string' && THINKING_BINDING_REJECTION.test(errorMessage)
}

/**
 * 上游拒绝字段或 beta 时关闭注入，并让 Pi 在同一 transcript 上原地重试一次。
 *
 * @returns true 表示应重试；false 表示该错误与本扩展无关，或已经降级过。
 */
export function recoverAnthropicThinkingBindingRejection(
  state: AnthropicThinkingBindingState,
  failedMessage: object,
  errorMessage: string | null | undefined,
): boolean {
  if (!isThinkingBindingRejection(errorMessage)) return false
  // 已经关闭注入后仍收到同一错误，说明拒绝来源不是本扩展；保持此前结论，不再无限重试。
  if (state.disabled) return state.handled.has(failedMessage)
  state.handled.add(failedMessage)
  state.disabled = true
  return true
}

/** Pi inline extension：为 Anthropic Claude 请求补齐思考块绑定字段与 beta。 */
export function createAnthropicThinkingBindingExtension(
  options: { state?: AnthropicThinkingBindingState } = {},
): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on('before_provider_request', (event) => {
      const updatedPayload = injectAnthropicThinkingBinding(event.payload, options.state)
      return updatedPayload === event.payload ? undefined : updatedPayload
    })
  }
}
