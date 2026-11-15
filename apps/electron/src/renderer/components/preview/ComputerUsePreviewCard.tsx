/**
 * Computer Use 预览卡：把 Agent 正在操作的窗口/桌面实时呈现在右下角浮层里。
 *
 * 状态全部来自主进程（`window.electronAPI.computerUse`），渲染层只负责按 800ms 轮询
 * 拉取快照、把图片宽高比补齐、处理完成/错误/重试/回退这些展示分支。这里刻意不做本地
 * 状态推导：主进程才知道采集是否成功、窗口是否还在。
 */

import * as React from 'react'
import { atom, useAtom } from 'jotai'
import { Loader2, VideoOff } from 'lucide-react'
import type { ComputerUsePreviewSnapshot } from '@proma/shared'
import {
  FloatingPreviewCard,
  FloatingPreviewExitBoundary,
  useFloatingPreviewExiting,
} from '@/components/preview/floating-preview-shell'
import { requestComputerUseStream } from '@/components/preview/computer-use-stream-source'

/** 快照轮询间隔。桌面操作本身是秒级动作，800ms 足够跟手，也不至于把主进程打满。 */
const PREVIEW_POLL_INTERVAL_MS = 800

/** 采集授权后等待首帧的上限；超过就退回截图预览，避免卡片一直转圈。 */
const STREAM_CONNECT_TIMEOUT_MS = 8000

/** 正常完成后停留的时间：让完成动画播完再消失，用户才能看到"已完成"而不是啪一下没了。 */
export const PREVIEW_FINISHED_DISMISS_DELAY_MS = 900

/**
 * 预览快照 + 渲染层补出来的图片宽高比。
 *
 * 主进程不知道图片的像素尺寸，只有渲染层解码后才知道；卡片用它把高度限制在 70vh 内，
 * 所以这个字段只能在这里派生，不能进共享类型。
 */
export interface ComputerUsePreviewFrame extends ComputerUsePreviewSnapshot {
  imageAspectRatio?: number
}

/**
 * 预览快照的模块级单例。
 *
 * 不按 session 分，因为同一时刻只可能有一个会话在操作桌面；按 session 拆只会让
 * 浮层在不同会话间来回闪烁，且清理逻辑翻倍。放在本文件内而非 atoms 目录，
 * 是为了不让这个只有预览卡关心的瞬时状态进入全局 atom 面。
 */
const computerUsePreviewFrameAtom = atom<ComputerUsePreviewFrame | null>(null)

/** 在途的用户动作（回退流、重试）。轮询看到它就跳过本轮，避免旧快照盖掉动作结果。 */
interface PendingAction {
  canceled: boolean
}

/**
 * 把图片解出宽高比后挂到快照上；没有图片（native-stream）时原样返回。
 *
 * `decode()` 是异步的，所以调用方要自己再确认一次是否已被取消——解码期间用户
 * 完全可能已经关掉卡片。
 */
export async function withImageAspectRatio(
  snapshot: ComputerUsePreviewSnapshot | null,
): Promise<ComputerUsePreviewFrame | null> {
  if (!snapshot?.image) return snapshot
  const image = new Image()
  image.src = snapshot.image
  await image.decode()
  return { ...snapshot, imageAspectRatio: image.naturalWidth / image.naturalHeight }
}

/**
 * Electron 的 IPC 失败会把通道名包进 message，形如
 * `Error invoking remote method 'computer-use:activate-preview': Error: …`。
 * 这段前缀对用户没有信息量，展示前剥掉。
 */
