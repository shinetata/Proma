/**
 * Bot 的 Pi 会话
 *
 * 每个 Bot、每个任务角色都有自己的会话目录，互不串味。这里只负责「开一个能
 * 说话的会话」并把一轮对话包成 send / steer / messages，业务语义留给上层。
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { runtimeContextBlock } from '@proma/bot-core'
import { getUserProfile } from '../user-profile-service'
import { buildModel } from '../adapters/pi-model-registry'
import type { PiAgentQueryOptions } from '../adapters/pi-agent-adapter'
import { resolveBotModelTarget, resolveBotThinkingLevel } from './bot-model'
import { getSettings } from '../settings-service'
import { resolveBotCompactionSettings } from './bot-compaction'
import { getBotSessionSignal } from './session-signal'
import { resolveChannelRuntimeApiKey } from '../channel-manager'

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

export interface PiHistoryPart {
  type: 'text' | 'toolCall'
  text?: string
  name?: string
  arguments?: unknown
}

export interface PiHistoryMessage {
  role: 'user' | 'assistant'
  content: PiHistoryPart[]
}

export interface BotPiSession {
  send(text: string): Promise<void>
  steer(text: string): Promise<boolean>
  messages(): PiHistoryMessage[]
  dispose(): void
}

export interface OpenPiSessionDeps {
  ownerId: string
  botId: string
  /** main = 与用户对话的 Main Bot；organizer/pacer/sub 是任务内部角色。 */
  purpose: 'main' | 'organizer' | 'pacer' | 'sub'
  agentId: string
  sessionDir: string
  workDir: string
  agentDir: string
  systemPrompt: () => string
  /** 每轮请求前追加在这条用户消息最前面的上下文（任务板、任务索引等）。 */
  turnContext?: () => string
  customTools?: ToolDefinition[]
  allowTools?: string[]
  noTools?: 'all' | 'builtin'
}

function toHistoryMessages(messages: AgentMessage[]): PiHistoryMessage[] {
  const history: PiHistoryMessage[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const content = message.content as unknown
    const parts: PiHistoryPart[] = []
    if (typeof content === 'string') {
      parts.push({ type: 'text', text: content })
    } else if (Array.isArray(content)) {
      for (const part of content as { type: string; text?: string; name?: string; arguments?: unknown }[]) {
        if (part.type === 'text') parts.push({ type: 'text', text: part.text })
        else if (part.type === 'toolCall') {
          parts.push({ type: 'toolCall', name: part.name, arguments: part.arguments })
        }
      }
    }
    history.push({ role: message.role, content: parts })
  }
  return history
}

/** 读会话历史但不构建运行时：界面刷新列表时用，代价比开一个会话小得多。 */
export async function readSessionMessages(dirs: {
  workDir: string
  sessionDir: string
}): Promise<PiHistoryMessage[]> {
  const sdk: PiSdk = await import('@earendil-works/pi-coding-agent')
  const sessionManager = sdk.SessionManager.continueRecent(dirs.workDir, dirs.sessionDir)
  return toHistoryMessages(sessionManager.buildSessionContext().messages)
}

function withTurnContext(messages: AgentMessage[], context: string): AgentMessage[] {
  const text = context.trim()
  if (!text) return messages
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    const content = message.content as unknown
    const original = typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : content
    const next = [...messages]
    // 直接改这一条用户消息的内容类型：会话里其他地方只按 role 判断，不会因此走错分支。
    next[index] = { ...message, content: [{ type: 'text', text }, ...(original as { type: string }[])] } as AgentMessage
    return next
  }
  return messages
}

function installTurnContext(session: { agent: { transformContext?: (m: AgentMessage[], s?: AbortSignal) => Promise<AgentMessage[]> } }, context: () => string): void {
  const previous = session.agent.transformContext
  session.agent.transformContext = async (messages, signal) => {
    const current = (await previous?.(messages, signal)) ?? messages
    try {
      return withTurnContext(current, context())
    } catch {
      return current
    }
  }
}

