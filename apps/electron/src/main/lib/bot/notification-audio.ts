/**
 * Bot 来信提示音
 *
 * 用 WebContentsView 跑一个极小的播放器页面：主进程不能直接放音频，
 * 又不想为了一个提示音把音频库打进主进程。播放器 30 秒没人用就释放。
 */

import { join } from 'node:path'
import { app, WebContentsView } from 'electron'
import { resolveBotNoticeSound } from '../../../types/bot-notice-sound'
import { getSettings } from '../settings-service'
import { getIsQuitting } from '../app-lifecycle'

interface AudioHost {
  view: WebContentsView
  ready: Promise<void>
}

let host: AudioHost | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined

function releaseHost(): void {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = undefined
  const current = host
  host = undefined
  app.removeListener('will-quit', releaseHost)
  if (current && !current.view.webContents.isDestroyed()) current.view.webContents.close()
}

function getHost(): AudioHost {
  if (host && !host.view.webContents.isDestroyed()) return host
  releaseHost()

  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  const contents = view.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  // 开发态读源码目录，打包后读 renderer 产物。
  const root = app.isPackaged
    ? join(__dirname, 'renderer')
    : join(__dirname, '../src/renderer/public')
  host = { view, ready: contents.loadFile(join(root, 'bot-sounds', 'player.html')) }
  app.once('will-quit', releaseHost)
  return host
}

export function playBotNoticeSound(): void {
  if (!app.isReady() || getIsQuitting()) return
  void (async () => {
    const sound = resolveBotNoticeSound(getSettings())
    if (!sound) return
    const current = getHost()
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(releaseHost, 30_000)
    try {
      await current.ready
    } catch (error) {
      if (current === host) releaseHost()
      throw error
    }
    if (host !== current || getIsQuitting() || current.view.webContents.isDestroyed()) return
    await current.view.webContents.executeJavaScript(`window.promaBotPlay(${JSON.stringify(sound)})`)
  })().catch((error) => console.warn('[Proma Bot] 提示音不可用:', error))
}
