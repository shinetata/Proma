/**
 * Computer Use 预览生命周期
 *
 * 右侧预览面板的目标窗口画面由主进程持有，渲染层只能按 session 读取状态，不能
 * 自己指定窗口：这样窗口 ID 与 pid 始终来自 Agent 调过的 `list_windows`，避免
 * 渲染层越权采集任意窗口。
 *
 * 关键取舍：
 * - 每个 session 至多一条预览记录，用 `Symbol(sessionId)` 做 owner 隔离。同一
 *   session 的另一个调用方（例如新的一轮工具调用）在旧预览仍 running 时不能抢占，
 *   否则用户看到的画面会在两轮任务之间来回跳。
 * - macOS 上的窗口预览默认走原生采集流（`native-stream`），没有静态帧；但原生流
 *   无法感知窗口被关闭，因此每个 3 秒时间窗用一次 `validateStreamTarget` 校验目标
 *   仍在，失败即转 `error` 状态交给渲染层重试或回退截图。
 * - 桌面预览与其它平台只能截图（`snapshot`），同一时刻只允许一次抓帧，避免用户
 *   连续刷新时把驱动调用排成队列。
 * - `finish` 不立刻删除记录：渲染层还要把"已结束"这一帧动画放完，因此保留 2 秒再
 *   dismiss；该定时器 `unref()`，不阻止进程退出。
 */

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Type } from 'typebox'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type {
  ComputerUsePreviewSnapshot,
  ComputerUsePreviewTarget,
  ComputerUsePreviewTransport,
} from '@proma/shared'
import { ComputerUseDriverError, callComputerUseDriver } from './computer-use-driver'
import { hasComputerUseWindowSource } from './computer-use-window-source'

/** `finish` 后保留记录的时间，留给渲染层播放结束动画。 */
const FINISHED_PREVIEW_LINGER_MS = 2_000

/** 原生流的窗口存活校验间隔；过密会频繁调用 desktopCapturer。 */
const STREAM_VALIDATION_INTERVAL_MS = 3_000

/** 预览截图的最长边像素；预览面板尺寸有限，再大只是浪费内存与传输。 */
const PREVIEW_MAX_IMAGE_DIMENSION = 960

/** 预览截图体积上限，超过说明驱动返回的不是一张正常窗口画面。 */
const PREVIEW_MAX_IMAGE_BYTES = 8 * 1024 * 1024

/** PNG 文件头；驱动只应输出 PNG，其它格式无法直接喂给 `<img>`。 */
const PNG_MAGIC_HEX = '89504e470d0a1a0a'

/** 标签最长字符数，避免超长窗口标题撑破 UI。 */
const LABEL_MAX_LENGTH = 100

/** 预览抓帧的临时目录前缀，与其它临时文件区分，便于排查残留。 */
const PREVIEW_TEMP_DIR_PREFIX = 'proma-preview-'

/** 预览抓帧的临时文件名。 */
const PREVIEW_FRAME_FILE_NAME = 'frame.png'

/** 驱动会话名前缀：同一次预览的抓帧与释放共用同一会话，便于驱动侧复用连接。 */
const PREVIEW_SESSION_PREFIX = 'proma-preview-'

/** `activate` 的一次性会话前缀：激活是独立动作，不与抓帧会话共享。 */
const ACTIVATE_SESSION_PREFIX = 'proma-preview-open-'

export interface ComputerUsePreviewInput {
  action: 'show' | 'finish'
  target?: ComputerUsePreviewTarget
  label?: string
  pid?: number
  windowId?: number
}

export interface ComputerUsePreviewDependencies {
  platform: NodeJS.Platform
  /** 原生流下校验目标窗口仍可捕获；未提供时不做校验（只用于测试替身）。 */
  validateStreamTarget?: (input: ComputerUsePreviewInput) => Promise<boolean>
  /** 抓一帧并返回 `data:image/png;base64,…`；需要自行处理临时文件。 */
  capture: (args: { id: string; input: ComputerUsePreviewInput; signal: AbortSignal }) => Promise<string>
  /** 通知驱动结束该预览的采集会话；幂等由本服务保证。 */
  release: (id: string) => Promise<void>
  /** 把目标窗口切到前台。 */
  activate: (input: ComputerUsePreviewInput) => Promise<void>
}

