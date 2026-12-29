import { atom } from 'jotai'
import type { AppSettings } from '../../types'

export type FontSizeKey = 'content' | 'code' | 'terminal'

export interface FontSizeSettings {
  content: number
  code: number
  terminal: number
}

const FONT_SIZE_CONFIG = {
  content: { field: 'contentFontSize', min: 10, max: 22, default: 15 },
  code: { field: 'codeFontSize', min: 10, max: 16, default: 12 },
  terminal: { field: 'terminalFontSize', min: 10, max: 20, default: 14 },
} as const satisfies Record<FontSizeKey, {
  field: 'contentFontSize' | 'codeFontSize' | 'terminalFontSize'
  min: number
  max: number
  default: number
}>

export const FONT_SIZE_KEYS: readonly FontSizeKey[] = ['content', 'code', 'terminal']

export const DEFAULT_FONT_SIZE_SETTINGS: FontSizeSettings = {
  content: FONT_SIZE_CONFIG.content.default,
  code: FONT_SIZE_CONFIG.code.default,
  terminal: FONT_SIZE_CONFIG.terminal.default,
}

export const fontSizeSettingsAtom = atom<FontSizeSettings>(DEFAULT_FONT_SIZE_SETTINGS)

export function normalizeFontSize(key: FontSizeKey, value: unknown): number {
  const { min, max, default: fallback } = FONT_SIZE_CONFIG[key]
  const rounded = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
  return Math.min(max, Math.max(min, rounded))
}

export function normalizeFontSizeSettings(
  settings: Partial<Pick<AppSettings, 'contentFontSize' | 'codeFontSize' | 'terminalFontSize' | 'markdownFontSize'>>,
): FontSizeSettings {
  const legacyContentSize = settings.markdownFontSize === 'small'
    ? 14
    : settings.markdownFontSize === 'medium'
      ? 16
      : settings.markdownFontSize === 'large'
        ? 18
        : undefined

  return {
    content: normalizeFontSize('content', settings.contentFontSize ?? legacyContentSize),
    code: normalizeFontSize('code', settings.codeFontSize),
    terminal: normalizeFontSize('terminal', settings.terminalFontSize),
  }
}

export function createFontSizeSettingsPatch(
  sizes: FontSizeSettings,
  keys: readonly FontSizeKey[] = FONT_SIZE_KEYS,
): Partial<AppSettings> {
  const patch: Partial<AppSettings> = {}
  for (const key of keys) {
    patch[FONT_SIZE_CONFIG[key].field] = sizes[key]
  }
  return patch
}

/** 写入独立 CSS 变量；字号只影响阅读内容与代码，不改变整页缩放。 */
export function applyFontSizeSettingsToDOM(sizes: FontSizeSettings): void {
  const root = document.documentElement.style
  root.setProperty('--content-font-size', `${sizes.content}px`)
  root.setProperty('--code-font-size', `${sizes.code}px`)
  root.setProperty('--content-font-delta', `${sizes.content - DEFAULT_FONT_SIZE_SETTINGS.content}px`)
  root.setProperty('--code-font-delta', `${sizes.code - DEFAULT_FONT_SIZE_SETTINGS.code}px`)
  root.setProperty('--reading-font-size-offset', `${sizes.content - DEFAULT_FONT_SIZE_SETTINGS.content}px`)
  root.setProperty('--md-preview-font-size', `${sizes.content}px`)
  root.setProperty('--chat-body-font-size', `${sizes.content}px`)
}

/** 从持久化设置初始化，并接收主进程广播的跨窗口变更。 */
export function initializeFontSizeSettings(setSizes: (sizes: FontSizeSettings) => void): () => void {
  let active = true
  let changeVersion = 0
  const apply = (raw: Partial<AppSettings>): void => {
    const sizes = normalizeFontSizeSettings(raw)
    setSizes(sizes)
    applyFontSizeSettingsToDOM(sizes)
  }

  const unsubscribe = window.electronAPI.onFontSettingsChanged((settings) => {
    changeVersion += 1
    if (active) apply(settings)
  })
  const initialVersion = changeVersion
  void window.electronAPI.getSettings().then((settings) => {
    if (active && changeVersion === initialVersion) apply(settings)
  }).catch((error: unknown) => {
    console.error('[字号] 初始化失败:', error)
    if (active && changeVersion === initialVersion) {
      setSizes(DEFAULT_FONT_SIZE_SETTINGS)
      applyFontSizeSettingsToDOM(DEFAULT_FONT_SIZE_SETTINGS)
    }
  })

  return () => {
    active = false
    unsubscribe()
  }
}