function stripIpcErrorPrefix(message: string): string {
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

export interface ComputerUseStreamViewProps {
  sessionId: string
  id: string
  label: string
  /** 仅当主进程仍在采集（status === 'running'）时为真。 */
  active: boolean
  onAspectRatio: (ratio: number) => void
  /** 流不可用（超时、轨道结束、采集失败）时通知外层退回截图预览。 */
  onFallback: () => void
}

/**
 * 原生屏幕流画面。
 *
 * 与截图预览的差别在于它是一条实时 `MediaStream`：因此必须自己管生命周期——
 * 建流、超时、轨道结束、页面隐藏、组件卸载五条路径都要把采集彻底停掉，否则
 * 系统的录屏指示灯会一直亮着。
 */
export function ComputerUseStreamView({
  sessionId,
  id,
  label,
  active,
  onAspectRatio,
  onFallback,
}: ComputerUseStreamViewProps): React.ReactElement {
  const videoRef = React.useRef<HTMLVideoElement | null>(null)
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const [ready, setReady] = React.useState(false)
  // 回调走 ref：父组件每次轮询都会新建函数，若进依赖数组会让视频流每 800ms 重建一次。
  const callbacksRef = React.useRef({ onAspectRatio, onFallback })
  callbacksRef.current = { onAspectRatio, onFallback }
  const exiting = useFloatingPreviewExiting()

  React.useEffect(() => {
    const video = videoRef.current
    const canvas = canvasRef.current
    if (!video || !canvas) return

    let teardown: () => void = () => {}

    const connect = (): (() => void) => {
      const controller = new AbortController()
      let stream: MediaStream | null = null
      let timeoutId: ReturnType<typeof setTimeout> | undefined

      /**
       * 把当前帧画到 canvas，再隐藏 video。
       *
       * 停流之后 video 会变成空白/黑块，切走或重连的一瞬间就会闪一下白底。
       * 用最后一帧顶住这块区域，视觉上是"画面停住"而不是"卡片闪一下"。
       */
      const freezeLastFrame = (): void => {
        try {
          if (
            video.srcObject &&
            video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
            video.videoWidth > 0 &&
            video.videoHeight > 0
          ) {
            canvas.width = video.videoWidth
            canvas.height = video.videoHeight
            canvas.getContext('2d')?.drawImage(video, 0, 0)
            canvas.hidden = false
          }
        } catch {
          // 跨进程视频帧偶尔无法绘制：放弃冻结即可，不能因此打断后面的停流清理。
        }
        video.hidden = true
        video.pause()
        video.srcObject = null
      }

      const stop = (): void => {
        if (controller.signal.aborted) return
        controller.abort()
        clearTimeout(timeoutId)
        freezeLastFrame()
        stream?.getTracks().forEach((track) => track.stop())
      }

      const handleFallback = (): void => {
        if (controller.signal.aborted) return
        stop()
        callbacksRef.current.onFallback()
      }

      timeoutId = setTimeout(handleFallback, STREAM_CONNECT_TIMEOUT_MS)

      requestComputerUseStream(sessionId, id, controller.signal)
        .then(async (next) => {
          if (!next) return
          stream = next
          if (controller.signal.aborted) {
            next.getTracks().forEach((track) => track.stop())
            return
          }
          const track = next.getVideoTracks()[0]
          // 授权到手但轨道已经结束（用户点了系统里的"停止共享"）：立刻回退，别让卡片空等。
          if (!track || track.readyState === 'ended') {
            handleFallback()
            return
          }
          track.addEventListener('ended', handleFallback, { once: true })
          video.srcObject = next
          await video.play()
          if (controller.signal.aborted) return
          clearTimeout(timeoutId)
          callbacksRef.current.onAspectRatio(video.videoWidth / video.videoHeight)
          video.hidden = false
          canvas.hidden = true
          setReady(true)
        })
        .catch(handleFallback)

      return stop
    }

    const sync = (): void => {
      teardown()
      // 隐藏或退出中一律不采集：省电，也避免后台无谓占用录屏权限。
      teardown = active && !exiting && !document.hidden ? connect() : () => {}
    }

    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      teardown()
    }
  }, [sessionId, id, active, exiting])

  /** 采集分辨率会随窗口尺寸变化，重新上报宽高比，否则画面会被卡片拉伸变形。 */
  const handleVideoResize = (): void => {
    const video = videoRef.current
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return
    callbacksRef.current.onAspectRatio(video.videoWidth / video.videoHeight)
  }

  return (
    <span className="pointer-events-none block" aria-label={`${label}实时操作预览`}>
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        hidden
        onResize={handleVideoResize}
        className="h-auto w-full rounded-lg"
      />
      <canvas ref={canvasRef} hidden className="h-auto w-full rounded-lg" />
      {!ready && (
        <span className="flex aspect-[5/3] w-full items-center justify-center text-muted-foreground">
          <Loader2 className="size-5 animate-spin" aria-label="正在获取画面" />
        </span>
      )}
    </span>
  )
}

export interface ComputerUsePreviewCardProps {
  sessionId: string
}

