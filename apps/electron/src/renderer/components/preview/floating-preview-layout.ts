/**
 * 浮层预览布局 — 纯函数模块
 *
 * 不放 React、不放 jotai：拖拽与缩放的位置数学都在这里，便于单测。
 * 商业版的同一段逻辑混在渲染产物里（`EC`/`Xze`/`Kze`），这里按语义拆成三个函数，
 * 算法本身保持等价。
 */

/** 首次出现、以及双击/Home 键复位时的默认宽度。 */
export const PREVIEW_DEFAULT_WIDTH = 320

/** 缩小下限：再窄图片和 caption 就无法辨认。 */
export const PREVIEW_MIN_WIDTH = 240

/** 放大上限：浮层只是辅助预览，过宽会盖住主工作区。 */
export const PREVIEW_MAX_WIDTH = 560

/** 退出动画时长，必须与 globals.css 里 `--preview-exit-duration` 的兜底值一致。 */
export const PREVIEW_EXIT_DURATION_MS = 320

/** 浮层预览的三种来源。 */
export type FloatingPreviewKind = 'browser' | 'computer-use' | 'terminal'

/** 单个浮层的位置与宽度；position 为 null 表示尚未被用户拖动过，走 dock 的默认停靠。 */
export interface FloatingPreviewLayout {
  width: number
  position: { x: number; y: number } | null
}

/**
 * 把持久化里的任意值收敛为合法布局。
 *
 * localStorage 是跨版本共享的，早期版本写过什么形状都可能：非对象、宽度是字符串、
 * 位置缺一个轴、宽度为 0 或负数。任何一项不合法都整体回落到默认值，
 * 而不是局部修补——局部修补出来的混合状态更难解释。
 */
export function normalizePreviewLayout(
  stored: Record<string, unknown> | null | undefined,
  kind: string,
): FloatingPreviewLayout {
  const candidate = stored && typeof stored === 'object' ? stored[kind] : null
  if (!candidate || typeof candidate !== 'object') {
    return { width: PREVIEW_DEFAULT_WIDTH, position: null }
  }

  const { width, position } = candidate as { width?: unknown; position?: unknown }
  const storedPosition = position && typeof position === 'object' ? (position as { x?: unknown; y?: unknown }) : null

  return {
    width:
      typeof width === 'number' && Number.isFinite(width) && width > 0
        ? Math.min(width, PREVIEW_MAX_WIDTH)
        : PREVIEW_DEFAULT_WIDTH,
    position:
      storedPosition
      && typeof storedPosition.x === 'number'
      && Number.isFinite(storedPosition.x)
      && typeof storedPosition.y === 'number'
      && Number.isFinite(storedPosition.y)
        // 负坐标会让卡片不可见，且用户无法再抓回来，直接夹到 0
        ? { x: Math.max(0, storedPosition.x), y: Math.max(0, storedPosition.y) }
        : null,
  }
}

/**
 * 把位置夹进视口，保证整卡可见。
 *
 * 窗口缩小、或持久化的位置来自更大的屏幕时，卡片会跑到视口外；
 * 这里以整卡尺寸为基准，而不是只留一个角可见。
 */
export function clampPreviewPosition(
  position: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(position.x, viewport.width - size.width)),
    y: Math.max(0, Math.min(position.y, viewport.height - size.height)),
  }
}

/**
 * 缩放手柄用的锚点矩形。结构上兼容 DOMRect，所以调用方可以直接把 getBoundingClientRect 传进来。
 */
export interface PreviewResizeAnchor {
  width: number
  height: number
  right: number
  bottom: number
}

/**
 * 由当前卡片矩形与目标宽度，算出贴住右下方向展开的新宽高与位置。
 *
 * 用 right/bottom 作锚点而不是 x/y：缩放时右下角固定，视觉上方框不会整体漂移；
 * 手柄在左上角，用户托动手柄时右下角本就是静止的那一角。
 *
 * 宽度受四重约束：最大宽度、视口宽度留边、右侧剩余空间、以及"高度不超过 70vh"
 * 反推出的宽度（按当前宽高比折算）。最后一重是为了让图不被裁成一条缝。
 */
export function computeResizedPreviewWidth(
  anchor: PreviewResizeAnchor,
  desiredWidth: number,
  viewport: { width: number; height: number },
): { x: number; y: number; width: number } {
  const ratio = anchor.height / Math.max(1, anchor.width)
  // 12px 留边，同时把锚点自身也夹住，避免卡片已经贴边时算出负数空间
  const right = Math.min(anchor.right, viewport.width - 12)
  const bottom = Math.min(anchor.bottom, viewport.height - 12)
  const availableWidth = Math.max(
    1,
    Math.min(
      PREVIEW_MAX_WIDTH,
      viewport.width - 48,
      right - 12,
      Math.min(bottom - 12, viewport.height * 0.7) / Math.max(0.01, ratio),
    ),
  )
  // 上限之外还要尊重用户意图；但当可用空间已经小于最小宽度时，以可用空间为准，
  // 否则卡片会越界。等价于在 [min(MIN, available), available] 区间内取 desiredWidth。
  const width = Math.min(availableWidth, Math.max(Math.min(PREVIEW_MIN_WIDTH, availableWidth), desiredWidth))

  return {
    x: Math.max(0, right - width),
    y: Math.max(0, bottom - width * ratio),
    width,
  }
}
