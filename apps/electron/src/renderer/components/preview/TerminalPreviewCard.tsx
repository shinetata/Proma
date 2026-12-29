/**
 * 终端预览卡：Agent 在右侧工作区开终端时，把它的实时输出以只读缩略图浮在右下角。
 *
 * 与 Terminal Tab 的本质区别是「观察者」而非「拥有者」：预览不接收输入、不写 PTY、
 * 不改行列，只按固定 80×24 排版整体缩放显示，所以卡片被拖宽拖窄都不会让终端重排。
 */

import * as React from 'react'
import { atom, useAtomValue, useSetAtom } from 'jotai'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import {
  agentDiffPanelTabAtom,
  agentSessionStreamingStateAtomFamily,
  agentSidePanelOpenAtomFamily,
  agentSidePanelSplitMapAtom,
  agentTerminalTabsAtom,
  getTerminalSidePanelTab,
} from '@/atoms/agent-atoms'
import {
  FloatingPreviewCard,
  FloatingPreviewExitBoundary,
} from '@/components/preview/floating-preview-shell'
import {
  resolvePreviewPhase,
  usePreviewCompletionBadge,
  type PreviewPhase,
} from '@/components/preview/preview-activity'
import { attachTerminalStream } from '@/components/preview/terminal-stream-bridge'
import { fontSizeSettingsAtom } from '@/atoms/font-size-settings'

/**
 * 预览终端的固定排版：80 列 × 24 行，对应 800×480 像素盒（5:3）。
 *
 * 不让 xterm 跟着卡片宽度自适应是有意的——缩放的是整块画面，不是列数。
 * 一旦按卡片宽度重排，同一条命令的输出在宽卡和窄卡里换行位置不同，
 * 用户会觉得「这不是我刚才看到的那个终端」。
 */
const PREVIEW_COLS = 80
const PREVIEW_ROWS = 24
const PREVIEW_BASE_WIDTH = 800
const PREVIEW_BASE_HEIGHT = 480
/** 首帧还不知道卡片宽度时的缩放比：宁可先小一点，也不要溢出后被裁掉。 */
const PREVIEW_INITIAL_SCALE = 0.4

/**
 * 「本轮隐藏」状态。
 *
 * 按 session 存 runKey：runKey 由 startedAt/runGeneration 拼成，新一轮 run 一来
 * runKey 就变，旧的 dismissed 记录自然失效，用户不需要手动恢复。用「记录里带的
 * runKey 是否等于当前 runKey」来判断，而不是起副作用去清空 Map——少一次渲染，
 * 也不会在快捷键连按时抖动。
 */
const terminalPreviewDismissalAtom = atom<Map<string, { runKey: string; dismissed: boolean }>>(
  new Map(),
)

function resolveRunKey(state: { startedAt?: number; runGeneration?: number } | undefined): string {
  return `${state?.runGeneration ?? ''}:${state?.startedAt ?? ''}`
}

/**
 * 终端 caption。
 *
 * 商业版这个函数（产物 iQe）没有进参考切片，文案按浏览器 caption 的并列结构还原；
 * 若后续拿到原文，改这一个函数即可。
 */
function buildTerminalPreviewCaption(phase: PreviewPhase): {
  text: string
  tone: 'active' | 'done' | 'idle'
} {
  if (phase === 'finished') return { text: '终端已使用完毕', tone: 'done' }
  if (phase === 'running') return { text: 'Proma 正在安静地使用终端', tone: 'active' }
  return { text: '点击查看完整终端', tone: 'idle' }
}

export interface TerminalPreviewContentProps {
  terminalId: string
  title: string
}

/**
 * 终端的只读缩略渲染。
 *
 * 自己建一个独立的 xterm 实例而不是复用右侧工作区那个：两边滚动历史互不影响，
 * 也避免预览的挂载/卸载去动用户正在看的那个终端。
 */
export function TerminalPreviewContent({
  terminalId,
  title,
}: TerminalPreviewContentProps): React.ReactElement {
  const hostRef = React.useRef<HTMLDivElement | null>(null)
  const frameRef = React.useRef<HTMLDivElement | null>(null)
  const terminalRef = React.useRef<Terminal | null>(null)
  const terminalFontSize = useAtomValue(fontSizeSettingsAtom).terminal
  const [scale, setScale] = React.useState(PREVIEW_INITIAL_SCALE)
  const [unavailable, setUnavailable] = React.useState(false)

  React.useEffect(() => {
    const host = hostRef.current
    const frame = frameRef.current
    if (!host || !frame) return

    // inert 比 pointer-events 更彻底：连键盘焦点与读屏都进不去，
    // 用户点浮层时不会意外聚焦到一个看不见的终端上。
    host.setAttribute('inert', '')

    const terminal = new Terminal({
      cols: PREVIEW_COLS,
      rows: PREVIEW_ROWS,
      fontSize: terminalFontSize,
      lineHeight: 1.3,
      fontFamily: 'Menlo, Consolas, monospace',
      convertEol: true,
      disableStdin: true,
      cursorBlink: false,
      // 缩略图只需要「最近发生了什么」，攒太多历史只会让首屏写入变慢。
      scrollback: 200,
      theme: { background: '#111113', foreground: '#e6e6e9' },
    })
    terminal.open(host)
    terminalRef.current = terminal

    const detach = attachTerminalStream({
      terminalId,
      sink: terminal,
      onUnavailable: () => setUnavailable(true),
      onReady: () => setUnavailable(false),
    })

    const observer = new ResizeObserver(() => {
      // 固定 800 宽的排版盒整体缩放到外层宽度；外层还没测量到时保持初值。
      const width = frame.clientWidth || PREVIEW_BASE_WIDTH * PREVIEW_INITIAL_SCALE
      setScale(width / PREVIEW_BASE_WIDTH)
    })
    observer.observe(frame)

    return () => {
      detach()
      observer.disconnect()
      terminal.dispose()
      terminalRef.current = null
    }
  }, [terminalId])

  React.useEffect(() => {
    if (terminalRef.current) terminalRef.current.options.fontSize = terminalFontSize
  }, [terminalFontSize])

  return (
    <div
      ref={frameRef}
      role="img"
      aria-label={`${title}实时输出预览`}
      className="pointer-events-none relative aspect-[5/3] w-full overflow-hidden bg-[#111113]"
    >
      <div
        ref={hostRef}
        aria-hidden="true"
        className="absolute left-0 top-0 p-3 text-left"
        style={{
          width: PREVIEW_BASE_WIDTH,
          height: PREVIEW_BASE_HEIGHT,
          transform: `scale(${scale})`,
          transformOrigin: 'top left',
        }}
      />
      {unavailable && (
        <span className="absolute inset-0 flex items-center justify-center text-xs text-white/70">
          无法读取终端，点击查看
        </span>
      )}
    </div>
  )
}

