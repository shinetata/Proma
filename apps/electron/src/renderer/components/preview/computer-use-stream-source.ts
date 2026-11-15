/**
 * Computer Use 实时画面采集：把屏幕采集请求串行化，并按需向主进程申请授权。
 *
 * 浏览器对 `getDisplayMedia` 有一条硬限制：同一时刻只允许一个采集请求在途，
 * 并发调用会互相打断（后一次会打断前一次的授权弹窗或直接抛错）。预览卡在窗口切换、
 * 可见性变化、回退重连时会连续发起采集，因此这里必须排队而不是并发。
 */

/** 采集约束：分辨率与帧率都封顶在 960px / 10fps，桌面操作预览不需要更高画质。 */
const DISPLAY_MEDIA_CONSTRAINTS: DisplayMediaStreamOptions = {
  audio: false,
  video: {
    width: { ideal: 960, max: 960 },
    height: { ideal: 960, max: 960 },
    frameRate: { ideal: 10, max: 10 },
  },
}

export interface StreamRequestQueueDeps {
  /** 采集前向主进程登记一次性授权；未登记时 `getDisplayMedia` 会被主进程拒绝。 */
  prepare: (sessionId: string, id: string) => Promise<void>
  capture: (constraints: DisplayMediaStreamOptions) => Promise<MediaStream>
}

/**
 * 创建一个串行化的采集入口。
 *
 * 每次调用都挂在上一轮的 promise 链后面，所以请求严格按发起顺序执行。链上单独
 * `catch` 吞掉错误再续链：前一次采集失败（用户取消授权、驱动异常）不应该让后续
 * 请求一起永久失败，但调用方仍会从自己那次请求上拿到真实的 reject。
 */
export function createStreamRequestQueue(
  deps: StreamRequestQueueDeps,
): (sessionId: string, id: string, signal: AbortSignal) => Promise<MediaStream | null> {
  let chain: Promise<unknown> = Promise.resolve()

  return (sessionId, id, signal) => {
    const request = chain.then(async (): Promise<MediaStream | null> => {
      // 排队期间可能已经被取消（组件卸载、切走会话），不必再打扰主进程和用户。
      if (signal.aborted) return null
      await deps.prepare(sessionId, id)
      if (signal.aborted) return null

      const stream = await deps.capture(DISPLAY_MEDIA_CONSTRAINTS)
      if (signal.aborted) {
        // 采集成功但已过期：必须主动停掉轨道，否则摄像/录屏指示灯会一直亮着。
        stream.getTracks().forEach((track) => track.stop())
        return null
      }
      return stream
    })

    chain = request.catch(() => undefined)
    return request
  }
}

export const requestComputerUseStream = createStreamRequestQueue({
  prepare: (sessionId, id) => window.electronAPI.computerUse.prepareStream(sessionId, id),
  capture: (constraints) => navigator.mediaDevices.getDisplayMedia(constraints),
})