export function ComputerUsePreviewCard({ sessionId }: ComputerUsePreviewCardProps): React.ReactElement {
  const [snapshot, setSnapshot] = useAtom(computerUsePreviewFrameAtom)
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [retrying, setRetrying] = React.useState(false)
  const pendingActionRef = React.useRef<PendingAction | null>(null)
  /** 已被关闭的快照 id：轮询若又拿到同一个 id，说明是关闭前的残留响应，直接丢弃。 */
  const dismissedIdRef = React.useRef<string | undefined>(undefined)
  const activatingRef = React.useRef(false)
  const sequenceRef = React.useRef(0)

  const dismiss = React.useCallback(
    async (id: string): Promise<void> => {
      // 关闭是最高优先级的意图：在途的轮询/回退响应都会因为 id 命中而被丢掉。
      if (pendingActionRef.current) pendingActionRef.current.canceled = true
      dismissedIdRef.current = id
      setSnapshot((prev) => (prev?.id === id ? null : prev))
      try {
        await window.electronAPI.computerUse.dismissPreview(sessionId, id)
      } catch {
        // 主进程可能已经自行清掉这条预览，本地关闭效果不受影响。
      }
    },
    [sessionId, setSnapshot],
  )

  React.useEffect(() => {
    let aborted = false
    let timer: ReturnType<typeof setTimeout> | undefined

    // 切换会话时先清空：旧会话的画面绝不能留在新会话的卡片里。
    setSnapshot(null)
    dismissedIdRef.current = undefined

    const poll = async (): Promise<void> => {
      try {
        // 用户动作在途时不插队：否则刚拿到的回退/重试结果会被旧快照覆盖。
        if (pendingActionRef.current) return
        const sequence = sequenceRef.current
        const raw = await window.electronAPI.computerUse.getPreview(sessionId, !document.hidden)
        if (aborted) return
        const frame = await withImageAspectRatio(raw)
        // 三重校验：组件已卸载 / 期间发起了动作 / 期间又发起了一轮轮询。任一成立就丢弃，
        // 因为这时 setSnapshot 要么会写到已卸载的组件上，要么会用旧响应盖掉新状态。
        if (aborted || pendingActionRef.current || sequence !== sequenceRef.current) return
        setSnapshot((prev) => {
          if (frame && frame.id === dismissedIdRef.current) return null
          if (!frame) {
            // finished 的快照必须留住：清掉的话完成动画和"桌面操作已完成"会瞬间消失。
            return prev?.status === 'finished' ? prev : null
          }
          return {
            ...frame,
            // 图片解码失败或流式传输时保留已知宽高比，避免卡片高度来回跳。
            imageAspectRatio:
              frame.imageAspectRatio ?? (prev?.id === frame.id ? prev.imageAspectRatio : undefined),
          }
        })
      } catch {
        if (!aborted) setError('预览连接已中断')
      } finally {
        if (!aborted) {
          timer = setTimeout(() => {
            void poll()
          }, PREVIEW_POLL_INTERVAL_MS)
        }
      }
    }

    void poll()

    return () => {
      aborted = true
      if (pendingActionRef.current) pendingActionRef.current.canceled = true
      clearTimeout(timer)
      setSnapshot(null)
    }
  }, [sessionId, setSnapshot])

  // 换了快照就清掉错误：旧快照的报错不该挂在新画面上。
  React.useEffect(() => {
    setError(undefined)
  }, [snapshot?.id])

  const finishedId = snapshot?.status === 'finished' ? snapshot.id : undefined
  const finishedError = snapshot?.status === 'finished' ? snapshot.error : undefined

  React.useEffect(() => {
    if (!finishedId) return
    // 出错结束要立刻消失（用户已经看到错误）；正常完成留 900ms 让完成动画播完。
    const delay = finishedError ? 0 : PREVIEW_FINISHED_DISMISS_DELAY_MS
    const timer = setTimeout(() => {
      void dismiss(finishedId)
    }, delay)
    return () => clearTimeout(timer)
  }, [finishedId, finishedError, dismiss])

  const handleStreamFallback = React.useCallback(
    async (id: string): Promise<void> => {
      if (pendingActionRef.current || dismissedIdRef.current === id) return
      const action: PendingAction = { canceled: false }
      pendingActionRef.current = action
      // 递增序号，让在途的轮询响应作废，别拿旧流状态覆盖回退结果。
      sequenceRef.current += 1
      try {
        const raw = await window.electronAPI.computerUse.fallbackStream(sessionId, id)
        const frame = action.canceled ? null : await withImageAspectRatio(raw)
        if (!action.canceled && frame) {
          // 只有这条快照仍是最新时才替换，避免把已切走的旧预览写回来。
          setSnapshot((prev) => (prev?.id === id ? frame : prev))
        }
      } catch {
        if (!action.canceled) setError('实时预览已中断，正在尝试截图预览')
      } finally {
        if (pendingActionRef.current === action) pendingActionRef.current = null
      }
    },
    [sessionId, setSnapshot],
  )

  const handleActivate = async (): Promise<void> => {
    if (activatingRef.current || !snapshot || snapshot.status === 'finished') return
    if (snapshot.target !== 'window') return
    activatingRef.current = true
    try {
      await window.electronAPI.computerUse.activatePreview(sessionId, snapshot.id)
      setError(undefined)
    } catch (err) {
      setError(
        err instanceof Error
          ? stripIpcErrorPrefix(err.message)
          : '无法打开这个窗口，它可能已关闭',
      )
    } finally {
      activatingRef.current = false
    }
  }

  const handleRetry = async (): Promise<void> => {
    if (pendingActionRef.current || !snapshot) return
    const action: PendingAction = { canceled: false }
    pendingActionRef.current = action
    sequenceRef.current += 1
    setRetrying(true)
    let retried: ComputerUsePreviewSnapshot | null = null
    try {
      retried = await window.electronAPI.computerUse.retryPreview(sessionId, snapshot.id)
      const frame = action.canceled ? null : await withImageAspectRatio(retried)
      if (!action.canceled && frame) {
        setSnapshot(frame)
        setError(undefined)
      }
    } catch {
      if (!action.canceled) setError('重试失败，请稍后再试')
    } finally {
      // 重试期间用户关掉了卡片：主进程那边已经生成的新快照没人接收，补一次关闭，
      // 否则它会一直占着这个会话的预览位。
      if (action.canceled && retried) {
        await window.electronAPI.computerUse.dismissPreview(sessionId, retried.id).catch(() => undefined)
      }
      pendingActionRef.current = null
      setRetrying(false)
    }
  }

  // 快照归属别的会话时同样视为空：这通常发生在切换会话后主进程还没清理旧预览的瞬间。
  if (!snapshot || snapshot.sessionId !== sessionId) {
    // 仍然渲染 boundary 而不是裸 null，才能让上一次内容的退出动画播完。
    return <FloatingPreviewExitBoundary />
  }

  const current = snapshot
  const isFinished = current.status === 'finished'
  const label = current.label
  const isWindow = current.target === 'window'
  const overlayMessage = error || current.error

  const caption: { text: string; tone: 'active' | 'done' | 'idle' } = isFinished
    ? {
        text: current.error ? '桌面操作已结束' : '桌面操作已完成',
        tone: current.error ? 'idle' : 'done',
      }
    : {
        text: `Proma 正在安静地操作${isWindow ? ` ${label}` : '桌面'}`,
        tone: 'active',
      }

  const overlay = overlayMessage ? (
    <div
      role="status"
      className="absolute bottom-0 left-0 right-0 bg-black/70 px-2 py-1 text-[11px] text-white"
    >
      {overlayMessage}
      {current.status === 'error' && current.errorCode !== 'window_unavailable' && (
        <button
          type="button"
          disabled={retrying}
          onClick={() => {
            void handleRetry()
          }}
          className="ml-2 underline underline-offset-2 disabled:opacity-50"
        >
          {retrying ? '正在重试…' : '重试预览'}
        </button>
      )}
    </div>
  ) : undefined

  let content: React.ReactNode
  if (current.transport === 'native-stream') {
    content = (
      <ComputerUseStreamView
        sessionId={sessionId}
        id={current.id}
        label={label}
        active={current.status === 'running'}
        onAspectRatio={(ratio) =>
          setSnapshot((prev) =>
            prev?.id === current.id && prev.imageAspectRatio !== ratio
              ? { ...prev, imageAspectRatio: ratio }
              : prev,
          )
        }
        onFallback={() => {
          void handleStreamFallback(current.id)
        }}
      />
    )
  } else if (current.image) {
    content = (
      <img
        src={current.image}
        alt={`${label}操作预览`}
        draggable={false}
        className="pointer-events-none block h-auto w-full"
      />
    )
  } else {
    content = (
      <span className="flex aspect-[5/3] w-full items-center justify-center text-muted-foreground">
        {current.status === 'error' && !retrying ? (
          <VideoOff className="size-5" aria-label="预览暂不可用" />
        ) : (
          <Loader2 className="size-5 animate-spin" aria-label="正在获取画面" />
        )}
      </span>
    )
  }

  return (
    <FloatingPreviewExitBoundary>
      <FloatingPreviewCard
        // 快照换了就整卡重建：拖拽/缩放中的临时状态不该跨快照残留。
        key={current.id}
        kind="computer-use"
        label="Computer Use 操作预览"
        contentAspectRatio={current.imageAspectRatio}
        actionLabel={isWindow ? `打开${label}` : '拖动桌面预览'}
        title={isWindow ? '点击打开 App，拖动调整位置' : '拖动调整位置'}
        onActivate={() => {
          void handleActivate()
        }}
        onDismiss={() => {
          void dismiss(current.id)
        }}
        completed={isFinished && !current.error}
        caption={caption}
        overlay={overlay}
      >
        {content}
      </FloatingPreviewCard>
    </FloatingPreviewExitBoundary>
  )
}