export interface TerminalPreviewCardProps {
  sessionId: string
}

export function TerminalPreviewCard({ sessionId }: TerminalPreviewCardProps): React.ReactElement {
  const terminalTabsMap = useAtomValue(agentTerminalTabsAtom)
  const streamState = useAtomValue(agentSessionStreamingStateAtomFamily(sessionId))
  const diffPanelTab = useAtomValue(agentDiffPanelTabAtom).get(sessionId)
  const splitState = useAtomValue(agentSidePanelSplitMapAtom).get(sessionId)
  const sidePanelOpen = useAtomValue(agentSidePanelOpenAtomFamily(sessionId))
  const dismissalMap = useAtomValue(terminalPreviewDismissalAtom)
  const setDismissalMap = useSetAtom(terminalPreviewDismissalAtom)
  const setSidePanelOpen = useSetAtom(agentSidePanelOpenAtomFamily(sessionId))
  const setDiffPanelTab = useSetAtom(agentDiffPanelTabAtom)

  // 取最近打开的那个终端。Dev 侧不需要 agentOwned 过滤：这个 Map 里存的
  // 本来就是 Agent 自己开出来的终端，最后进入的那个才是用户此刻最想看的。
  const tabs = terminalTabsMap.get(sessionId)
  const tab = tabs && tabs.length > 0 ? tabs[tabs.length - 1] : undefined

  const runKey = resolveRunKey(streamState)
  const dismissal = dismissalMap.get(sessionId)
  const dismissed = dismissal !== undefined && dismissal.dismissed && dismissal.runKey === runKey

  const phase = resolvePreviewPhase(streamState, streamState)

  const sidePanelTab = tab ? getTerminalSidePanelTab(tab.terminalId) : null
  // 右侧工作区已经在显示这个终端（可能停在分栏的任一 Pane 里）时不再浮一张重复的卡；
  // 侧面板收起时即使 Tab 还记着也不算可见。
  const alreadyVisible =
    !!sidePanelTab &&
    sidePanelOpen &&
    (splitState
      ? splitState.leftTab === sidePanelTab || splitState.rightTab === sidePanelTab
      : diffPanelTab === sidePanelTab)

  const shouldShow = !!tab && !dismissed && !alreadyVisible

  const dismiss = React.useCallback((): void => {
    setDismissalMap((previous) => {
      const current = previous.get(sessionId)
      // 已经是本轮隐藏就不再写新 Map，免得多余的重渲染。
      if (current?.dismissed && current.runKey === runKey) return previous
      const next = new Map(previous)
      next.set(sessionId, { runKey, dismissed: true })
      return next
    })
  }, [runKey, sessionId, setDismissalMap])

  const completed = usePreviewCompletionBadge(phase, shouldShow, dismiss)

  const activate = React.useCallback((): void => {
    if (!tab || !sidePanelTab) return
    setSidePanelOpen(true)
    setDiffPanelTab((previous) => {
      if (previous.get(sessionId) === sidePanelTab) return previous
      const next = new Map(previous)
      next.set(sessionId, sidePanelTab)
      return next
    })
  }, [sessionId, setDiffPanelTab, setSidePanelOpen, sidePanelTab, tab])

  if (!tab || !shouldShow || (phase === 'finished' && !completed)) {
    // 渲染空 boundary 而不是裸 null：让上一次内容的退出动画有机会播完。
    return <FloatingPreviewExitBoundary />
  }

  return (
    <FloatingPreviewExitBoundary>
      <FloatingPreviewCard
        key={tab.terminalId}
        kind="terminal"
        label="终端预览"
        actionLabel={`查看完整终端：${tab.title}`}
        title="点击查看或接管，拖动调整位置"
        dismissLabel="本轮隐藏终端预览"
        caption={buildTerminalPreviewCaption(phase)}
        completed={completed}
        onActivate={activate}
        onDismiss={dismiss}
      >
        <TerminalPreviewContent terminalId={tab.terminalId} title={tab.title} />
      </FloatingPreviewCard>
    </FloatingPreviewExitBoundary>
  )
}
