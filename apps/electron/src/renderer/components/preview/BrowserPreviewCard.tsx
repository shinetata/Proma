/**
 * 浏览器预览卡：Agent 正在用受管浏览器时，把当前页面缩略图浮在右下角。
 *
 * 与 CU 卡不同，这里没有主进程推来的"预览会话"，只有浏览器状态快照（tabs / activity）。
 * 缩略图必须由渲染层按需向主进程索要，因此本文件的核心是两件事：
 * 1）什么时候该弹卡（阶段、右侧工作区是否已经在显示同一个标签、用户是否本轮隐藏过）；
 * 2）缩略图轮询的作废判定（页面变了 / 解码失败 / 已卸载都不能污染画面）。
 */

import * as React from 'react'
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { BrowserViewState } from '@proma/shared'
import type { AgentStreamState } from '@/atoms/agent-atoms'
import {
  agentDiffPanelTabAtom,
  agentSessionStreamingStateAtomFamily,
  agentSidePanelOpenAtomFamily,
  agentSidePanelSplitMapAtom,
  getBrowserSidePanelTab,
} from '@/atoms/agent-atoms'
import { browserPanelOpenMapAtom, browserStateMapAtom } from '@/atoms/browser-atoms'
import {
  FloatingPreviewCard,
  FloatingPreviewExitBoundary,
} from '@/components/preview/floating-preview-shell'
import { usePreviewCompletionBadge, resolvePreviewPhase, type PreviewPhase } from '@/components/preview/preview-activity'
import { buildBrowserPreviewCaption, hasRenderableUrl } from '@/components/preview/browser-preview-caption'
import { fetchBrowserThumbnail, resolvePreviewTabId } from '@/components/preview/browser-thumbnail-source'

/**
 * 缩略图轮询间隔。
 *
 * 1 秒是"看得出来在动"和"不要每分钟截 60 次图"之间的折中：截图走的是主进程的
 * capturePage，频率再高会跟渲染抢 CPU，而浏览器的视觉变化本来就以秒计。
 */
const THUMBNAIL_POLL_INTERVAL_MS = 1000

/**
 * 缩略图 <img> 的类名。
 *
 * 高度上限同时受视口（70vh）和卡片宽度（--preview-width 是外壳写入的 CSS 变量）约束，
 * 取两者较小值：卡片被拖窄时图片跟着矮下去，不会被裁成一条缝；object-contain 保证
 * 任意网页长宽比都完整可见，不拉伸变形。
 */
const BROWSER_THUMBNAIL_CLASS =
  'pointer-events-none block h-auto w-full max-h-[min(70vh,calc(var(--preview-width)*0.875))] object-contain'

/**
 * "本轮隐藏"的记录。
 *
 * 语义是"这一轮 run 里别再冒出来"，而不是永久关闭，所以除了 dismissed 还要记住
 * 隐藏时对应的 run 标识：run 变化即视为新一轮，隐藏自动失效。这张卡的隐藏状态
 * 只属于浏览器预览，放在本文件里而不是全局 atom，避免和终端卡互相干扰。
 */
interface BrowserPreviewDismissEntry {
  /** `${runGeneration}:${startedAt}`；null 表示当时还没有跑过任何一轮。 */
  runKey: string | null
  dismissed: boolean
}

const browserPreviewDismissMapAtom = atom<Map<string, BrowserPreviewDismissEntry>>(new Map())

/** 把 run 的元信息压成一个可比较的键；两者都缺失时视为"还没有 run"。 */
function resolveRunKey(activity: AgentStreamState | undefined): string | null {
  if (!activity) return null
  if (activity.runGeneration == null && activity.startedAt == null) return null
  return `${activity.runGeneration ?? ''}:${activity.startedAt ?? ''}`
}

