/**
 * MarqueeText — 被截断文本的悬停横向滚动
 *
 * 侧栏会话标题只占一行，长标题被 truncate 后看不全。组件在悬停时测量内容宽度，
 * 仅在真实溢出时把内容滚到末尾，移出后复位；未溢出时与普通 truncate 完全一致。
 * 滚动参数对齐商业版实现：140px/s、0.6s 下限、14s 上限、320ms 起始延迟。
 * 样式见 globals.css 的 .marquee-text 系列。
 */

import * as React from 'react'
import { cn } from '@/lib/utils'

/** 滚动速度（像素/秒）：偏快，长标题也能在 1-2 秒内看完。 */
export const MARQUEE_PX_PER_SECOND = 140

/** 最短滚动时长（秒），避免只溢出几个像素时产生闪烁式跳变。 */
export const MARQUEE_MIN_DURATION_SECONDS = 0.6

/** 最长滚动时长（秒），极端长标题也保持在可接受范围内。 */
export const MARQUEE_MAX_DURATION_SECONDS = 14

/** 小于该溢出量视为未截断，不做滚动（避免抗锯齿导致的 1px 抖动）。 */
export const MARQUEE_MIN_SHIFT_PX = 2

/** 悬停到开始滚动的延迟（毫秒），给用户一个「只是路过」的缓冲。 */
export const MARQUEE_START_DELAY_MS = 320

export interface MarqueeMetrics {
  /** 需要移动的像素距离，始终为正数。 */
  shift: number
  /** 滚到末尾所需时长（秒）。 */
  durationSeconds: number
}

/**
 * 依据容器宽度与内容宽度判断是否需要滚动，并算出位移与时长（纯函数，便于单测）。
 * 返回 null 表示内容未溢出，保持普通截断。
 */
export function getMarqueeMetrics(
  containerWidth: number,
  contentWidth: number,
): MarqueeMetrics | null {
  if (
    !Number.isFinite(containerWidth)
    || !Number.isFinite(contentWidth)
    || containerWidth <= 0
    || contentWidth <= 0
  ) {
    return null
  }

  const shift = contentWidth - containerWidth
  if (shift <= MARQUEE_MIN_SHIFT_PX) return null

  return {
    shift,
    durationSeconds: Math.min(
      MARQUEE_MAX_DURATION_SECONDS,
      Math.max(MARQUEE_MIN_DURATION_SECONDS, shift / MARQUEE_PX_PER_SECOND),
    ),
  }
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = React.useState(() => (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  ))

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const handleChange = (): void => setReduced(query.matches)
    handleChange()
    query.addEventListener('change', handleChange)
    return () => query.removeEventListener('change', handleChange)
  }, [])

  return reduced
}

export interface MarqueeTextProps extends Omit<React.ComponentProps<'span'>, 'children'> {
  children: React.ReactNode
}

/**
 * 单行文本：溢出时悬停横向滚动，未溢出时退化为普通截断。
 *
 * 位移与时长通过 CSS 变量 `--marquee-shift` / `--marquee-duration` / `--marquee-delay`
 * 交给内容层，用 transition 平滑滚动；移出容器后去掉这些变量即回到原位。
 */
export function MarqueeText({
  children,
  className,
  onMouseEnter,
  onMouseLeave,
  ...rest
}: MarqueeTextProps): React.ReactElement {
  const hostRef = React.useRef<HTMLSpanElement>(null)
  const contentRef = React.useRef<HTMLSpanElement>(null)
  const [metrics, setMetrics] = React.useState<MarqueeMetrics | null>(null)
  const reducedMotion = usePrefersReducedMotion()

  // 只在悬停与内容变化时测量：侧栏列表项带 content-visibility，离屏项不应产生布局读取。
  const measure = React.useCallback((): void => {
    const host = hostRef.current
    const content = contentRef.current
    if (!host || !content) return
    const next = getMarqueeMetrics(
      host.clientWidth,
      Math.max(content.scrollWidth, content.clientWidth),
    )
    setMetrics((prev) => {
      if (!next) return prev === null ? prev : null
      if (prev && Math.abs(prev.shift - next.shift) < 1
        && Math.abs(prev.durationSeconds - next.durationSeconds) < 0.05) {
        return prev
      }
      return next
    })
  }, [])

  // 内容变化后宽度可能改变，已溢出的标题需要重新计算位移与时长。
  React.useLayoutEffect(() => {
    if (metrics) measure()
  }, [children, measure, metrics])

  const active = metrics != null && !reducedMotion

  return (
    <span
      ref={hostRef}
      className={cn('marquee-text truncate', active && 'marquee-text-active', className)}
      style={active ? {
        ['--marquee-shift' as string]: `${-metrics.shift}px`,
        ['--marquee-duration' as string]: `${metrics.durationSeconds}s`,
        ['--marquee-delay' as string]: `${MARQUEE_START_DELAY_MS}ms`,
      } : undefined}
      onMouseEnter={(event) => {
        measure()
        onMouseEnter?.(event)
      }}
      onMouseLeave={(event) => {
        setMetrics(null)
        onMouseLeave?.(event)
      }}
      {...rest}
    >
      <span ref={contentRef} className="marquee-text-content">
        {children}
      </span>
    </span>
  )
}
