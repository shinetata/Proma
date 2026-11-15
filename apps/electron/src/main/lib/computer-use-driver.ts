/**
 * Computer Use 驱动（`cua-driver`）的定位、调用与错误归类
 *
 * 桌面操作能力全部依赖外部 CLI `cua-driver`。本模块是这层能力的唯一地基：
 *
 * - 路径解析：优先读安装指引 `~/.proma/computer-use.md` 中记录的用户自定义路径，
 *   其次按平台默认安装目录与 `PATH` 顺序探测。记录文件里同一份路径可能被写成
 *   多行或多处，任何"多个不同值"的情况都返回 undefined 交给上层提示用户澄清，
 *   不做优先级猜测——猜错就会去执行用户没打算用的二进制。
 * - 调用封装：统一超时、输出上限与隐藏窗口，失败时把 stdout/stderr 拼到错误对象上，
 *   否则分类器只能看到 "Command failed" 这类无用信息。
 * - 失败分类：把驱动文本映射成稳定的错误码，供渲染层决定提示文案与恢复动作。
 *
 * 分类器的匹配顺序是刻意设计的，不能随意调整：驱动在报错时往往同时输出多个关键词
 * （例如窗口已关闭的对象上还会带一条 access denied），必须让"目标窗口不可用"
 * 先于"权限拒绝"命中，否则用户会被引导去改系统权限，而真正的修复动作是重新查找窗口。
 */

import { execFile } from 'node:child_process'
import type { ExecFileException } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, posix, win32 } from 'node:path'
import type { ComputerUseDriverErrorCode } from '@proma/shared'

/** 驱动可执行文件名；Windows 必须带 `.exe`，其余平台不带扩展名。 */
const DRIVER_EXECUTABLE = 'cua-driver'
const DRIVER_EXECUTABLE_WIN32 = 'cua-driver.exe'

/** 安装指引文件相对用户主目录的位置。 */
const DRIVER_RECORD_SEGMENTS = ['.proma', 'computer-use.md'] as const

/** 记录文件超过该字节数视为被写坏（例如误写成日志），直接不解析。 */
const DRIVER_RECORD_MAX_BYTES = 64 * 1024

/** 单次驱动调用的硬超时。桌面动作本身很快，超过 8 秒基本是驱动卡住或窗口无响应。 */
const DRIVER_CALL_TIMEOUT_MS = 8_000

/** 驱动可能返回大段窗口列表或 OCR 结果，给 2 MB 上限避免撑爆内存。 */
const DRIVER_CALL_MAX_BUFFER = 2 * 1024 * 1024

/** 最多尝试次数：首次失败后允许在 `ENOENT` 情形下重解析路径再试一次。 */
const DRIVER_CALL_MAX_ATTEMPTS = 2

/** macOS 应用包内的驱动路径，用户用 DMG 安装时不会进 `PATH`。 */
const DRIVER_MACOS_APP_PATH = '/Applications/CuaDriver.app/Contents/MacOS/cua-driver'

/**
 * 记录文件里识别驱动路径的行匹配。
 *
 * 字段名有三种写法：显式 `driver_path`（写入方据此表达"这是我指定的"），
 * 以及中文文档里出现的 `Driver 绝对路径` / `绝对路径` / `Driver 路径`。
 * 允许前置 Markdown 列表符号，冒号中英文皆可，值允许被引号包裹。
 */
const DRIVER_RECORD_LINE_PATTERN =
  /^\s*(?:[-*]\s*)?(driver_path|(?:Driver\s*)?绝对路径|Driver\s*路径)\s*[:：]\s*(.+?)\s*$/gim

