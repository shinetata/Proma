/**
 * Main Bot 会话
 *
 * Main Bot 是唯一直接和用户说话的 Bot：它只有 ask_user、update_bot、
 * 任务工具和联网工具，没有文件与命令权限。需要读写现场时必须派任务。
 */

import { Type, type TSchema } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  ASK_USER_TOOL,
  HIDDEN_TURN_MARK,
  mainTaskGuidance,
  parseProfile,
  parseQuestion,
  BOT_LIMITS,
  type BotRecord,
} from '@proma/bot-core'
import { openPiSession, readSessionMessages, type BotPiSession, type PiHistoryMessage } from './pi-session'
import { createWebResearchTools, WEB_TOOL_NAMES } from './tools/web-research'
import { createPlanningTools, PLANNING_GUIDANCE, PLANNING_TOOL_NAMES, type BotPlanningHost } from './tools/planning'
import { createLibraryTools, LIBRARY_GUIDANCE, LIBRARY_TOOL_NAMES, type BotLibraryHost } from './tools/attach-file'
import { createDocumentTools, DOCUMENT_GUIDANCE, type BotDocumentsHost } from './tools/bot-documents'
import { createImageTools, IMAGE_GUIDANCE, type BotImageHost } from './tools/generate-image'
import type { WebCapabilities } from './tools/proma-web-capabilities'

/** 模型用它把职责与指令写回档案。 */
export const PROFILE_TOOL = 'update_bot'

/** 新建 Bot 后的隐藏开场：让模型先用 ask_user 打招呼，而不是自说自话。 */
export const BOT_INTRO_PROMPT = `${HIDDEN_TURN_MARK}你刚被创建。立即调用 ask_user，不要先输出文字：问题里用几个字打招呼，并问用户希望你做什么，给 2–4 个贴合你名字和已有档案的具体方向，并可以根据实际情况和用户回答的意愿度在可以进一步提高 Bot 定位的情况下继续追问几轮。若档案已经说清楚，就用一句话说明你会做什么，不必提问。`

const TOOL_RESULT = (text: string, terminate = false) => ({
  content: [{ type: 'text' as const, text }],
  details: {},
  ...(terminate ? { terminate: true } : {}),
})

const askSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 500 }),
  options: Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { minItems: 2, maxItems: 4 }),
}, { additionalProperties: false })

const profileSchema = Type.Object({
  description: Type.String({ minLength: 1, maxLength: 500 }),
  instructions: Type.String({ minLength: 1, maxLength: 4000 }),
}, { additionalProperties: false })

export function botSystemPrompt(bot: BotRecord, tasksEnabled = false): string {
  const description = bot.description?.trim() ?? ''
  const instructions = bot.instructions?.trim() ?? ''
  return [
    `你是用户的私人 bot ${bot.name}，用户的称呼见末尾的运行环境。`,
    '用用户的语言回答，平时一两句话，直接给结论。',
    `职责：${description || '（尚未设置）'}`,
    instructions ? `你的工作指令：\n${instructions}` : '工作指令：（尚未设置）',
    '需要用户做选择时调用 ask_user，给 2–4 个具体选项；调用后结束本轮，用户的下一条消息就是回答。',
    '还没有职责或指令、而用户已经说清要你做什么时，用 update_bot 写下已经明确的部分；之后只在用户要求改变你的做法时才改。没有调用工具就不要声称已修改。',
    ...(tasksEnabled
      ? [
          mainTaskGuidance(),
          '每轮用户消息前会附一段 <proma-tasks>，列出当前任务（taskId 从这里取，详情用 read_board 查）；它不是用户说的话。',
        ]
      : []),
  ].join('\n')
}

export function tasksContextBlock(activeTasks: string): string {
  return ['<proma-tasks>', activeTasks.trim() || '当前没有进行中的任务。', '</proma-tasks>'].join('\n')
}

export interface OpenBotSessionDeps {
  ownerId: string
  botId: string
  sessionDir: string
  workDir: string
  agentDir: string
  readProfile: () => BotRecord
  saveProfile: (profile: { description: string; instructions: string }) => void
  /** 每轮继续前确认会话仍有效（例如 Bot 已在排队删除）；返回 false 时不再开始新一轮。 */
  assertActive?: () => void
  taskTools?: ToolDefinition[]
  activeTasks?: () => string
  web?: WebCapabilities
  /** 清单与日程：开关与存储都由调用方注入，会话本身不碰 Electron。 */
  planning?: BotPlanningHost
  /** 资料库：开关、允许目录与存储都由调用方注入，会话本身不碰 Electron。 */
  library?: BotLibraryHost
  /** Obsidian 笔记与 Excalidraw 画布：Vault 与开关由调用方注入。 */
  documents?: BotDocumentsHost
  /** 图片生成：Proma Cloud 凭据与资料库由调用方注入。 */
  image?: BotImageHost
}

