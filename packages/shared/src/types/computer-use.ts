// Computer Use（CUA）桌面操作能力：驱动检测、窗口预览与文字识别。

/** 主进程与渲染层之间的 Computer Use IPC 通道。 */
export const COMPUTER_USE_IPC_CHANNELS = {
  GET_INSTALLATION_STATUS: 'computer-use:get-installation-status',
  GET_PREVIEW: 'computer-use:get-preview',
  DISMISS_PREVIEW: 'computer-use:dismiss-preview',
  ACTIVATE_PREVIEW: 'computer-use:activate-preview',
  RETRY_PREVIEW: 'computer-use:retry-preview',
  PREPARE_STREAM: 'computer-use:prepare-stream',
  FALLBACK_STREAM: 'computer-use:fallback-stream',
} as const

export type ComputerUsePlatform = 'macos' | 'windows' | 'linux' | 'unsupported'

export type ComputerUseInstallationStatus = 'installed' | 'not_installed' | 'needs_attention' | 'unsupported'

export interface ComputerUseInstallationState {
  platform: ComputerUsePlatform
  status: ComputerUseInstallationStatus
  /** 已确认可执行时返回绝对路径；未找到时为 undefined。 */
  driverPath?: string
  /** `cua-driver <semver> …` 原始版本行；仅 installed 时存在。 */
  version?: string
}

/** 驱动调用失败的原因分类；与 `cua-driver` stderr 文本映射。 */
export type ComputerUseDriverErrorCode =
  | 'driver_not_found'
  | 'window_unavailable'
  | 'desktop_unavailable'
  | 'permission_denied'
  | 'timeout'
  | 'activation_blocked'
  | 'capture_failed'
  /** 驱动会话已结束，同名 session 不能再复用；换新 session 标签即可。 */
  | 'session_ended'
  | 'driver_error'

/** 预览目标：单个窗口或整个桌面（主显示器）。 */
export type ComputerUsePreviewTarget = 'window' | 'desktop'

export type ComputerUsePreviewTransport = 'native-stream' | 'snapshot'

export type ComputerUsePreviewStatus = 'running' | 'error' | 'finished'

/** 渲染层可见的预览状态快照。 */
export interface ComputerUsePreviewSnapshot {
  id: string
  sessionId: string
  target: ComputerUsePreviewTarget
  /** 展示给用户的应用或窗口名称。 */
  label: string
  transport: ComputerUsePreviewTransport
  status: ComputerUsePreviewStatus
  /** snapshot 传输下最近一帧 `data:image/png;base64,…`；native-stream 下没有。 */
  image?: string
  capturedAt?: number
  finishedAt?: number
  error?: string
  errorCode?: ComputerUseDriverErrorCode
}

/** OCR 识别出的一行文字；bounds 为截图像素坐标（左上原点）。 */
export interface ComputerUseTextRegion {
  text: string
  bounds: { x: number; y: number; width: number; height: number }
  confidence: number
}

/** `ComputerUseReadText` 的返回结构。 */
export interface ComputerUseTextFrame {
  status: 'ok' | 'matched' | 'not_found'
  captureId: string
  capturedAt: number
  pid: number
  windowId: number
  session: string
  width: number
  height: number
  coordinateSpace: 'screenshot_pixels_top_left'
  regions: ComputerUseTextRegion[]
  truncated: boolean
  matches: ComputerUseTextRegion[]
  attempts: number
  elapsedMs: number
  note: string
}