/** 包裹值的引号：单引号、双引号、反引号（Markdown 代码包裹很常见）。 */
const WRAPPING_QUOTE_PATTERN = /^([`'"]).*\1$/

/** 值中不允许出现的字符：换行会破坏单行语义，NUL 无法出现在路径里。 */
const ILLEGAL_PATH_CHARACTER_PATTERN = /[\r\n\0]/

/** Windows 绝对路径判定；`posix.isAbsolute` 不认盘符，需要单独处理。 */
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[a-z]:[\\/]/i

/** 目标窗口已关闭、被重建或不再属于原进程。 */
const WINDOW_UNAVAILABLE_PATTERN =
  /window_id_not_found|window_owner_pid_mismatch|invalid window|stale.*hwnd|0x80070578/

/** 当前桌面会话不可交互：锁屏、会话 0、无交互 session、远程会话断开。 */
const DESKTOP_UNAVAILABLE_PATTERN =
  /screen_locked|session.?0|interactive.*(?:session|desktop)|desktop.*unavailable|disconnected.*session/

/** 动作没能落到目标窗口上：系统拒绝切前台，或驱动自报 landed_on_target 为 false。 */
const ACTIVATION_BLOCKED_PATTERN = /landed_on_target.*false|foreground.*(?:reject|denied)|activation.*blocked/

/** 系统层面的权限拒绝（辅助功能、屏幕录制、UIPI 提权隔离等）。 */
const PERMISSION_DENIED_PATTERN = /access.denied|permission.denied|eacces|eperm|uipi|0x80070005/

/** 超时。放在权限之后，因为超时信息里常常同时夹带一次被拒绝的尝试。 */
const TIMEOUT_PATTERN = /timed?.?out|timeout/

/** 截图链路失败：帧尺寸不匹配、截图能力不可用、截图为空。 */
const CAPTURE_FAILED_PATTERN = /px_frame_mismatch|px_capture_unavailable|capture.failed|screenshot.*(?:fail|unavailable)/

/**
 * 驱动会话已结束。
 *
 * 驱动把同名 session 视为一次性标签，`end_session` 后不得复用。这既可能是本次
 * 任务确实结束了会话，也可能是与其它调用方共用了一个标签。它不是连接故障，
 * 换一个 session 标签就能继续；因此不能落到 `driver_error` 的「检查连接」文案上，
 * 否则会引导 Agent 去做无效的连接排查。
 */
const SESSION_ENDED_PATTERN = /session has ended|start_session with session|use a new session label/

/** 每种错误码对应的用户可见文案：说清发生了什么，以及下一步该做什么。 */
const DRIVER_ERROR_MESSAGES: Record<ComputerUseDriverErrorCode, string> = {
  driver_not_found: '找不到 Cua Driver，请在 Computer Use 设置中确认已安装路径。',
  window_unavailable: '目标窗口已关闭、重建或不再属于原应用，请让 Agent 重新查找窗口。',
  desktop_unavailable: '桌面当前不可用，请解锁电脑并确认 Driver 运行在当前登录的桌面会话中。',
  permission_denied: '系统拒绝访问目标应用，请检查系统授权以及 Driver 与目标应用的权限级别。',
  timeout: '获取窗口响应超时，请稍后重试。',
  activation_blocked: '系统未允许切换到目标窗口，请手动打开该 App 后再试。',
  capture_failed: '未能取得有效窗口画面，请恢复目标窗口后重试。',
  session_ended: '当前 Cua 操作会话已结束，请换一个新的 session 重新开始（已结束的 session 名不能复用）。',
  driver_error: 'Cua Driver 调用失败，请检查当前连接或工具版本后重试。',
}

/** 驱动调用失败，携带可判定的错误码而不是只给一段英文 stderr。 */
export class ComputerUseDriverError extends Error {
  readonly code: ComputerUseDriverErrorCode

  constructor(code: ComputerUseDriverErrorCode) {
    super(DRIVER_ERROR_MESSAGES[code])
    this.code = code
  }
}

/** `execFile` 的失败对象上我们额外关心的字段。 */
interface DriverExecFailure extends Error {
  code?: string
  killed?: boolean
  /** 失败时驱动的 stdout + stderr，分类器的主要输入。 */
  driverDetail?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 去掉包裹整个值的一对引号；只去一层，避免把路径内部合法的引号删掉。 */
function stripWrappingQuotes(value: string): string {
  return WRAPPING_QUOTE_PATTERN.test(value) ? value.slice(1, -1) : value
}

function pathToolsFor(platform: NodeJS.Platform): typeof posix | typeof win32 {
  return platform === 'win32' ? win32 : posix
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? WINDOWS_ABSOLUTE_PATH_PATTERN.test(value) : posix.isAbsolute(value)
}

/** 驱动文件名按平台固定，不接受 `cua-driver-helper` 之类的近似名。 */
function driverExecutableFor(platform: NodeJS.Platform): string {
  return platform === 'win32' ? DRIVER_EXECUTABLE_WIN32 : DRIVER_EXECUTABLE
}

/**
 * 解析安装指引里登记的驱动绝对路径。
 *
 * 显式 `driver_path` 一旦解析出合法值，就完全忽略中文变体字段；两者都拿不到或拿到的
 * 值互相冲突时返回 undefined，由上层提示用户去设置里确认，而不是替用户选一个。
 */
export function parseComputerUseDriverPath(record: string, platform: NodeJS.Platform): string | undefined {
  const paths = pathToolsFor(platform)
  const executable = driverExecutableFor(platform)
  const explicitValues: string[] = []
  const localizedValues: string[] = []

  for (const match of record.matchAll(DRIVER_RECORD_LINE_PATTERN)) {
    const field = match[1]
    const rawValue = match[2]
    if (!field || !rawValue) continue

    const value = stripWrappingQuotes(rawValue.trim())
    if (!isAbsoluteForPlatform(value, platform)) continue
    if (ILLEGAL_PATH_CHARACTER_PATTERN.test(value)) continue
    if (paths.basename(value).toLowerCase() !== executable) continue

    const bucket = field.toLowerCase() === 'driver_path' ? explicitValues : localizedValues
    bucket.push(paths.normalize(value))
  }

  const candidates = explicitValues.length > 0 ? explicitValues : localizedValues
  const unique = [...new Set(candidates)]
  return unique.length === 1 ? unique[0] : undefined
}

/**
 * 把驱动输出文本归类成错误码。
 *
 * 判定顺序即优先级，从"最具体、最可行动"到"最泛化"排列；调整顺序会改变结论，
 * 例如把权限判定提前会让已关闭窗口被报成权限问题。
 */
export function classifyComputerUseDriverError(detail: string): ComputerUseDriverError {
  const text = detail.toLowerCase()

  if (WINDOW_UNAVAILABLE_PATTERN.test(text)) return new ComputerUseDriverError('window_unavailable')
  if (DESKTOP_UNAVAILABLE_PATTERN.test(text)) return new ComputerUseDriverError('desktop_unavailable')
  if (ACTIVATION_BLOCKED_PATTERN.test(text)) return new ComputerUseDriverError('activation_blocked')
  if (PERMISSION_DENIED_PATTERN.test(text)) return new ComputerUseDriverError('permission_denied')
  if (TIMEOUT_PATTERN.test(text)) return new ComputerUseDriverError('timeout')
  if (CAPTURE_FAILED_PATTERN.test(text)) return new ComputerUseDriverError('capture_failed')
  // 会话已结束放在最后：它常与一次被拒绝的动作同时出现，
  // 只有当没有任何更具体的失败原因时才归为「换个 session」。
  if (SESSION_ENDED_PATTERN.test(text)) return new ComputerUseDriverError('session_ended')
  return new ComputerUseDriverError('driver_error')
}

/**
 * 校验驱动 stdout 是否为成功响应。
 *
 * 驱动在工具层成功时仍可能通过结果字段表达业务失败，`landed_on_target === false`
 * 尤其容易被漏掉——它表示动作没有真正落到目标窗口（例如焦点被别的窗口抢走），
 * 若不判失败，上层会把操作当成完成而继续执行后续步骤。
 * 非 JSON 输出不做判定，交给调用方按原样使用。
 */
export function checkComputerUseDriverResponse(stdout: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return
  }
  if (!isPlainObject(parsed)) return

  const response = parsed
  const structured = isPlainObject(response.structuredContent) ? response.structuredContent : undefined
  const failed =
    response.isError === true ||
    response.success === false ||
    Boolean(response.error) ||
    structured?.isError === true ||
    structured?.success === false ||
    Boolean(structured?.error) ||
    response.landed_on_target === false ||
    structured?.landed_on_target === false

  if (failed) throw classifyComputerUseDriverError(stdout)
}

/** 驱动位置解析的宿主环境；抽出成接口便于在单测里替换文件系统与 PATH。 */
interface ComputerUseDriverEnvironment {
  platform: NodeJS.Platform
  home: string
  /** Windows 的 `LOCALAPPDATA`，缺失时回退到 `~/AppData/Local`。 */
  localAppData?: string
  path: string
  /** 记录文件版本标识，用于缓存失效（`mtimeMs:ctimeMs:size`）。 */
  recordVersion: (recordPath: string) => string
  readRecord: (recordPath: string) => string
  isFile: (candidate: string) => boolean
}

/**
 * 按「记录文件 → 平台默认目录 → PATH」顺序定位驱动，并缓存解析结果。
 *
 * 缓存同时校验版本标识与文件仍在，因此用户升级或卸载驱动后不需要重启应用，
 * 而 PATH 这类环境变量在进程生命周期内不变，不必重复扫描。
 */
class ComputerUseDriverResolver {
  private cached?: { path: string; recordVersion: string }

  constructor(private readonly environment: ComputerUseDriverEnvironment) {}

  /** 丢弃缓存；调用方在遇到 `ENOENT` 时用它触发一次真实重扫。 */
  invalidate(): void {
    this.cached = undefined
  }

  resolve(): string {
    const environment = this.environment
    const paths = pathToolsFor(environment.platform)
    const executable = driverExecutableFor(environment.platform)
    const recordPath = paths.join(environment.home, ...DRIVER_RECORD_SEGMENTS)
    const recordVersion = environment.recordVersion(recordPath)

    if (this.cached && this.cached.recordVersion === recordVersion && environment.isFile(this.cached.path)) {
      return this.cached.path
    }

    const recorded = parseComputerUseDriverPath(environment.readRecord(recordPath), environment.platform)
    const localAppData = environment.localAppData || paths.join(environment.home, 'AppData', 'Local')
    const defaults =
      environment.platform === 'win32'
        ? [
            paths.join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin', executable),
            paths.join(localAppData, 'Programs', 'trycua', 'cua-driver-rs', 'bin', executable),
          ]
        : [
            paths.join(environment.home, '.local', 'bin', executable),
            ...(environment.platform === 'darwin' ? [DRIVER_MACOS_APP_PATH] : []),
          ]
    const fromPath = environment.path
      .split(paths.delimiter)
      .map((directory) => directory.replace(/^"|"$/g, ''))
      .filter((directory) => directory.length > 0 && isAbsoluteForPlatform(directory, environment.platform))
      .map((directory) => paths.join(directory, executable))

    const candidates = [...(recorded ? [recorded] : []), ...defaults, ...fromPath]
    const found = candidates.find((candidate) => environment.isFile(candidate))
    if (!found) {
      this.invalidate()
      throw new ComputerUseDriverError('driver_not_found')
    }

    this.cached = { path: found, recordVersion }
    return found
  }
}

/** 记录文件的版本标识；文件不存在时返回空串，与"存在但为空"区分开。 */
function readRecordVersion(recordPath: string): string {
  try {
    const stats = statSync(recordPath)
    return `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`
  } catch {
    return ''
  }
}

/** 读取记录文件正文；不存在、不可读或体积异常时当作空内容，交给默认目录兜底。 */
function readDriverRecord(recordPath: string): string {
  try {
    return statSync(recordPath).size <= DRIVER_RECORD_MAX_BYTES ? readFileSync(recordPath, 'utf8') : ''
  } catch {
    return ''
  }
}

/** 只认常规文件：目录、失效链接都不能当驱动执行。 */
function isRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

const resolver = new ComputerUseDriverResolver({
  platform: process.platform,
  home: homedir(),
  localAppData: process.env.LOCALAPPDATA,
  path: process.env.PATH || '',
  recordVersion: readRecordVersion,
  readRecord: readDriverRecord,
  isFile: isRegularFile,
})

/** 解析出可用驱动绝对路径；找不到时抛 `driver_not_found`。 */
export function resolveComputerUseDriverPath(): string {
  return resolver.resolve()
}

/** 把 `execFile` 的失败对象转成带驱动输出的内部错误。 */
function toDriverExecFailure(error: ExecFileException, stdout: string, stderr: string): DriverExecFailure {
  const failure: DriverExecFailure = new Error(error.message)
  if (typeof error.code === 'string') failure.code = error.code
  failure.killed = error.killed === true
  failure.driverDetail = `${stdout}\n${stderr}`
  return failure
}

/**
 * 调用 `cua-driver call <tool> <json>`，返回原始 stdout。
 *
 * 失败处理分三层：驱动文件在调用瞬间消失（升级、卸载）时清缓存重试一次；
 * 被 abort 时原样抛出中止原因，避免上层把用户中断当成驱动故障；
 * 其余情况统一走分类器，让调用方只看错误码。
 */
export function callComputerUseDriver(
  tool: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const invoke = (file: string): Promise<string> =>
    new Promise((resolve, reject) => {
      execFile(
        file,
        ['call', tool, JSON.stringify(args)],
        { timeout: DRIVER_CALL_TIMEOUT_MS, maxBuffer: DRIVER_CALL_MAX_BUFFER, windowsHide: true, signal },
        (error, stdout, stderr) => {
          if (signal?.aborted) {
            reject(signal.reason ?? error ?? new Error('Computer Use 调用已取消'))
            return
          }
          if (error) {
            reject(toDriverExecFailure(error, stdout, stderr))
            return
          }
          try {
            checkComputerUseDriverResponse(stdout)
          } catch (failure) {
            reject(failure)
            return
          }
          resolve(stdout)
        },
      )
    })

  const run = async (): Promise<string> => {
    for (let attempt = 0; attempt < DRIVER_CALL_MAX_ATTEMPTS; attempt++) {
      try {
        return await invoke(resolver.resolve())
      } catch (error) {
        if (signal?.aborted || error instanceof ComputerUseDriverError) throw error
        const failure = error as DriverExecFailure
        if (failure.code === 'ENOENT') {
          // 缓存的路径可能已被卸载或替换，重扫一次再决定是否真的没有驱动。
          resolver.invalidate()
          if (attempt === 0) continue
          throw new ComputerUseDriverError('driver_not_found')
        }
        if (failure.killed) throw new ComputerUseDriverError('timeout')
        throw classifyComputerUseDriverError(`${failure.code || ''} ${failure.driverDetail || failure.message}`)
      }
    }
    throw new ComputerUseDriverError('driver_not_found')
  }

  return run()
}
