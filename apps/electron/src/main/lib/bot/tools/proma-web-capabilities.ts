/**
 * Bot 的联网能力
 *
 * 走 Proma Cloud 的检索与抓取接口；没配置 Key 或用户关掉联网检索时，
 * Bot 干脆不获得 WebSearch / WebFetch，而不是给了工具再报错。
 */

import { fetchPromaPage, searchPromaWeb } from '../../proma-cloud-search'
import { isPromaCloudWebResearchAvailable } from '../../proma-cloud-config'

export interface WebSearchRequest {
  query: string
  count?: number
  needContent?: boolean
  oriQuestion?: string
}

export interface WebSearchHit {
  title: string
  url: string
  snippet?: string
  summary?: string
  date?: string
  siteName?: string
  content?: string
}

export type WebSearchOutcome =
  | { ok: true; query: string; results: WebSearchHit[]; note?: string }
  | { ok: false; error: string; hint?: string }

export interface WebPage {
  url: string
  title: string
  content: string
  truncated?: boolean
}

export type WebFetchOutcome =
  | ({ ok: true } & WebPage)
  | { ok: false; error: string; hint?: string }

export interface WebCapabilities {
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchOutcome>
  fetch(url: string, signal?: AbortSignal): Promise<WebFetchOutcome>
}

/** 英文提示换成 Bot 能直接照做的中文下一步。 */
function botHint(hint: string | undefined, fallback: string): string {
  if (!hint) return fallback
  return hint
    .replace(/Use the managed browser instead of retrying\./g, '换一个来源，或如实说明查不到。')
    .replace(/Fall back to the managed browser or answer without live data\./g, '换一个来源，或不用实时数据作答。')
    .replace(/use the managed browser or report the failure\./g, '换一个来源，或如实报告失败。')
    .replace(/the managed browser is the only working fallback until it is deployed\./g, '换一个来源。')
}

export function isBotWebAvailable(): boolean {
  return isPromaCloudWebResearchAvailable()
}

export const promaWebCapabilities: WebCapabilities = {
  async search(request, signal) {
    const result = await searchPromaWeb({
      query: request.query,
      ...(typeof request.count === 'number' ? { count: request.count } : {}),
      ...(request.needContent ? { needContent: true } : {}),
      ...(request.oriQuestion ? { oriQuestion: request.oriQuestion } : {}),
    }, signal)
    if (result.ok === false) {
      return {
        ok: false,
        error: result.error,
        hint: botHint(result.hint, '换更宽的关键词，或换一种语言再试。'),
      }
    }
    return {
      ok: true,
      query: result.query,
      results: result.results.map((item) => ({
        title: item.title,
        url: item.url,
        ...(item.snippet ? { snippet: item.snippet } : {}),
        ...(item.summary ? { summary: item.summary } : {}),
        ...(typeof item.date === 'string' ? { date: item.date } : {}),
        ...(typeof item.siteName === 'string' ? { siteName: item.siteName } : {}),
        // 命中页正文只在需要时带上，避免把整页塞进上下文。
        ...(request.needContent && item.content ? { content: item.content.slice(0, 2000) } : {}),
      })),
      ...(result.note ? { note: result.note } : {}),
    }
  },
  async fetch(url, signal) {
    const page = await fetchPromaPage(url, signal)
    if (page.ok === false) {
      return {
        ok: false,
        error: page.error,
        hint: botHint(page.hint, '换一个来源，不要反复重试同一个地址。'),
      }
    }
    return {
      ok: true,
      url: page.url,
      title: page.title,
      content: page.content,
      ...(page.truncated ? { truncated: true } : {}),
    }
  },
}
