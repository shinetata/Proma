/**
 * 浮层预览外壳 — 退出动画边界、停靠容器、完成徽章、状态条与可拖拽/缩放的卡片
 *
 * 这一层刻意不认识任何具体业务（浏览器、Computer Use、终端），只负责"在屏幕右下角浮着的一张卡"：
 * 位置持久化、拖动、缩放、退出动画与可访问性。内容由调用方以 children / overlay / caption 注入。
 */

import * as React from 'react'
import { useAtom, useSetAtom } from 'jotai'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { floatingPreviewLayoutAtomFamily, writeBackFloatingPreviewLayout } from '@/atoms/floating-preview-atoms'
import {
  PREVIEW_DEFAULT_WIDTH,
  PREVIEW_EXIT_DURATION_MS,
  clampPreviewPosition,
  computeResizedPreviewWidth,
  type FloatingPreviewKind,
  type PreviewResizeAnchor,
} from './floating-preview-layout'

/** 自定义 CSS 属性不在 React.CSSProperties 里，单独声明以免到处 as 断言。 */
type PreviewStyleProperties = React.CSSProperties & {
  '--preview-width'?: string
  '--preview-exit-duration'?: string
}

/** 标记子树是否正处于退出动画中；卡片外壳据此切 data-state 并禁用指针事件。 */
export const FloatingPreviewExitContext = React.createContext(false)

/** 卡片是否处于退出动画中（被 boundary 标记为 exiting）。 */
export function useFloatingPreviewExiting(): boolean {
  return React.useContext(FloatingPreviewExitContext)
}

/**
 * 子元素从有到无时保留 PREVIEW_EXIT_DURATION_MS 渲染，让退出动画播完。
 *
 * 数据层往往在关闭瞬间就把快照置空，直接卸载会让退出动画永远没机会播放。
 * 这里缓存"上一次非空内容"，外部看到的是立即消失的 value（exiting=true），
 * 视觉上则继续渲染旧内容直到动画结束。
 */
export function FloatingPreviewExitBoundary({ children }: { children?: React.ReactNode }): React.ReactElement {
  const [lastChildren, setLastChildren] = React.useState<React.ReactNode>(children)

  React.useLayoutEffect(() => {
    if (children) {
      setLastChildren(children)
      return
    }
    if (!lastChildren) return
    // 跟随系统"减少动态效果"设置：动画被 CSS 关掉时没必要再拖 320ms 的空壳
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : PREVIEW_EXIT_DURATION_MS
    const timer = setTimeout(() => setLastChildren(null), delay)
    return () => clearTimeout(timer)
  }, [children, lastChildren])

  return (
    <FloatingPreviewExitContext.Provider value={!children}>
      {children ?? lastChildren}
    </FloatingPreviewExitContext.Provider>
  )
}

/** 浮层停靠容器：右下角向上堆叠，不拦截指针事件。 */
export function FloatingPreviewDock({ children }: { children?: React.ReactNode }): React.ReactElement {
  return (
    <div className="floating-preview-dock pointer-events-none fixed bottom-[18vh] right-6 z-[80] flex max-w-[calc(100vw-48px)] flex-wrap-reverse items-end justify-end gap-3">
      {children}
    </div>
  )
}

/** 完成徽章：盖在内容中央的对勾，动画由 CSS 的 stroke-dasharray 绘制。 */
export function FloatingPreviewCompletionBadge(): React.ReactElement {
  return (
    <span aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <span className="floating-preview-completion-badge flex size-12 items-center justify-center rounded-full bg-black/65 text-white shadow-lg backdrop-blur-sm">
        <svg viewBox="0 0 24 24" className="size-7" fill="none">
          <path
            className="floating-preview-completion-check"
            d="m5 12 4.5 4.5L19 7"
            pathLength={1}
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    </span>
  )
}

export interface FloatingPreviewCaptionProps {
  caption: { text: string; tone: 'active' | 'done' | 'idle' }
  /** CU 卡片无外框，caption 不画上边框与背景。 */
  frameless?: boolean
}

