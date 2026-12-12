/**
 * Bot 的 WebSearch / WebFetch 工具
 *
 * 描述写英文（模型对英文工具描述更稳），面向用户的 forUser 进度写中文；
 * 每轮各工具调用次数由调用方（main-bot-session）设上限。
 */

import { Type, type TSchema } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { FOR_USER_HINT } from '@proma/bot-core'
import type { WebCapabilities } from './proma-web-capabilities'

export const WEB_TOOL_NAMES = ['WebSearch', 'WebFetch'] as const
const MAX_QUERY = 128
const MAX_URL = 8192
const FOR_USER_MAX = 60

const forUserSchema = Type.Optional(Type.String({ minLength: 1, maxLength: FOR_USER_MAX, description: FOR_USER_HINT }))

const searchUnits = {
  query: Type.String({ minLength: 1, maxLength: MAX_QUERY }),
  count: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
  need_content: Type.Optional(Type.Boolean()),
  ori_question: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_QUERY })),
}

const fetchUnits = {
  url: Type.String({ minLength: 1, maxLength: MAX_URL }),
}

const searchParameters = Type.Object(searchUnits, { additionalProperties: false })
const searchParametersForUser = Type.Object({ ...searchUnits, forUser: forUserSchema }, { additionalProperties: false })
const fetchParameters = Type.Object(fetchUnits, { additionalProperties: false })
const fetchParametersForUser = Type.Object({ ...fetchUnits, forUser: forUserSchema }, { additionalProperties: false })

interface SearchArgs {
  query: string
  count?: number
  need_content?: boolean
  ori_question?: string
  forUser?: string
}

interface FetchArgs {
  url: string
  forUser?: string
}

interface ToolTextResult {
  content: { type: 'text'; text: string }[]
  details: Record<string, never>
}

const TEXT = (text: string): ToolTextResult => ({ content: [{ type: 'text', text }], details: {} })

function formatHits(outcome: Extract<Awaited<ReturnType<WebCapabilities['search']>>, { ok: true }>): string {
  if (outcome.results.length === 0) {
    return `没有搜到结果。换更宽的关键词，或换一种语言再试。${outcome.note ? `\n${outcome.note}` : ''}`
  }
  const lines = outcome.results.map((hit, index) => {
    const meta = [hit.siteName, hit.date].filter(Boolean).join(' · ')
    return [
      `${index + 1}. ${hit.title}`,
      `   ${hit.url}${meta ? `\n   ${meta}` : ''}`,
      hit.summary ? `   摘要：${hit.summary}` : hit.snippet ? `   摘要：${hit.snippet}` : '',
      hit.content ? `   正文节选：${hit.content.slice(0, 400)}` : '',
    ].filter(Boolean).join('\n')
  })
  return [`共 ${outcome.results.length} 条：`, ...lines].join('\n')
}

export interface WebResearchOptions {
  /** 直接面向用户执行时，带上 forUser 字段并在有新进展时回调。 */
  onForUser?: (text: string) => void
}

export function createWebResearchTools(caps: WebCapabilities, options: WebResearchOptions = {}): ToolDefinition[] {
  const progress = !!options.onForUser
  const note = (value: string | undefined): void => {
    const text = value?.trim()
    if (!text) return
    try {
      options.onForUser?.(text)
    } catch {
      // 进度回调失败不影响工具本身的返回。
    }
  }

  const search: ToolDefinition<TSchema> = {
    name: 'WebSearch',
    label: '联网搜索',
    description: 'Search the public web and return cited results (title, url, snippet, date, site). Use it when the answer needs current or external facts. Independent queries can run in parallel in one turn: send two to four focused queries for breadth, not the same query twice. Empty results are not billed; each successful call is.',
    parameters: progress ? searchParametersForUser : searchParameters,
    async execute(_id, params, signal): Promise<ToolTextResult> {
      const args = params as SearchArgs
      note(args.forUser)
      const outcome = await caps.search({
        query: args.query,
        ...(typeof args.count === 'number' ? { count: args.count } : {}),
        ...(args.need_content === true ? { needContent: true } : {}),
        ...(args.ori_question ? { oriQuestion: args.ori_question } : {}),
      }, signal)
      if (outcome.ok === false) {
        return TEXT(`搜索没有完成：${outcome.error}${outcome.hint ? `\n下一步：${outcome.hint}` : ''}`)
      }
      return TEXT(formatHits(outcome))
    },
  }

  const fetch: ToolDefinition<TSchema> = {
    name: 'WebFetch',
    label: '读取网页',
    description: 'Fetch one specific page as Markdown. Use it after WebSearch when the answer lives in long-form content, or when a URL is given. Several independent URLs can be fetched in parallel; do not fetch the same URL twice. If a page needs a login, JavaScript rendering or interaction, say so instead of retrying.',
    parameters: progress ? fetchParametersForUser : fetchParameters,
    async execute(_id, params, signal): Promise<ToolTextResult> {
      const args = params as FetchArgs
      note(args.forUser)
      let parsed: URL
      try {
        parsed = new URL(args.url)
      } catch {
        return TEXT('这个地址不是合法 URL。给出完整的 http(s) 地址再试。')
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return TEXT('只支持 http 或 https 地址。')
      if (parsed.username || parsed.password) return TEXT('地址里不要带账号密码。')

      const outcome = await caps.fetch(parsed.toString(), signal)
      if (outcome.ok === false) {
        return TEXT(`读取失败：${outcome.error}${outcome.hint ? `\n下一步：${outcome.hint}` : ''}`)
      }
      const heading = outcome.title && outcome.title !== outcome.url
        ? `# ${outcome.title}\n\n${outcome.url}`
        : `# ${outcome.url}`
      const clipped = outcome.truncated ? '\n\n> 内容过长，已截断。' : ''
      return TEXT(`${heading}\n\n${outcome.content}${clipped}`)
    },
  }

  return [search, fetch]
}