/** 单个 session 的预览记录；渲染层只看到其中的 `state`。 */
interface ComputerUsePreviewEntry {
  owner: symbol
  input: ComputerUsePreviewInput
  controller: AbortController
  state: ComputerUsePreviewSnapshot
  /** `finish` 后延迟 dismiss 的定时器。 */
  cleanupTimer?: ReturnType<typeof setTimeout>
  /** 进行中的抓帧；同一时刻只允许一次。 */
  pending?: Promise<void>
  /** 是否真正发起过抓帧——没有则无需通知驱动释放会话。 */
  captureStarted?: boolean
  /** 释放只执行一次，abort 也只针对本条记录自己的 controller。 */
  released?: boolean
  /** 最近一次原生流目标校验成功的时间。 */
  streamValidatedAt?: number
  /** 进行中的目标校验，用于合并并发读取。 */
  streamValidation?: Promise<void>
}

export class ComputerUsePreviewService {
  private readonly entries = new Map<string, ComputerUsePreviewEntry>()

  constructor(private readonly dependencies: ComputerUsePreviewDependencies) {}

  /** 展示或结束预览；同一 session 由 owner 判定调用方是否仍是当前任务。 */
  show(owner: symbol, sessionId: string, input: ComputerUsePreviewInput): void {
    if (input.action === 'finish') {
      this.finish(owner)
      return
    }
    const target = input.target
    if (target !== 'window' && target !== 'desktop') {
      throw new Error('请选择窗口或桌面作为预览目标，然后重新调用。')
    }
    if (target === 'window' && (!isPositiveSafeInteger(input.pid) || !isPositiveSafeInteger(input.windowId))) {
      throw new Error('窗口预览需要有效的 pid 和 windowId，请先用 list_windows 查到目标窗口后再调用。')
    }

    const current = this.entries.get(sessionId)
    if (current?.state.status === 'running' && current.owner !== owner) {
      throw new Error('当前会话的上一次预览尚未结束，请先结束它再展示新的预览。')
    }

    const label = input.label?.trim().slice(0, LABEL_MAX_LENGTH) || (target === 'desktop' ? '桌面' : '应用窗口')

    // 同一调用方、同一目标：只更新标签，保留既有画面与采集会话，避免闪烁重抓。
    if (
      current?.state.status === 'running'
      && current.owner === owner
      && current.input.target === target
      && (target === 'desktop' || (current.input.pid === input.pid && current.input.windowId === input.windowId))
    ) {
      current.input = { ...input }
      current.state.label = label
      return
    }

    if (current) this.release(current)
    this.entries.set(sessionId, {
      owner,
      input: { ...input },
      controller: new AbortController(),
      state: {
        id: randomUUID(),
        sessionId,
        target,
        label,
        transport: resolveInitialTransport(this.dependencies.platform, target),
        status: 'running',
      },
    })
  }

  /** 结束 owner 对应记录；保留 2 秒后自动 dismiss。 */
  finish(owner: symbol): void {
    const entry = [...this.entries.values()].find((candidate) => candidate.owner === owner)
    if (!entry || entry.state.status === 'finished') return
    entry.state.finishedAt = Date.now()
    entry.state.status = 'finished'
    this.release(entry)
    entry.cleanupTimer = setTimeout(() => this.dismiss(entry.state.sessionId, entry.state.id), FINISHED_PREVIEW_LINGER_MS)
    // 定时器不应让主进程为了清理一条预览记录而无法退出。
    entry.cleanupTimer.unref()
  }

  /** 会话被彻底关闭时兜底清理，不依赖调用方记得 finish。 */
  finishSession(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (entry) this.finish(entry.owner)
  }

