/**
 * 浏览器缩略图的数据侧：该截哪个标签页，以及怎么安全地拉回一帧。
 *
 * 抽成纯函数 + 可注入依赖的形式，是因为这里的判定（帧是否已作废、解码失败怎么算）
 * 是这张卡最容易出错的地方，单独可测比塞在组件里靠肉眼验证可靠。
 */

import type { BrowserPreviewFrame, BrowserPreviewInput } from '@proma/shared'

/** 缩略图只关心这三件事：缩略图对应哪个标签、标签列表、当前激活标签。 */
export interface PreviewTabSource {
  /** 最近一条 Agent 操作；它的 tabId 才是 Agent 此刻真正在看的页面。 */
  activity?: { tabId?: string } | null
  tabs: readonly { tabId: string }[]
  activeTabId: string
}

/**
 * 当前该截哪个标签页。
 *
 * 优先 Agent 最近操作的标签：用户自己切去别的页面时，预览卡应该继续显示 Agent 在干什么，
 * 而不是跟着用户的鼠标跳。只有那条记录已经被关掉（不在 tabs 里）才回落到激活标签。
 */
export function resolvePreviewTabId(state: PreviewTabSource): string | null {
  const activityTabId = state.activity?.tabId
  if (activityTabId && state.tabs.some((tab) => tab.tabId === activityTabId)) return activityTabId
  return state.activeTabId || null
}

export interface BrowserThumbnailInput {
  sessionId: string
  tabId: string
  url: string
}

/**
 * 拉一帧缩略图并解码。
 *
 * 返回 null 表示这一帧不能用，调用方应保持上一帧而不是清空：
 * - 已被取消（组件卸载、卡片切走）：结果没有接收者；
 * - tabId / url 与请求时不一致：页面已经变了，旧帧贴上去会显示另一页的画面；
 * - 解码失败：data URL 损坏或格式不支持，贴上去只是一个破图；
 * - IPC 报错（标签已关闭、主进程拒绝截图）：这是常态，不该抛给上层。
 *
 * 所以整个函数用 try/catch 兜住，只把"确实可用的帧"交出去。
 */
export async function fetchBrowserThumbnail(
  input: BrowserThumbnailInput,
  getPreview: (input: BrowserPreviewInput) => Promise<BrowserPreviewFrame | null>,
  decode: (dataUrl: string) => Promise<void>,
  isCanceled: () => boolean,
): Promise<BrowserPreviewFrame | null> {
  try {
    const frame = await getPreview({ sessionId: input.sessionId, tabId: input.tabId })
    if (isCanceled() || !frame) return null
    // 请求发出到帧返回之间页面可能已经导航或切走标签：这时帧的内容和当前标签已经不匹配。
    if (frame.tabId !== input.tabId || frame.url !== input.url) return null
    await decode(frame.imageDataUrl)
    // 解码本身是异步的，期间用户完全可能已经关掉卡片。
    if (isCanceled()) return null
    return { tabId: frame.tabId, url: frame.url, imageDataUrl: frame.imageDataUrl }
  } catch {
    return null
  }
}