/**
 * 记住本会话最后一次看到的活动快照。
 *
 * 流状态在 run 结束时会被整个删掉，如果直接用当下的流状态算阶段，卡片会从 finished
 * 掉回 idle 并重新出现。商业版的做法是把 startedAt/runGeneration 记在一张长期存在的
 * 表里参与判定，这里等价地缓存最后一次快照：run 结束后仍能判出 finished，
 * 新一轮 run 到来时立刻被新快照覆盖。
 */
function useStickyActivity(sessionId: string, stream: AgentStreamState | undefined): AgentStreamState | undefined {
  const cacheRef = React.useRef<{ sessionId: string; snapshot?: AgentStreamState }>({ sessionId })
  if (cacheRef.current.sessionId !== sessionId) cacheRef.current = { sessionId }
  if (stream) cacheRef.current.snapshot = stream
  return stream ?? cacheRef.current.snapshot
}

/** 解码 data URL，失败由调用方当作"这一帧不可用"。 */
async function decodeImage(dataUrl: string): Promise<void> {
  const image = new Image()
  image.src = dataUrl
  await image.decode()
}

export interface BrowserPreviewCardProps {
  sessionId: string
}

export function BrowserPreviewCard({ sessionId }: BrowserPreviewCardProps): React.ReactElement {
  const browserState = useAtomValue(browserStateMapAtom).get(sessionId)
  const panelOpen = useAtomValue(browserPanelOpenMapAtom).get(sessionId) === true
  const diffPanelTab = useAtomValue(agentDiffPanelTabAtom).get(sessionId)
  const split = useAtomValue(agentSidePanelSplitMapAtom).get(sessionId)
  const streamState = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId))
  const setDiffPanelTab = useSetAtom(agentDiffPanelTabAtom)
  const setSidePanelOpen = useSetAtom(agentSidePanelOpenAtomFamily(sessionId))
  const [dismissMap, setDismissMap] = useAtom(browserPreviewDismissMapAtom)

  const activity = useStickyActivity(sessionId, streamState)
  const phase = resolvePreviewPhase(activity, streamState)
  const currentRunKey = resolveRunKey(activity)

  const previewTabId = browserState ? resolvePreviewTabId(browserState) : null
  const sideTab = previewTabId ? getBrowserSidePanelTab(previewTabId) : null

  /**
   * 右侧工作区已经在显示这个标签页时不再弹卡。
   *
   * 双 Pane 打开时两个窗格都算"正在显示"，否则用户把浏览器拖到右窗格后浮层还会
   * 叠在中间挡视野。面板没打开时即使 tab 值还留在 atom 里也不算可见。
   */
  const alreadyVisible =
    panelOpen &&
    !!sideTab &&
    (split ? split.leftTab === sideTab || split.rightTab === sideTab : diffPanelTab === sideTab)

  const dismissEntry = dismissMap.get(sessionId)
  const dismissed = !!dismissEntry?.dismissed && dismissEntry.runKey === currentRunKey

  const handleDismiss = React.useCallback(() => {
    setDismissMap((previous) => {
      const current = previous.get(sessionId)
      // 同一轮里重复隐藏没必要产生新的 Map 引用，避免多余的组件重渲染。
      if (current?.dismissed && current.runKey === currentRunKey) return previous
      const next = new Map(previous)
      next.set(sessionId, { runKey: currentRunKey, dismissed: true })
      return next
    })
  }, [currentRunKey, sessionId, setDismissMap])

  const hasTabs = !!browserState && browserState.tabs.length > 0
  const shouldShow = hasTabs && !alreadyVisible && !dismissed
  // 完成徽章要看到卡片本身，"本轮中途隐藏"之后就没必要再播了，所以传 shouldShow。
  const completed = usePreviewCompletionBadge(phase, shouldShow, handleDismiss)

  const handleActivate = React.useCallback(
    (tabId: string) => {
      setSidePanelOpen(true)
      setDiffPanelTab((previous) => {
        const target = getBrowserSidePanelTab(tabId)
        if (previous.get(sessionId) === target) return previous
        const next = new Map(previous)
        next.set(sessionId, target)
        return next
      })
      window.electronAPI.selectAgentBrowserTab({ sessionId, tabId }).catch((error: unknown) => {
        console.error('[浏览器预览] 激活页面失败:', error)
      })
    },
    [sessionId, setDiffPanelTab, setSidePanelOpen],
  )

  if (!browserState || !hasTabs || !shouldShow || (phase === 'finished' && !completed)) {
    // 仍然渲染 boundary 而不是裸 null，才能让上一次内容的退出动画播完。
    return <FloatingPreviewExitBoundary />
  }

  return (
    <FloatingPreviewExitBoundary>
      <BrowserThumbnail
        state={browserState}
        tabId={previewTabId ?? browserState.activeTabId}
        phase={phase}
        completed={completed}
        onExpand={handleActivate}
        onDismiss={handleDismiss}
      />
    </FloatingPreviewExitBoundary>
  )
}

