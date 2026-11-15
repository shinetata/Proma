/**
 * 浏览器预览卡的状态条文案与"这页是否有内容可截"的判定。
 *
 * 单独成文件是为了让文案可以脱离组件单测：这几句话是产品文案，改动要走评审，
 * 不应该和轮询、DOM 渲染混在一个文件里被顺手改写。
 */

import type { PreviewPhase } from '@/components/preview/preview-activity'

/**
 * 该 URL 能不能截出有意义的缩略图。
 *
 * 空 URL 表示标签刚创建还没导航；`about:blank` 是浏览器的空白页，截出来只有一片白，
 * 拿去当预览只会让用户以为页面加载失败。这两种都按"没有内容"处理。
 */
export function hasRenderableUrl(url: string | undefined): boolean {
  return !!url && url !== 'about:blank'
}

/**
 * 状态条文案：完成态说"用完了"，运行态强调"安静地使用"（不抢用户注意力），
 * 空闲态则是可点击的引导。
 *
 * 运行态区分 hasUrl，是因为 Agent 可能刚开标签、页面还在导航，此时说"正在使用浏览器"
 * 会让用户以为画面该出现内容了。
 */
export function buildBrowserPreviewCaption(
  phase: PreviewPhase,
  hasUrl: boolean,
): { text: string; tone: 'active' | 'done' | 'idle' } {
  if (phase === 'finished') return { text: '浏览器已使用完毕', tone: 'done' }
  if (phase === 'running') {
    return hasUrl
      ? { text: 'Proma 正在安静地使用浏览器', tone: 'active' }
      : { text: 'Proma 正在安静地打开网页…', tone: 'active' }
  }
  return hasUrl ? { text: '点击查看完整浏览器', tone: 'idle' } : { text: '正在加载网页…', tone: 'idle' }
}