/** 状态条：左侧小圆点表达活跃/完成/空闲，右侧单行截断的文案。 */
export function FloatingPreviewCaption({ caption, frameless }: FloatingPreviewCaptionProps): React.ReactElement {
  return (
    <span
      className={cn(
        'flex items-center gap-1.5 px-2.5 py-1 text-left text-[11px] leading-4 text-muted-foreground',
        !frameless && 'border-t border-border/50 bg-background',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'size-1.5 shrink-0 rounded-full',
          caption.tone === 'active' && 'bg-primary motion-safe:animate-pulse',
          caption.tone === 'done' && 'bg-emerald-500',
          caption.tone === 'idle' && 'bg-muted-foreground/40',
        )}
      />
      <span className="min-w-0 truncate">{caption.text}</span>
    </span>
  )
}

export interface FloatingPreviewCardProps {
  kind: FloatingPreviewKind
  /** 卡片无障碍名称，同时作为 aria-label 前缀。 */
  label: string
  /** 主按钮 aria-label。 */
  actionLabel: string
  /** 主按钮 title。 */
  title: string
  dismissLabel?: string
  onActivate: () => void
  onDismiss: () => void
  children: React.ReactNode
  /** 叠在图片下方的状态条（CU 用）。 */
  overlay?: React.ReactNode
  caption?: { text: string; tone: 'active' | 'done' | 'idle' }
  completed?: boolean
  /** 内容宽高比（宽/高），用于把卡片高度限制在 70vh 内。 */
  contentAspectRatio?: number
}

/** 拖动起始信息；origin 是按下瞬间卡片左上角的视口坐标。 */
interface DragState {
  pointerId: number
  startX: number
  startY: number
  origin: { x: number; y: number }
  /** 是否已经越过 5px 死区；同一个对象上就地标记，避免额外的 ref。 */
  moved: boolean
}

/** 缩放起始信息；bounds 是按下瞬间的卡片矩形，缩放全程以此为基准，避免累计误差。 */
interface ResizeState {
  pointerId: number
  startX: number
  startY: number
  bounds: PreviewResizeAnchor
}

/** 拖动死区（px）：小于这个位移视为手抖，仍然算点击。 */
const DRAG_THRESHOLD_PX = 5

/** 键盘微调步长（px）。 */
const KEYBOARD_RESIZE_STEP_PX = 24

/**
 * 浮层预览卡片外壳。
 *
 * 交互设计要点：
 * - 整块内容是一个 `<button>`，点击即"打开/聚焦"对应目标，同时天然获得键盘可访问性；
 * - 同一个 button 上再做拖动，靠 5px 死区和 `detail !== 0` 判断区分"拖动"与"点击"；
 * - 左上角浮出的圆形把手负责缩放，右下角固定（锚点用 right/bottom），
 *   键盘可用方向键/加减号微调、Home 或双击复位。
 */