  /** 按 id 关闭预览；id 不匹配说明记录已被替换，忽略即可。 */
  dismiss(sessionId: string, id: string): void {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state.id !== id) return
    this.release(entry)
    this.entries.delete(sessionId)
  }

  /** 把预览目标切到前台；窗口预览之外的目标没有可激活对象。 */
  async activate(sessionId: string, id: string): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (
      !entry
      || entry.state.sessionId !== sessionId
      || entry.state.id !== id
      || entry.state.status === 'finished'
      || entry.input.target !== 'window'
    ) {
      throw new Error('预览窗口已失效，请重新展示预览后再切换前台。')
    }
    await this.dependencies.activate(entry.input)
  }

  /** 错误态下重新展示并抓帧；其它状态没有可重试的内容。 */
  async retry(sessionId: string, id: string): Promise<ComputerUsePreviewSnapshot | null> {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state.id !== id || entry.state.status !== 'error') return null
    this.show(entry.owner, sessionId, entry.input)
    return this.get(sessionId, true)
  }

  /** 原生采集只能使用主进程保存的当前目标，不能由 renderer 传入窗口 ID。 */
  getStreamTarget(sessionId: string, id: string): ComputerUsePreviewInput | null {
    const entry = this.entries.get(sessionId)
    return entry?.state.id === id
      && entry.state.status === 'running'
      && entry.state.transport === 'native-stream'
      && entry.input.target === 'window'
      ? { ...entry.input }
      : null
  }

  /** 渲染层已真正开始消费原生流，从此刻起按 3 秒窗口校验窗口存活。 */
  watchStreamTarget(sessionId: string, id: string): void {
    const entry = this.entries.get(sessionId)
    if (entry && this.getStreamTarget(sessionId, id)) entry.streamValidatedAt = Date.now()
  }

  /** 原生流不可用时退回截图抓帧，并立即取一帧避免面板空白。 */
  async fallbackStream(sessionId: string, id: string): Promise<ComputerUsePreviewSnapshot | null> {
    const entry = this.entries.get(sessionId)
    if (!entry || !this.getStreamTarget(sessionId, id)) return null
    entry.state.transport = 'snapshot'
    return this.get(sessionId, true)
  }

  /**
   * 读取预览快照。
   *
   * `capture` 为 true 时才可能产生副作用（校验窗口或抓帧）：轮询读取状态不应
   * 触发驱动调用。过期但未被定时器清理的记录在这里顺带回收。
   */
  async get(sessionId: string, capture: boolean): Promise<ComputerUsePreviewSnapshot | null> {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.state.sessionId !== sessionId) return null

    if (entry.state.finishedAt !== undefined && Date.now() - entry.state.finishedAt > FINISHED_PREVIEW_LINGER_MS) {
      this.dismiss(sessionId, entry.state.id)
      return null
    }

    const validateStreamTarget = this.dependencies.validateStreamTarget
    if (
      capture
      && entry.state.status === 'running'
      && entry.state.transport === 'native-stream'
      && entry.streamValidatedAt !== undefined
      && validateStreamTarget
    ) {
      if (Date.now() - entry.streamValidatedAt >= STREAM_VALIDATION_INTERVAL_MS) {
        // 先占住时间窗再校验：同一窗口内的并发读取共享同一次校验，不会叠加调用。
        entry.streamValidatedAt = Date.now()
        entry.streamValidation ??= this.validateStream(entry, validateStreamTarget)
      }
      await entry.streamValidation
    }

    if (capture && entry.state.status === 'running' && entry.state.transport !== 'native-stream') {
      entry.captureStarted = true
      entry.pending ??= this.captureFrame(entry)
      await entry.pending
    }

    return this.entries.get(sessionId) === entry ? { ...entry.state } : null
  }

  /** 校验原生流目标仍在；失败把预览切到错误态并释放采集会话。 */
  private validateStream(
    entry: ComputerUsePreviewEntry,
    validateStreamTarget: (input: ComputerUsePreviewInput) => Promise<boolean>,
  ): Promise<void> {
    return validateStreamTarget(entry.input)
      .then((available) => {
        if (!available) throw new ComputerUseDriverError('window_unavailable')
      })
      .catch((error: unknown) => {
        // abort 或已回退截图时，这次校验结果已经没有意义。
        if (entry.controller.signal.aborted || entry.state.transport !== 'native-stream') return
        const failure = error instanceof ComputerUseDriverError ? error : new ComputerUseDriverError('capture_failed')
        entry.state.status = 'error'
        entry.state.error = failure.message
        entry.state.errorCode = failure.code
        this.release(entry)
      })
      .finally(() => {
        entry.streamValidation = undefined
      })
  }

  /** 抓一帧写入状态；abort 之后不再写，避免把已释放的会话画面留下来。 */
  private captureFrame(entry: ComputerUsePreviewEntry): Promise<void> {
    return this.dependencies
      .capture({ id: entry.state.id, input: entry.input, signal: entry.controller.signal })
      .then((image) => {
        if (entry.controller.signal.aborted) return
        entry.state.image = image
        entry.state.capturedAt = Date.now()
      })
      .catch((error: unknown) => {
        if (entry.controller.signal.aborted) return
        const failure = error instanceof ComputerUseDriverError ? error : new ComputerUseDriverError('capture_failed')
        entry.state.status = 'error'
        entry.state.error = failure.message
        entry.state.errorCode = failure.code
        this.release(entry)
      })
      .finally(() => {
        entry.pending = undefined
      })
  }

  /**
   * 释放一条记录：abort 自己那次抓帧，并在抓帧真正结束后通知驱动结束会话。
   * 已经发起过抓帧才需要通知——没有抓帧就没有需要在驱动侧清理的会话。
   */
  private release(entry: ComputerUsePreviewEntry): void {
    if (entry.cleanupTimer) {
      clearTimeout(entry.cleanupTimer)
      entry.cleanupTimer = undefined
    }
    if (entry.released) return
    entry.released = true
    entry.controller.abort()
    if (!entry.captureStarted) return
    void Promise.resolve(entry.pending)
      .finally(() => this.dependencies.release(entry.state.id))
      .catch(() => undefined)
  }
}