interface BrowserThumbnailProps {
  state: BrowserViewState
  tabId: string
  phase: PreviewPhase
  completed: boolean
  onExpand: (tabId: string) => void
  onDismiss: () => void
}

/**
 * 缩略图 + 卡片外壳。
 *
 * 轮询的三条约束：
 * - `document.hidden` 时整轮跳过：窗口在后台截图毫无意义，还会让主进程白白渲染；
 * - `inFlightRef` 防重入：截图可能比 1 秒慢（页面复杂时），没有这把锁会同时挂在多个 IPC 上；
 * - 只有拿到新帧才 setState：拿不到就保持上一帧，否则卡片会周期性闪成空白。
 */
function BrowserThumbnail({
  state,
  tabId,
  phase,
  completed,
  onExpand,
  onDismiss,
}: BrowserThumbnailProps): React.ReactElement | null {
  const [imageDataUrl, setImageDataUrl] = React.useState<string | null>(null)
  const sessionId = state.sessionId
  const tab = state.tabs.find((item) => item.tabId === tabId)
  const url = tab?.url ?? ''
  const pollable = hasRenderableUrl(tab?.url)

  React.useEffect(() => {
    if (!pollable) return
    let canceled = false
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const getPreview = window.electronAPI.getAgentBrowserPreview

    const pull = async (): Promise<void> => {
      if (canceled || inFlight || document.hidden) return
      if (timer) clearTimeout(timer)
      inFlight = true
      try {
        const frame = await fetchBrowserThumbnail(
          { sessionId, tabId, url },
          getPreview,
          decodeImage,
          () => canceled,
        )
        if (!canceled && frame) setImageDataUrl(frame.imageDataUrl)
      } finally {
        inFlight = false
        if (!canceled) timer = setTimeout(() => void pull(), THUMBNAIL_POLL_INTERVAL_MS)
      }
    }

    // 回到前台立刻补一帧：后台期间画面已经过时，等下一个 1 秒会先看到旧内容。
    const handleVisibilityChange = (): void => {
      if (timer) clearTimeout(timer)
      if (!document.hidden) void pull()
    }

    void pull()
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      canceled = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
    // url 进依赖：页面导航后旧帧对应的 URL 已经作废，必须重新开一轮轮询。
  }, [sessionId, tabId, url, pollable])

  // 首帧还没回来时不渲染卡片：空框比"没有"更让人以为坏了（退出动画由外层 boundary 负责）。
  if (!imageDataUrl) return null

  const title = tab?.title || '当前标签页'

  return (
    <FloatingPreviewCard
      kind="browser"
      label="浏览器预览"
      actionLabel={`查看完整浏览器：${title}`}
      title="点击查看或接管，拖动调整位置"
      dismissLabel="本轮隐藏浏览器预览"
      onActivate={() => onExpand(tabId)}
      onDismiss={onDismiss}
      caption={buildBrowserPreviewCaption(phase, hasRenderableUrl(url))}
      completed={completed}
    >
      <img src={imageDataUrl} alt="当前浏览器页面缩略图" draggable={false} className={BROWSER_THUMBNAIL_CLASS} />
    </FloatingPreviewCard>
  )
}
