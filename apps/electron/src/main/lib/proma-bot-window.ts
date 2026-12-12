/**
 * Proma Bot 独立窗口
 *
 * Bot 有自己的一扇窗：不挤占主窗口的会话列表，可以一直开着等任务回报。
 * 位置和打开状态记在 settings.json，重启后按上次的样子恢复。
 */

import { BrowserWindow, app, screen } from 'electron'
import { join } from 'node:path'
import { getSettings, updateSettings } from './settings-service'
import { getIsQuitting } from './app-lifecycle'
import { getMainWindow } from './main-window-store'
import {
  getPersistableMainWindowState,
  normalizeWindowBoundsToVisibleArea,
} from './main-window-lifecycle'

const DEFAULT_WIDTH = 1100
const DEFAULT_HEIGHT = 760
const MIN_WIDTH = 520
const MIN_HEIGHT = 460

let current: BrowserWindow | null = null
let opener: BrowserWindow | null = null
let loading: Promise<void> | null = null
let documentRevision = 0

function focus(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function saveState(win: BrowserWindow, open: boolean): void {
  const state = getPersistableMainWindowState(win)
  if (!state) return
  try {
    updateSettings({ botWindowState: { ...state, open } })
  } catch (error) {
    console.warn('[Proma Bot] 保存窗口位置失败', error)
  }
}

function restoredBounds(): { bounds: Electron.Rectangle | null; maximized: boolean } {
  const saved = getSettings().botWindowState
  if (!saved) return { bounds: null, maximized: false }
  const bounds = normalizeWindowBoundsToVisibleArea(saved, screen.getAllDisplays(), screen.getPrimaryDisplay(), {
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    fallbackWidth: DEFAULT_WIDTH,
    fallbackHeight: DEFAULT_HEIGHT,
  })
  return { bounds, maximized: saved.isMaximized }
}

export function sendToPromaBotWindow(channel: string, ...args: unknown[]): void {
  if (!current || current.isDestroyed() || current.webContents.isDestroyed()) return
  current.webContents.send(channel, ...args)
}

/** 通知记账用它判断「用户正看着这个 Bot 吗」。 */
export function getPromaBotWindowView(): { document: number; focused: boolean } | null {
  if (!current || current.isDestroyed() || current.webContents.isDestroyed() || current.webContents.isCrashed()) {
    return null
  }
  return {
    document: documentRevision,
    focused: current.isVisible() && !current.isMinimized() && current.isFocused(),
  }
}

export function isPromaBotWindow(webContentsId: number): boolean {
  return !!current && !current.isDestroyed() && current.webContents.id === webContentsId
}

export function closePromaBotWindow(returnToAgent = false): void {
  const source = opener && !opener.isDestroyed() ? opener : getMainWindow()
  current?.close()
  if (returnToAgent && source && !source.isDestroyed()) focus(source)
}

export function wantsStartupRestore(): boolean {
  const settings = getSettings()
  return settings.botPreviewEnabled === true && settings.botWindowState?.open === true
}

/** 入口被关掉时窗口也要关：一个关不掉的 Bot 窗口比没有更糟。 */
export function closeBotWindowIfDisabled(): void {
  if (getSettings().botPreviewEnabled === true) return
  current?.close()
}

export async function openPromaBotWindow(source: BrowserWindow | null = getMainWindow()): Promise<void> {
  opener = source
  if (current && !current.isDestroyed()) {
    if (loading) return loading
    focus(current)
    return
  }

  const { bounds, maximized } = restoredBounds()
  const win = new BrowserWindow({
    title: 'Proma Bot',
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    ...(bounds ?? {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 18 } }
      : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  })
  if (maximized) win.maximize()
  current = win
  documentRevision++

  win.webContents.on('did-start-navigation', (details) => {
    if (current === win && details.isMainFrame && !details.isSameDocument) documentRevision++
  })
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  // 拖窗口会连续触发 resize/move：节流后再落盘。
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleSave = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      if (!win.isDestroyed()) saveState(win, true)
    }, 500)
  }
  win.on('resize', scheduleSave)
  win.on('move', scheduleSave)
  win.on('close', () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    saveState(win, getIsQuitting())
  })
  win.once('closed', () => {
    if (current === win) {
      current = null
      opener = null
      loading = null
    }
  })

  // 开发态连 Vite dev server，打包后读 renderer 产物；快捷键放大缩小由应用菜单统一处理。
  loading = (app.isPackaged
    ? win.loadFile(join(__dirname, 'renderer', 'index.html'), { query: { window: 'proma-bot' } })
    : win.loadURL('http://127.0.0.1:5173?window=proma-bot'))
    .then(() => {
      if (current !== win || win.isDestroyed()) return
      focus(win)
      saveState(win, true)
    })
    .catch((error) => {
      if (!win.isDestroyed()) win.destroy()
      throw error
    })
    .finally(() => {
      if (current === win) loading = null
    })

  return loading
}
