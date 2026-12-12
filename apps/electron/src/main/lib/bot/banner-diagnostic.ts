/**
 * 系统通知自检
 *
 * macOS 上通知能不能出来取决于系统设置，用户在开启 Bot 前先测一次，
 * 免得「任务做完了没提醒」被误当成 Bot 的 bug。
 */

import { app, Notification, shell } from 'electron'

export type BannerTestResult =
  | { status: 'delivered' }
  | { status: 'unavailable' }
  | { status: 'unconfirmed' }
  | { status: 'failed'; reason?: string }

let pending: Promise<BannerTestResult> | undefined

export function testBotSystemBanner(): Promise<BannerTestResult> {
  if (pending) return pending
  if (!Notification.isSupported()) return Promise.resolve({ status: 'unavailable' })

  const id = `proma-bot-test-${crypto.randomUUID()}`
  const notice = new Notification({
    id,
    title: 'Proma Bot',
    body: '系统横幅测试：如果能看到这条消息，通知已送达。',
    silent: true,
  })

  pending = new Promise<BannerTestResult>((resolve) => {
    const finish = (result: BannerTestResult): void => {
      clearTimeout(timer)
      resolve(result)
    }
    // 3.5 秒内既没失败也没显示：多半被系统静默拦掉了，如实说「未确认」。
    const timer = setTimeout(() => finish({ status: 'unconfirmed' }), 3500)
    notice.once('failed', (_event, reason) => finish({ status: 'failed', reason }))
    notice.once('show', () => finish({ status: 'delivered' }))
    notice.show()
  }).finally(() => {
    pending = undefined
  })

  return pending
}

/** 直接跳到系统的通知设置页；没有这个能力就静默返回。 */
export async function openBotNotificationSettings(): Promise<void> {
  if (process.platform === 'darwin') {
    const bundle = app.isPackaged ? 'cool.proma.app' : 'com.github.Electron'
    await shell.openExternal(`x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${bundle}`)
  } else if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:notifications')
  }
}
