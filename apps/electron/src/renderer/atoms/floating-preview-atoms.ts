/**
 * 浮层预览布局 Atoms
 *
 * 布局分两层存：
 * 1. `floatingPreviewLayoutsAtom`：落盘的权威数据，按 kind 存三条，写一次是一次 localStorage 写入。
 * 2. `floatingPreviewOverridesAtom`：只在内存里的瞬时覆盖表。
 *
 * 为什么需要第二层：拖动时 pointermove 每帧都会更新位置，如果每帧都走 atomWithStorage，
 * 就等于每帧序列化并写一次 localStorage，长按拖动会明显掉帧。所以拖动/缩放期间只写瞬时表，
 * 松手或组件卸载时由 `writeBackFloatingPreviewLayout` 一次性落盘。
 */

import { atom } from 'jotai'
import { atomWithStorage } from 'jotai/utils'
import { atomFamily } from 'jotai-family'
import {
  normalizePreviewLayout,
  type FloatingPreviewKind,
  type FloatingPreviewLayout,
} from '@/components/preview/floating-preview-layout'

/** 三种浮层各自的宽度与位置；按 kind 持久化。 */
export const floatingPreviewLayoutsAtom = atomWithStorage<Record<string, unknown>>(
  'proma-floating-preview-layouts',
  {},
  undefined,
  { getOnInit: true },
)

/** 本次会话内尚未落盘的布局改动；键缺失表示该 kind 没有改动过。 */
const floatingPreviewOverridesAtom = atom<Partial<Record<FloatingPreviewKind, FloatingPreviewLayout>>>({})

/** 写入既可以直接给新布局，也可以给 updater（拖拽时按上一帧位置递推）。 */
export type FloatingPreviewLayoutUpdater =
  | FloatingPreviewLayout
  | ((previous: FloatingPreviewLayout) => FloatingPreviewLayout)

/** 三个 kind 的固定枚举，写回时用来补齐没被改动的那两条。 */
const FLOATING_PREVIEW_KINDS: readonly FloatingPreviewKind[] = ['browser', 'computer-use', 'terminal']

function areLayoutsEqual(previous: FloatingPreviewLayout, next: FloatingPreviewLayout): boolean {
  if (previous.width !== next.width) return false
  if (previous.position === next.position) return true
  if (!previous.position || !next.position) return false
  return previous.position.x === next.position.x && previous.position.y === next.position.y
}

/**
 * 单个 kind 的布局 atom。
 *
 * 注意：`atomFamily` 返回的是按参数缓存的 atom，必须由组件在渲染期通过 `useAtom` 双层读取
 * （atom 引用稳定，读写都会走同一个瞬时表），不要把它本身当普通 atom 订阅。
 */
export const floatingPreviewLayoutAtomFamily = atomFamily((kind: FloatingPreviewKind) =>
  atom<FloatingPreviewLayout, [FloatingPreviewLayoutUpdater], void>(
    (get) => get(floatingPreviewOverridesAtom)[kind] ?? normalizePreviewLayout(get(floatingPreviewLayoutsAtom), kind),
    (get, set, update: FloatingPreviewLayoutUpdater) => {
      const current =
        get(floatingPreviewOverridesAtom)[kind] ?? normalizePreviewLayout(get(floatingPreviewLayoutsAtom), kind)
      const next = typeof update === 'function' ? update(current) : update
      // 归一后的对象每次都是新引用，所以只能做浅比较；否则拖动时每帧都会触发重渲染
      if (areLayoutsEqual(current, next)) return
      set(floatingPreviewOverridesAtom, (previous) => ({ ...previous, [kind]: next }))
    },
  ),
)

/**
 * 把某个 kind 的瞬时布局落盘。
 *
 * 三条 kind 都要显式归一后一起写：如果只写改动的那一条，atomWithStorage 会用新对象整体覆盖，
 * 另外两条就从 localStorage 里消失了，下次打开两个浮层全部回到默认位置。
 */
export const writeBackFloatingPreviewLayout = atom(
  null,
  (get, set, kind: FloatingPreviewKind) => {
    const override = get(floatingPreviewOverridesAtom)[kind]
    if (!override) return
    set(floatingPreviewLayoutsAtom, (stored) => {
      const next: Record<string, unknown> = {}
      for (const other of FLOATING_PREVIEW_KINDS) {
        next[other] = normalizePreviewLayout(stored, other)
      }
      next[kind] = override
      return next
    })
  },
)