function isPositiveSafeInteger(value: number | undefined): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** macOS 的窗口可以直接走原生采集流；桌面与其它平台只能靠截图。 */
function resolveInitialTransport(platform: NodeJS.Platform, target: ComputerUsePreviewTarget): ComputerUsePreviewTransport {
  return platform === 'darwin' && target === 'window' ? 'native-stream' : 'snapshot'
}

/** 生产实例：IPC 与工具编排直接复用，保证同一 session 只有一处预览状态。 */
export const computerUsePreview = new ComputerUsePreviewService({
  platform: process.platform,
  validateStreamTarget: async (input) => {
    if (input.windowId === undefined) return false
    return hasComputerUseWindowSource(input.windowId)
  },
  async capture({ id, input, signal }) {
    const directory = await mkdtemp(join(tmpdir(), PREVIEW_TEMP_DIR_PREFIX))
    try {
      const file = join(directory, PREVIEW_FRAME_FILE_NAME)
      const common = {
        session: `${PREVIEW_SESSION_PREFIX}${id}`,
        screenshot_out_file: file,
        max_image_dimension: PREVIEW_MAX_IMAGE_DIMENSION,
      }
      // 桌面目标不需要窗口标识；窗口目标显式关掉无障碍树与"只看显示内容"以外的内容，
      // 预览只要画面，多取无障碍树只会拖慢每次抓帧。
      await callComputerUseDriver(
        input.target === 'desktop' ? 'get_desktop_state' : 'get_window_state',
        input.target === 'desktop'
          ? common
          : {
              ...common,
              pid: input.pid,
              window_id: input.windowId,
              include_accessibility_tree: false,
              display_only: true,
            },
        signal,
      )
      const image = await readFile(file)
      if (image.length > PREVIEW_MAX_IMAGE_BYTES || image.subarray(0, 8).toString('hex') !== PNG_MAGIC_HEX) {
        throw new Error('取得的画面不是有效的 PNG 图片，请确认目标窗口仍在前台可见后重试。')
      }
      return `data:image/png;base64,${image.toString('base64')}`
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  release: async (id) => {
    await callComputerUseDriver('end_session', { session: `${PREVIEW_SESSION_PREFIX}${id}` })
  },
  async activate(input) {
    const session = `${ACTIVATE_SESSION_PREFIX}${randomUUID()}`
    try {
      await callComputerUseDriver('bring_to_front', { pid: input.pid, window_id: input.windowId, session })
    } finally {
      // 激活是一次性动作：无论成功与否都结束会话，失败也不该影响调用方的判断。
      await callComputerUseDriver('end_session', { session }).catch(() => undefined)
    }
  },
})

/** 预览工具的参数 schema；与 `ComputerUsePreviewInput` 对应。 */
const previewParameters = Type.Object({
  action: Type.Union([Type.Literal('show'), Type.Literal('finish')]),
  target: Type.Optional(Type.Union([Type.Literal('window'), Type.Literal('desktop')])),
  label: Type.Optional(Type.String({ description: '展示给用户的应用或窗口名称。' })),
  pid: Type.Optional(Type.Integer({ minimum: 1 })),
  windowId: Type.Optional(Type.Integer({ minimum: 1, description: 'list_windows 返回的 window_id。' })),
})

const PREVIEW_DESCRIPTION =
  '在 Proma 右侧展示当前 Computer Use 目标的窗口镜像。使用 Cua 或 AppleScript 操作、截图本机 App 窗口前，在 Cua list_windows 确认窗口后调用 show；切换目标时再次 show；结束时调用 finish。纯浏览器 DOM/API 读取不需要窗口预览。预览不可用时继续原有任务。只显示画面，不执行点击，不返回截图给模型。桌面预览仅用于用户任务确实需要操作整个桌面的场景。'

const PREVIEW_PROMPT_SNIPPET =
  '操作或截图本机 App 窗口（包括 Cua、AppleScript）时用 ComputerUsePreview 展示目标，切换窗口时更新，完成后 finish。'

/**
 * 构造 `ComputerUsePreview` 工具。
 *
 * `owner` 由编排层为每次 run 生成，与服务内部的 session 级记录一起决定谁能接管预览：
 * 同一 session 的并行 run 不会互相顶掉对方的画面。
 */
export function buildComputerUsePreviewTool(
  sessionId: string,
  owner: symbol,
): ToolDefinition<typeof previewParameters> {
  return {
    name: 'ComputerUsePreview',
    label: '显示桌面操作预览',
    description: PREVIEW_DESCRIPTION,
    promptSnippet: PREVIEW_PROMPT_SNIPPET,
    parameters: previewParameters,
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) throw new Error('操作已取消')

      const input: ComputerUsePreviewInput = params
      computerUsePreview.show(owner, sessionId, input)

      if (input.action === 'finish') {
        return { content: [{ type: 'text', text: '预览已结束。' }], details: {} }
      }

      // show 之后立刻读一次快照，把「预览不可用」的真实原因直接告诉模型，
      // 否则它会以为是自己的参数写错了而反复重试。
      const snapshot = await computerUsePreview.get(sessionId, true)
      const text = snapshot?.error
        ? `${snapshot.error} 可继续原有桌面操作链路，不要为预览重复安装。`
        : !snapshot
          ? '预览已关闭。'
          // 主进程只能确认预览已登记，看不到渲染层是否真的画出画面。
          // 因此不能说「已显示」——否则 Agent 会以为用户正在看而无谓等待。
          : snapshot.transport === 'native-stream'
            ? '已登记窗口预览，等待界面接入实时画面。预览不代替 Agent 的截图观察；未看到画面时继续原有操作链路。'
            : '已登记窗口预览并取得一帧画面。预览不代替 Agent 的截图观察；未看到画面时继续原有操作链路。'
      return { content: [{ type: 'text', text }], details: {} }
    },
  }
}