function buildQueryOptions(input: {
  sessionId: string
  modelId: string
  apiKey: string
  baseUrl: string
  provider: PiAgentQueryOptions['provider']
  channelName: string
  cwd: string
  agentDir: string
  sessionDir: string
  systemPrompt: string
}): PiAgentQueryOptions {
  return {
    sessionId: input.sessionId,
    prompt: '',
    model: input.modelId,
    cwd: input.cwd,
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    provider: input.provider,
    channelName: input.channelName,
    permissionMode: 'bypassPermissions',
    systemPrompt: input.systemPrompt,
    piAgentDir: input.agentDir,
    piSessionDir: input.sessionDir,
  }
}

export async function openPiSession(deps: OpenPiSessionDeps): Promise<BotPiSession> {
  const sdk: PiSdk = await import('@earendil-works/pi-coding-agent')
  const signal = getBotSessionSignal()
  if (signal.aborted) throw new Error('Proma Bot 已关闭，请重新打开。')

  const target = resolveBotModelTarget()
  const apiKey = await resolveChannelRuntimeApiKey(target.channel.id)
  if (!apiKey.trim()) throw new Error('Bot 使用的渠道没有可用凭据。')

  for (const dir of [deps.sessionDir, deps.workDir, deps.agentDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  // 思考档位跟着 Bot 的设置走；模型不支持时 Pi 会钳到最近的支持档。
  const thinkingLevel = resolveBotThinkingLevel()
  const { modelRuntime, model } = await buildModel(
    sdk,
    buildQueryOptions({
      sessionId: `${deps.purpose}-${deps.agentId}`,
      modelId: target.modelId,
      apiKey,
      baseUrl: target.channel.baseUrl,
      provider: target.channel.provider,
      channelName: target.channel.name,
      cwd: deps.workDir,
      agentDir: deps.agentDir,
      sessionDir: deps.sessionDir,
      systemPrompt: deps.systemPrompt(),
    }),
  )

  const settingsManager = sdk.SettingsManager.inMemory({
    // 无人值守的长任务会持续堆历史；窗口未知时不猜阈值，宁可不动。
    compaction: resolveBotCompactionSettings(getSettings().botAutoCompaction, model.contextWindow),
    retry: { enabled: false },
  })

  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: deps.workDir,
    agentDir: deps.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    // 系统提示每轮重算：称呼与日期在末尾的运行环境里，配置文件保持稳定，才能命中提示缓存。
    systemPrompt: `${deps.systemPrompt()}\n\n${runtimeContextBlock({ userName: getUserProfile().userName, now: new Date() })}`,
  })
  await resourceLoader.reload()

  const sessionManager = sdk.SessionManager.continueRecent(deps.workDir, deps.sessionDir)
  const { session } = await sdk.createAgentSession({
    cwd: deps.workDir,
    agentDir: deps.agentDir,
    modelRuntime,
    model,
    settingsManager,
    resourceLoader,
    sessionManager,
    thinkingLevel,
    noTools: deps.noTools ?? 'all',
    ...(deps.allowTools?.length ? { tools: deps.allowTools } : {}),
    ...(deps.customTools?.length ? { customTools: deps.customTools as unknown as AgentTool[] } : {}),
  })

  if (deps.turnContext) installTurnContext(session, deps.turnContext)

  const abortOnSessionEnd = (): void => {
    void session.abort().catch(() => undefined)
  }
  signal.addEventListener('abort', abortOnSessionEnd, { once: true })

  const assertActive = (): void => {
    if (signal.aborted) throw new Error('Proma Bot 已关闭，请重新打开。')
  }

  return {
    async send(text: string): Promise<void> {
      assertActive()
      await session.prompt(text)
      // prompt 返回后仍可能有排队的插话：逐条消化，把同一轮的补充都算进这次等待里。
      while (session.pendingMessageCount > 0) {
        assertActive()
        const { steering, followUp } = session.clearQueue()
        await session.prompt([...steering, ...followUp].join('\n\n'))
      }
      assertActive()
      const failure = session.agent.state.errorMessage
      if (failure) throw new Error(`模型请求未完成：${failure}`)
    },
    async steer(text: string): Promise<boolean> {
      if (!session.isStreaming) return false
      assertActive()
      await session.steer(text)
      return true
    },
    messages(): PiHistoryMessage[] {
      return toHistoryMessages(session.messages)
    },
    dispose(): void {
      signal.removeEventListener('abort', abortOnSessionEnd)
      void session.abort().catch(() => undefined)
      try {
        session.dispose()
      } catch {
        // 会话已经关掉时 dispose 会抛错；这里不影响调用方。
      }
    },
  }
}

void join
