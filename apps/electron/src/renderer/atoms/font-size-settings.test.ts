import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_FONT_SIZE_SETTINGS,
  normalizeFontSize,
  normalizeFontSizeSettings,
} from './font-size-settings'

describe('font size settings', () => {
  test('uses commercial defaults and clamps each font category independently', () => {
    expect(normalizeFontSizeSettings({})).toEqual(DEFAULT_FONT_SIZE_SETTINGS)
    expect(normalizeFontSize('content', 40)).toBe(22)
    expect(normalizeFontSize('code', 8)).toBe(10)
    expect(normalizeFontSize('terminal', 15.6)).toBe(16)
  })

  test('uses the saved legacy Markdown size only when no content size exists', () => {
    expect(normalizeFontSizeSettings({ markdownFontSize: 'large' }).content).toBe(18)
    expect(normalizeFontSizeSettings({ contentFontSize: 15, markdownFontSize: 'large' }).content).toBe(15)
  })
})
