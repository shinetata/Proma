/**
 * Computer Use 原生窗口实时预览的屏幕采集授权
 *
 * 实时预览走 `navigator.mediaDevices.getDisplayMedia`，Chromium 会先请求主进程决定
 * 采集源。默认行为会弹出系统窗口选择器，让受管页面有机会诱导用户共享任意窗口；
 * 这里改为一次性 grant 模式：只有调用方先通过 IPC 声明"我要预览这个 windowId"，
 * 且该窗口正是主进程当前记录的预览目标时，才在随后那次 getDisplayMedia 回调里
 * 交出对应 source。grant 绑定在发起请求的 frame 上，10 秒过期，消费即销毁。
 */

import { desktopCapturer } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { getMainWindow } from './main-window-store'
import { computerUsePreview } from './computer-use-preview'
import type { ComputerUsePreviewInput } from './computer-use-preview'
import { findComputerUseWindowSource, getComputerUseWindowSources } from './computer-use-window-source'

/** 授权有效期：足够覆盖 renderer 从 invoke 到 getDisplayMedia 的一次往返。 */
const GRANT_TTL_MS = 10_000

interface StreamGrant {
  sessionId: string
  id: string
  windowId: number
  expiresAt: number
}

interface StreamBrokerDependencies {
  /** 读取主进程当前记录的预览目标；不是运行中的窗口预览时返回 null。 */
  getTarget: (sessionId: string, id: string) => ComputerUsePreviewInput | null
  /** 真正交出来源时回调，用于标记实时流已验证。 */
  onGranted?: (sessionId: string, id: string) => void
  /** 只枚举窗口 ID，不生成缩略图。 */
  getSources: () => Promise<Electron.DesktopCapturerSource[]>
  now?: () => number
}

/**
 * 一次性采集授权的中转。
 *
 * 之所以用 WeakMap 按 frame 绑定而不是按 session：同一会话可能出现多个窗口，
 * 采集授权必须精确对应当前发起 getDisplayMedia 的那个 frame，否则并发窗口
 * 之间会互相拿到对方的画面。
 */
export class ComputerUseStreamBroker {
  private readonly grants = new WeakMap<Electron.WebFrameMain, StreamGrant>()

  constructor(private readonly dependencies: StreamBrokerDependencies) {}

  /** 登记一次待消费的采集授权；目标不是运行中的窗口预览时直接拒绝。 */
  prepare(frame: Electron.WebFrameMain, sessionId: string, id: string): void {
    const target = this.dependencies.getTarget(sessionId, id)
    if (target?.target !== 'window' || !target.windowId) throw new Error('预览窗口已失效')
    this.grants.set(frame, {
      sessionId,
      id,
      windowId: target.windowId,
      expiresAt: this.now() + GRANT_TTL_MS,
    })
  }

  /**
   * 消费授权并返回可采集的窗口来源。
   *
   * 无论成功与否 grant 都立即销毁，防止重复消费；枚举来源期间目标可能已变化，
   * 所以拿到 sources 之后要再校验一次。
   */
  async consume(frame: Electron.WebFrameMain): Promise<Electron.DesktopCapturerSource | null> {
    const grant = this.grants.get(frame)
    this.grants.delete(frame)
    if (!grant || !this.isCurrent(grant)) return null

    const sources = await this.dependencies.getSources()
    if (!this.isCurrent(grant)) return null

    const source = findComputerUseWindowSource(sources, grant.windowId) ?? null
    if (source) this.dependencies.onGranted?.(grant.sessionId, grant.id)
    return source
  }

  private now(): number {
    return this.dependencies.now?.() ?? Date.now()
  }

  /** grant 必须同时满足：未过期、仍是窗口预览、windowId 未变。 */
  private isCurrent(grant: StreamGrant): boolean {
    const target = this.dependencies.getTarget(grant.sessionId, grant.id)
    return this.now() < grant.expiresAt && target?.target === 'window' && target.windowId === grant.windowId
  }
}

const broker = new ComputerUseStreamBroker({
  getTarget: (sessionId, id) => computerUsePreview.getStreamTarget(sessionId, id),
  onGranted: (sessionId, id) => computerUsePreview.watchStreamTarget(sessionId, id),
  getSources: getComputerUseWindowSources,
})

/**
 * 已经安装过 display media handler 的 session。
 *
 * `setDisplayMediaRequestHandler` 是 per-session 的，重复安装会覆盖并泄漏旧回调；
 * 用 WeakSet 记录即可随 session 一起回收。
 */
const configuredSessions = new WeakSet<Electron.Session>()

/** 原生采集只服务主窗口主 frame，避免受管页面或子 frame 自行申请桌面采集。 */
export function assertComputerUseStreamSender(event: IpcMainInvokeEvent): void {
  const main = getMainWindow()
  if (!main || event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame) {
    throw new Error('只有主窗口可以请求 CU 预览流')
  }
}

/**
 * 为指定预览登记原生窗口实时流授权。
 *
 * 平台不支持或调用方身份不符时抛错；renderer 据此回退到截图预览即可，
 * 不要把它当成安装失败。
 */
export function prepareComputerUseStream(event: IpcMainInvokeEvent, sessionId: string, id: string): void {
  assertComputerUseStreamSender(event)
  if (process.platform !== 'darwin' || !event.senderFrame) {
    throw new Error('此平台不支持原生窗口预览')
  }

  const session = event.sender.session
  if (!configuredSessions.has(session)) {
    configuredSessions.add(session)
    session.setDisplayMediaRequestHandler(
      (request, callback) => {
        const main = getMainWindow()
        // 音频一律拒绝：预览只需要画面，多申请一项权限就会扩大授权面。
        if (
          !request.frame
          || !main
          || request.frame !== main.webContents.mainFrame
          || !request.videoRequested
          || request.audioRequested
        ) {
          callback({})
          return
        }
        const frame = request.frame
        void broker.consume(frame).then(
          (source) => {
            // 回调前主窗口可能已被替换，重新确认后再交出画面。
            const current = getMainWindow()
            callback(source && current?.webContents.mainFrame === frame ? { video: source } : {})
          },
          () => callback({})
        )
      },
      { useSystemPicker: false }
    )
  }

  broker.prepare(event.senderFrame, sessionId, id)
}
