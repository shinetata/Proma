/**
 * 紧凑窗口（手机屏 / 窄窗口）判定。
 *
 * 视口窄于 768 时，主界面切换成单列 + 抽屉：顶部一条紧凑标题栏承载
 * 「会话导航」与「工作区」两个入口，左右两栏都改成浮层，主内容独占整屏。
 * 阈值与商业版 0.22.60 一致。
 *
 * 状态放在 atom 里而不是每个组件各自读 window.innerWidth：跨越阈值时
 * 要连带收起已打开的抽屉，否则从宽窗拖进手机屏会留下一个悬空浮层。
 */
import { atom } from 'jotai'

/** 视口窄于该宽度即进入紧凑模式。 */
export const COMPACT_WINDOW_MAX_WIDTH = 768

export function isCompactWidth(width: number): boolean {
  return width < COMPACT_WINDOW_MAX_WIDTH
}

/** 当前是否处于紧凑窗口。初值按启动时的视口宽度算，之后只由 viewportWidthWriterAtom 更新。 */
export const compactWindowAtom = atom(
  typeof window !== 'undefined' && isCompactWidth(window.innerWidth),
)

/** 会话导航抽屉（左栏）是否展开。仅在紧凑模式下有意义。 */
export const compactNavigationOpenAtom = atom(false)

/**
 * 写入当前视口宽度。只在跨越阈值时改动 compactWindowAtom，
 * 并顺势收起抽屉：窗口从宽变窄（或反过来）时，旧抽屉状态不该继续生效。
 */
export const viewportWidthWriterAtom = atom(
  null,
  (get, set, width: number) => {
    const next = isCompactWidth(width)
    if (get(compactWindowAtom) === next) return
    set(compactNavigationOpenAtom, false)
    set(compactWindowAtom, next)
  },
)
