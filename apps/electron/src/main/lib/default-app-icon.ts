/**
 * 默认应用（打开某类文件的关联 App）的图标抓取。
 *
 * 单独成模块的原因：macOS 上取 App 图标曾让主进程直接 SIGTRAP 退出，
 * 需要能被独立脚本真实调用来做回归验证。
 */

import { app } from 'electron'
import { runCmd } from './run-cmd'

/**
 * 取 App/文件图标，返回 PNG dataURL；取不到返回空串。
 *
 * macOS 上绝不能给 `app.getFileIcon` 传 `size: 'large'`：
 * Electron 把它映射成 `IconLoader::IconSize::LARGE`（枚举值 2），而 Chromium 的
 * `chrome/browser/icon_loader_mac.mm` 里 `ReadIcon()` 只处理 ALL(3)/SMALL(0)/NORMAL(1)，
 * 其余走 `default: NOTREACHED()`。该宏在 release 构建里是致命检查，编译成 `brk #0`，
 * 主进程当场被 SIGTRAP 终止，JS 层 try/catch 拦不住（Promise 永远不会 settle）。
 * Chromium 头文件注释也写明 `LARGE // Windows: 32x32, Linux: 48x48, Mac: Unsupported`。
 */
export async function getAppIconDataUrl(appPath: string): Promise<string> {
  if (process.platform === 'darwin') {
    // 优先用 sips 把 bundle 里的 .icns 转成 64×64 PNG：覆盖更全、尺寸可控。
    // 不要用 nativeImage.createFromPath(.icns) + resize ——某些 Electron 版本对
    // 多分辨率 .icns resize 时会 SIGTRAP 直接崩主进程。
    if (appPath.endsWith('.app')) {
      const dataUrl = await getMacAppIconViaSips(appPath)
      if (dataUrl) return dataUrl
    }
    // 现代 Xcode 工程常常只留 Assets.car 而没有独立 .icns，sips 这条路会落空。
    // 兜底一律用 normal（32×32），够用且不会触发上面的致命断言。
    const fallbackIcon = await app.getFileIcon(appPath, { size: 'normal' })
    return fallbackIcon.isEmpty() ? '' : fallbackIcon.toDataURL()
  }

  const icon = await app.getFileIcon(appPath, { size: 'large' })
  return icon.isEmpty() ? '' : icon.toDataURL()
}

async function getMacAppIconViaSips(appPath: string): Promise<string> {
  const { existsSync, readFileSync, unlinkSync, mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')

  // 找 .icns 文件
  const resourcesDir = join(appPath, 'Contents', 'Resources')
  const plistPath = join(appPath, 'Contents', 'Info.plist')
  let iconName: string | null = null
  if (existsSync(plistPath)) {
    const r = await runCmd('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIconFile', plistPath], { timeoutMs: 2000 })
    if (r.status === 0) iconName = r.stdout.trim()
  }
  const candidates: string[] = []
  if (iconName) candidates.push(join(resourcesDir, iconName.endsWith('.icns') ? iconName : `${iconName}.icns`))
  candidates.push(join(resourcesDir, 'AppIcon.icns'), join(resourcesDir, 'app.icns'), join(resourcesDir, 'icon.icns'))
  const icnsPath = candidates.find((p) => existsSync(p))
  if (!icnsPath) return ''

  const tmp = mkdtempSync(join(tmpdir(), 'proma-icon-'))
  const outPath = join(tmp, 'icon.png')
  try {
    const r = await runCmd('sips', ['-s', 'format', 'png', '-Z', '64', icnsPath, '--out', outPath], { timeoutMs: 4000 })
    if (r.status !== 0 || !existsSync(outPath)) return ''
    const buf = readFileSync(outPath)
    return `data:image/png;base64,${buf.toString('base64')}`
  } finally {
    try { if (existsSync(outPath)) unlinkSync(outPath) } catch { /* ignore */ }
  }
}
