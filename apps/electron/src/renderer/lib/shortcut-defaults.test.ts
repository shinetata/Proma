import { describe, expect, test } from 'bun:test'
import { DEFAULT_SHORTCUTS } from './shortcut-defaults'

describe('font size and native zoom shortcuts', () => {
  test('registers the text-size shortcuts and keeps them separate from interface zoom', () => {
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'font-size-increase')).toMatchObject({
      defaultMac: 'Cmd+Plus',
      defaultWin: 'Ctrl+Plus',
      category: 'app',
    })
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'font-size-decrease')).toMatchObject({
      defaultMac: 'Cmd+Minus',
      defaultWin: 'Ctrl+Minus',
      category: 'app',
    })
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'font-size-reset')).toMatchObject({
      defaultMac: 'Cmd+0',
      defaultWin: 'Ctrl+0',
      category: 'app',
    })
  })

  test('uses Shift-modified accelerators for native interface zoom', () => {
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'zoom-in')).toMatchObject({
      defaultMac: 'Cmd+Shift+Plus',
      defaultWin: 'Ctrl+Shift+Plus',
      readonly: true,
    })
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'zoom-out')).toMatchObject({
      defaultMac: 'Cmd+Shift+Minus',
      defaultWin: 'Ctrl+Shift+Minus',
      readonly: true,
    })
    expect(DEFAULT_SHORTCUTS.find((shortcut) => shortcut.id === 'reset-zoom')).toMatchObject({
      defaultMac: 'Cmd+Shift+0',
      defaultWin: 'Ctrl+Shift+0',
      readonly: true,
    })
  })
})