export function FloatingPreviewCard({
  kind,
  label,
  actionLabel,
  title,
  dismissLabel = '关闭预览',
  onActivate,
  onDismiss,
  children,
  overlay,
  caption,
  completed = false,
  contentAspectRatio,
}: FloatingPreviewCardProps): React.ReactElement {
  const [{ position, width }, setLayout] = useAtom(floatingPreviewLayoutAtomFamily(kind))
  const writeBackLayout = useSetAtom(writeBackFloatingPreviewLayout)

  /**
   * 本次挂载期间是否改过布局。只有改过才在卸载/松手时落盘：
   * 没拖动过的卡片不该凭空把默认布局写进 localStorage。
   */
  const dirtyRef = React.useRef(false)
  const persistIfDirty = React.useCallback(() => {
    if (!dirtyRef.current) return
    dirtyRef.current = false
    writeBackLayout(kind)
  }, [writeBackLayout, kind])

  const [dragging, setDragging] = React.useState(false)
  const [measuredHeight, setMeasuredHeight] = React.useState<number | undefined>(undefined)
  const sectionRef = React.useRef<HTMLElement | null>(null)
  const dragRef = React.useRef<DragState | null>(null)
  const resizeRef = React.useRef<ResizeState | null>(null)
  /** 最近一次拖动"真的发生了"，用于吞掉紧随其后的 click。 */
  const movedRef = React.useRef(false)

  const exiting = useFloatingPreviewExiting()
  /** CU 卡片自带外框，外壳不再套圆角背景，否则会出现双边框。 */
  const frameless = kind === 'computer-use'

  const widthExpression =
    contentAspectRatio && Number.isFinite(contentAspectRatio) && contentAspectRatio > 0
      ? `min(var(--preview-width), calc(100vw - 48px), ${70 * contentAspectRatio}vh)`
      : 'min(var(--preview-width), calc(100vw - 48px))'

  // 退出动画期间整卡应彻底退出交互与无障碍树；inert 比 pointer-events 更彻底，
  // 能同时挡住 Tab 聚焦与读屏朗读
  React.useLayoutEffect(() => {
    sectionRef.current?.toggleAttribute('inert', exiting)
  }, [exiting])

  /** 以卡片当前实际尺寸夹取位置；section 未挂载时按 0 尺寸退化为只夹到视口左上。 */
  const clampToViewport = React.useCallback((next: { x: number; y: number }) => {
    const rect = sectionRef.current?.getBoundingClientRect()
    return clampPreviewPosition(
      next,
      { width: rect?.width ?? 0, height: rect?.height ?? 0 },
      { width: window.innerWidth, height: window.innerHeight },
    )
  }, [])

  // 内容高度会随图片加载、caption 出现而变化：把实测高度回写到外层容器，
  // 拖动时 height 已固定，外框不会因为内容重排而跳一下
  React.useLayoutEffect(() => {
    const section = sectionRef.current
    if (!section) return
    const measure = () => {
      setMeasuredHeight(section.getBoundingClientRect().height)
      setLayout((previous) => {
        if (!previous.position) return previous
        const clamped = clampToViewport(previous.position)
        // 只有真的越界才写，否则 resize 观察会把自己推进无限重渲染
        if (clamped.x === previous.position.x && clamped.y === previous.position.y) return previous
        return { ...previous, position: clamped }
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(section)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [clampToViewport, setLayout])

  // 卸载时补一次落盘，并把指针引用清空，避免残留 handler 操作已脱离文档的节点
  React.useLayoutEffect(() => () => {
    persistIfDirty()
    dragRef.current = null
    resizeRef.current = null
  }, [persistIfDirty])

  const handleDragStart = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary) return
    const rect = sectionRef.current?.getBoundingClientRect()
    if (!rect) return
    movedRef.current = false
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: { x: rect.left, y: rect.top },
      moved: false,
    }
    // 捕获指针：拖动中鼠标移出卡片也继续收到 move，手势不会中断
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleDragMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const offsetX = event.clientX - drag.startX
    const offsetY = event.clientY - drag.startY
    // 5px 死区：按下时的手抖不该被识别成拖动，否则每次点击都会顺手把卡片挪一两个像素
    if (!drag.moved && Math.hypot(offsetX, offsetY) < DRAG_THRESHOLD_PX) return
    drag.moved = true
    movedRef.current = true
    setDragging(true)
    dirtyRef.current = true
    const next = clampToViewport({ x: drag.origin.x + offsetX, y: drag.origin.y + offsetY })
    setLayout((previous) => ({ ...previous, position: next }))
  }

  const handleDragEnd = () => {
    dragRef.current = null
    setDragging(false)
    // 只有真的拖动过才落盘；单纯点击不会写 localStorage
    persistIfDirty()
  }

  const handleActivateClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    // 拖动结束后浏览器仍会派发一次 click。detail === 0 表示键盘触发（Space/Enter），
    // 那条路径没有拖动可能，必须放行
    if (event.detail !== 0 && movedRef.current) {
      movedRef.current = false
      return
    }
    onActivate()
  }

  const applyResize = (bounds: PreviewResizeAnchor, desiredWidth: number) => {
    const next = computeResizedPreviewWidth(bounds, desiredWidth, {
      width: window.innerWidth,
      height: window.innerHeight,
    })
    dirtyRef.current = true
    setLayout({ width: next.width, position: { x: next.x, y: next.y } })
  }

  const handleResizeStart = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary || !sectionRef.current) return
    resizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      bounds: sectionRef.current.getBoundingClientRect(),
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleResizeMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const resize = resizeRef.current
    if (!resize || resize.pointerId !== event.pointerId) return
    const ratio = resize.bounds.height / resize.bounds.width
    // 手柄在左上角：往左上拖是放大，所以位移取反；再按 ratio 把垂直位移折算成等效宽度。
    // 除以 (1 + ratio²) 是把"沿对角线方向的位移"投影到宽度轴上，缩放才跟手且不失真
    const horizontal = resize.startX - event.clientX
    const vertical = resize.startY - event.clientY
    applyResize(resize.bounds, resize.bounds.width + (horizontal + vertical * ratio) / (1 + ratio * ratio))
  }

  const handleResizeEnd = () => {
    resizeRef.current = null
    persistIfDirty()
  }

  const handleResizeReset = () => {
    if (!sectionRef.current) return
    applyResize(sectionRef.current.getBoundingClientRect(), PREVIEW_DEFAULT_WIDTH)
    persistIfDirty()
  }

  const handleResizeKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const grow = ['ArrowLeft', 'ArrowUp', '+', '='].includes(event.key)
    const shrink = ['ArrowRight', 'ArrowDown', '-'].includes(event.key)
    if ((!grow && !shrink && event.key !== 'Home') || !sectionRef.current) return
    // 方向键与加减号在页面上通常还有滚动/缩放的默认行为，必须先拦掉
    event.preventDefault()
    const bounds = sectionRef.current.getBoundingClientRect()
    applyResize(bounds, event.key === 'Home' ? PREVIEW_DEFAULT_WIDTH : bounds.width + (grow ? KEYBOARD_RESIZE_STEP_PX : -KEYBOARD_RESIZE_STEP_PX))
    persistIfDirty()
  }

  const containerStyle: PreviewStyleProperties = {
    width: widthExpression,
    '--preview-width': `${width}px`,
    // 有位置时才固定高度：未拖动时由内容自然撑开，避免首帧高度为 0 造成闪动
    height: position ? measuredHeight : undefined,
  }

  /** 退出动画时长由卡片写入 CSS 变量，CSS 侧只消费不写死。 */
  const surfaceStyle: PreviewStyleProperties = {
    '--preview-exit-duration': `${PREVIEW_EXIT_DURATION_MS}ms`,
  }

  const sectionStyle: PreviewStyleProperties = {
    '--preview-width': `${width}px`,
    width: widthExpression,
    ...(position ? { position: 'fixed' as const, left: position.x, top: position.y } : {}),
    pointerEvents: exiting ? 'none' : undefined,
  }

  return (
    <div className="shrink-0" style={containerStyle}>
      <section
        ref={sectionRef}
        aria-label={label}
        className="group titlebar-no-drag pointer-events-auto relative z-[80] shrink-0 select-none"
        style={sectionStyle}
      >
        <div
          className={cn(
            'floating-preview-surface relative',
            !frameless && 'rounded-lg bg-background shadow-xl shadow-black/20 dark:shadow-black/40 ring-1 ring-border/60',
          )}
          data-state={exiting ? 'exiting' : 'present'}
          style={surfaceStyle}
        >
          <button
            type="button"
            aria-label={actionLabel}
            title={title}
            className={cn(
              'block w-full touch-none overflow-hidden rounded-lg border-0 bg-transparent p-0 outline-offset-2',
              dragging ? 'cursor-grabbing' : 'cursor-grab',
            )}
            onPointerDown={handleDragStart}
            onPointerMove={handleDragMove}
            onPointerUp={handleDragEnd}
            onPointerCancel={handleDragEnd}
            onLostPointerCapture={handleDragEnd}
            onClick={handleActivateClick}
          >
            <span className="relative block">
              {children}
              {completed && <FloatingPreviewCompletionBadge />}
            </span>
            {caption && <FloatingPreviewCaption caption={caption} frameless={frameless} />}
          </button>
          {completed && (
            <span role="status" className="sr-only">
              {caption?.text ?? `${label}已结束`}
            </span>
          )}
          {overlay}
          <button
            type="button"
            aria-label={`调整${label}大小`}
            title="拖动左上角调整大小；方向键或加减号微调，双击恢复默认"
            className="absolute left-1 top-1 flex size-6 touch-none cursor-nwse-resize items-center justify-center rounded-full border-0 bg-black/60 p-0 text-white opacity-0 transition-opacity hover:bg-black/80 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
            onPointerDown={handleResizeStart}
            onPointerMove={handleResizeMove}
            onPointerUp={handleResizeEnd}
            onPointerCancel={handleResizeEnd}
            onLostPointerCapture={handleResizeEnd}
            onDoubleClick={handleResizeReset}
            onKeyDown={handleResizeKeyDown}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="size-3.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M4 10V4h6M20 14v6h-6M4 4l16 16" />
            </svg>
          </button>
          <button
            type="button"
            aria-label={dismissLabel}
            title={dismissLabel}
            onClick={onDismiss}
            className="absolute right-1 top-1 flex size-5 items-center justify-center rounded-full border-0 bg-black/60 p-0 text-white opacity-0 transition-opacity hover:bg-black/80 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </section>
    </div>
  )
}