/**
 * 联网工具每轮各限 10 次：Main Bot 是快问快答，超过就说明该派任务了。
 */
function limitedWebTools(web: WebCapabilities): ToolDefinition[] {
  const MAX = 10
  let searchCalls = 0
  let fetchCalls = 0
  const hint = '已达本轮上限，改用 start_task 并把已查到的内容放进 context。'
  return createWebResearchTools({
    async search(request, signal) {
      if (searchCalls >= MAX) return { ok: false, error: `本轮搜索已达 ${MAX} 次上限。`, hint }
      searchCalls++
      return web.search(request, signal)
    },
    async fetch(url, signal) {
      if (fetchCalls >= MAX) return { ok: false, error: `本轮页面抓取已达 ${MAX} 次上限。`, hint }
      fetchCalls++
      return web.fetch(url, signal)
    },
  })
}

export async function openBotSession(deps: OpenBotSessionDeps): Promise<BotPiSession> {
  const askTool: ToolDefinition<TSchema> = {
    name: ASK_USER_TOOL,
    label: '询问用户',
    description: '向用户提出一个带选项的问题，并立刻结束本轮；用户的回答会是下一条消息。',
    parameters: askSchema,
    async execute(_id, params) {
      parseQuestion(params)
      return TOOL_RESULT('问题已展示给用户，等用户回复。', true)
    },
  }

  const saveTool: ToolDefinition<TSchema> = {
    name: PROFILE_TOOL,
    label: '保存 Bot 档案',
    description: '更新这个 Bot 的职责（一句话）与工作指令（怎么做）。',
    parameters: profileSchema,
    async execute(_id, params) {
      // 删除排队期间不再写档案：轮次结束后才检查忙闲，这里先挡住删后写回。
      deps.assertActive?.()
      deps.saveProfile(parseProfile(params))
      return TOOL_RESULT('Bot 档案已保存。')
    },
  }

  const webTools = deps.web ? limitedWebTools(deps.web) : []
  const taskTools = deps.taskTools ?? []
  const planning = deps.planning ? createPlanningTools(deps.planning) : []
  const planningAccess = deps.planning?.settings()
  // 只有真开着清单或日程时才注入规则与上下文，避免提示词里出现不可用的能力。
  const planningOn = Boolean(planningAccess?.todosEnabled || planningAccess?.calendarEnabled)
  const library = deps.library ? createLibraryTools(deps.library) : []
  // 开关关着时不注入规则，避免提示词里出现不可用的能力。
  const libraryOn = Boolean(deps.library?.settings().enabled)
  // 笔记、画布与图片按实际注册结果决定是否注入规则与放行，没注册的能力不出现在提示词里。
  const documents = deps.documents ? createDocumentTools(deps.documents) : []
  const images = deps.image ? createImageTools(deps.image) : []

  return openPiSession({
    ownerId: deps.ownerId,
    botId: deps.botId,
    agentId: deps.botId,
    purpose: 'main',
    sessionDir: deps.sessionDir,
    workDir: deps.workDir,
    agentDir: deps.agentDir,
    // 任务工具开着才追加派活规则，否则提示词里会出现不可用的工具。
    systemPrompt: () => [botSystemPrompt(deps.readProfile(), taskTools.length > 0), planningOn ? PLANNING_GUIDANCE : '', libraryOn ? LIBRARY_GUIDANCE : '', documents.length ? DOCUMENT_GUIDANCE : '', images.length ? IMAGE_GUIDANCE : ''].filter(Boolean).join('\n'),
    ...(taskTools.length
      ? { turnContext: () => tasksContextBlock(deps.activeTasks?.() ?? '') }
      : {}),
    customTools: [askTool, saveTool, ...taskTools, ...webTools, ...planning, ...library, ...documents, ...images],
    noTools: 'all',
    allowTools: [
      ASK_USER_TOOL,
      PROFILE_TOOL,
      ...taskTools.map((tool) => tool.name),
      ...(deps.web ? [...WEB_TOOL_NAMES] : []),
      ...(planningOn ? [...PLANNING_TOOL_NAMES] : []),
      ...(libraryOn ? [...LIBRARY_TOOL_NAMES] : []),
      ...documents.map((tool) => tool.name),
      ...images.map((tool) => tool.name),
    ],
  })
}

export const readBotMessages = readSessionMessages
export type { PiHistoryMessage }
export { BOT_LIMITS }
