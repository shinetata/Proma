/**
 * Computer Use 窗口文字识别（macOS Apple Vision 本机 OCR）
 *
 * Agent 操作没有可访问性树（AX）的界面时，只能靠截图看图；逐帧调用视觉模型既慢又不稳。
 * 这里把「Cua 取一帧窗口截图」与「本机 Apple Vision 识别文字」串成一次工具调用：
 * 截图来自与点击动作同一个 Cua 通道，所以返回的坐标天然属于同一个 captureId，
 * Agent 可以只用像素坐标定位，不必再自己算缩放。
 *
 * 三个关键取舍：
 *
 * 1. 截图与 OCR 必须尺寸一致。Cua 会按 `max_image_dimension` 缩放截图，Apple Vision 又在
 *    缩略图上做识别；两者尺寸一旦不同，回给模型的像素坐标就会错位，动作会点偏。
 *    因此 OCR 结果宽高必须精确等于 Cua 返回的截图宽高，否则要求重新观察而不是「大致可用」。
 * 2. 识别失败是环境问题，不是用户配置问题。helper 缺失、TCC 未授权、模型首次加载超时都会
 *    表现为同一类失败，且重装驱动不会修好；所以一旦出现本机 OCR 不可用，本进程内直接标记
 *    为不可用，后续调用不再碰 helper，避免每次观察都白等 8 秒并污染 Agent 的判断。
 * 3. 文字框不是控件。返回的 regions 只说明「这里看得见这段文字」，点击仍要走 Cua 的像素动作。
 *    `note` 字段把这条约束直接写进模型可见的结果里。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ComputerUseTextFrame, ComputerUseTextRegion } from '@proma/shared'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { ComputerUseDriverError, callComputerUseDriver } from './computer-use-driver'
import { serializePiToolResultPayload } from './adapters/pi-tool-result-json'

/** OCR 只保留够可信的整行，低于此值的零碎噪声会把结果撑满。 */
const REGION_MIN_CONFIDENCE = 0.5

/**
 * `waitForText` 只需精确匹配与区域阈值同级的置信度。
 *
 * 曾经用 0.8。但 Apple Vision 对深色背景、大号数字、等宽字体的置信度普遍给
 * 0.5（计算器画面 37 个文本块里 18 个是 0.5），于是「等结果出现」这条最常用的
 * 验证手段在真实界面上几乎永远报 not_found。
 *
 * 误报风险并不来自低置信度，而来自宇匹配——`text.trim() === waitForText.trim()`
 * 要求整行完全相等，而不是包含。所以真正的保障是精确匹配，不是高分。
 * 真的需要高可信时由调用方看返回的 confidence 自行判断。
 */
const MATCH_MIN_CONFIDENCE = REGION_MIN_CONFIDENCE

/** 单帧最多回给模型的文字行数；更多的行对 Agent 没有决策价值。 */
const MAX_REGIONS = 200

/** 轮询间隔：既让界面有时间刷新，又不至于在一帧里耗尽等待预算。 */
const POLL_INTERVAL_MS = 350

/** `waitForText` 默认等待预算。 */
const DEFAULT_WAIT_TIMEOUT_MS = 3_000

/** 等待预算上限，由参数 schema 与校验同时兜住。 */
const MAX_WAIT_TIMEOUT_MS = 10_000

/** 一次调用最多观察 10 帧，避免界面卡在动画时无限轮询。 */
const MAX_ATTEMPTS = 10

/** helper 单次识别上限；Apple Vision 首次加载语言模型较慢，但超过 8 秒通常说明已卡死。 */
const HELPER_TIMEOUT_MS = 8_000

/** helper 只输出 JSON 文本，2 MB 足够容纳上千行文字。 */
const HELPER_MAX_BUFFER = 2 * 1024 * 1024

/** Cua 截图体积上限，防止异常窗口把整张超大图读进内存。 */
const MAX_SCREENSHOT_BYTES = 16 * 1024 * 1024

/** Cua 截图长边上限；与返回的 screenshot_width/screenshot_height 对应。 */
const SCREENSHOT_MAX_DIMENSION = 1_600

/** PNG 文件头，用于确认 Cua 真的写出了图片而不是错误页或空文件。 */
const PNG_SIGNATURE_HEX = '89504e470d0a1a0a'

/** 工具结果里必须跟着坐标一起给出的约束说明，模型最容易在这里出错。 */
const READ_TEXT_NOTE =
  '文字框不是可点击控件。坐标仅属于本次 captureId；页面变化后重新观察。匹配仅证明文字可见，不证明任务完成。'

const READ_TEXT_DESCRIPTION =
  'macOS Apple Vision 本地 OCR：从已确认的窗口获取最新 Cua 截图，返回文字、置信度、截图像素坐标及 captureId。适合无 AX 界面的文字定位、提示验证；不返回图片、不执行点击。waitForText 可在一次调用内等待精确整段文字出现。复用操作 session，后续 Cua 像素动作绑定 capture_id。未知布局/图标/歧义仍需查看截图。'

const READ_TEXT_PROMPT_SNIPPET =
  'macOS 无 AX 界面的文字观察/状态检查优先用 ComputerUseReadText，必要时回退完整截图。'

/** 本进程内 Apple Vision 已确认不可用时返回的固定提示；重复调用不再尝试 helper。 */
const STICKY_UNAVAILABLE_TEXT =
  'Apple Vision 本轮不可用，请继续 Cua 截图观察，无需重装或再次检查。'

const HELPER_UNAVAILABLE_MESSAGE = '本机 Apple Vision 暂不可用或识别超时'

/** `ComputerUseReadText` 的入参；与工具参数 schema 一致。 */
export interface ComputerUseReadTextInput {
  pid: number
  windowId: number
  session: string
  /** 可选识别范围，相对整张截图的 0–1 坐标；输出坐标仍是整图像素。 */
  region?: { x: number; y: number; width: number; height: number }
  /** 需要等待出现的完整文字行，按 trim 后精确相等匹配。 */
  waitForText?: string
  /** 仅 `waitForText` 生效时的重试预算，单位毫秒。 */
  timeoutMs?: number
}

/** 一帧「已截图 + 已识别」的结果，读完即可组回给模型的 `ComputerUseTextFrame`。 */
export interface ComputerUseObservedFrame {
  width: number
  height: number
  regions: ComputerUseTextRegion[]
  captureId: string
  capturedAt: number
}

export interface ComputerUseVisionDependencies {
  /** 取一帧截图并识别；生产实现见 `createVisionDependencies`。 */
  observe: (input: ComputerUseReadTextInput, signal?: AbortSignal) => Promise<ComputerUseObservedFrame>
  /** 两帧之间的等待；必须响应 abort。 */
  pause: (signal?: AbortSignal) => Promise<void>
  /** 单调时钟，用于计算等待预算与 elapsedMs。 */
  now: () => number
}

/**
 * 本机 OCR 通道不可用（helper 缺失、未授权、超时）。
 *
 * 单独成类是为了让工具层区分「这次没读到字」和「这台机器本轮读不了字」：
 * 只有后者才需要粘性禁用。
 */
export class VisionUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'VisionUnavailableError'
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 校验入参；纯函数，便于单测与工具层复用。 */
export function validateComputerUseReadTextInput(input: ComputerUseReadTextInput): void {
  if (!Number.isSafeInteger(input.pid) || input.pid <= 0 || !Number.isSafeInteger(input.windowId) || input.windowId <= 0) {
    throw new Error('pid 与 windowId 必须是 list_windows 返回的正整数，请先确认目标窗口仍在运行')
  }
  if (!input.session?.trim() || input.session.length > 100) {
    throw new Error('需要当前 Cua 操作的 session（1–100 字符），请先用 begin_session 获取')
  }
  const region = input.region
  if (region) {
    const values = Object.values(region)
    if (
      !values.every(isFiniteNumber) ||
      region.x < 0 ||
      region.y < 0 ||
      region.width <= 0 ||
      region.height <= 0 ||
      region.x + region.width > 1 ||
      region.y + region.height > 1
    ) {
      throw new Error('region 必须是整张截图内 0–1 的相对范围（x/y ≥ 0，宽高 > 0，且不越界）')
    }
  }
  if (input.timeoutMs !== undefined) {
    if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 0 || input.timeoutMs > MAX_WAIT_TIMEOUT_MS) {
      throw new Error(`timeoutMs 必须是 0–${MAX_WAIT_TIMEOUT_MS} 之间的整数毫秒`)
    }
  }
  if (input.waitForText !== undefined && (!input.waitForText.trim() || input.waitForText.length > 200)) {
    throw new Error('waitForText 需要 1–200 个字符的可见文字，不能只有空白')
  }
}

/**
 * 读一次窗口文字。
 *
 * 没有 `waitForText` 时只观察一次，结果状态为 `ok`；给了 `waitForText` 时在预算内轮询，
 * 命中为 `matched`、预算或次数用尽为 `not_found`。轮询本身不改变截图，每次观察都会产生
 * 新的 captureId，所以最终返回的 captureId 始终对应最后一帧。
 */
export async function readComputerUseText(
  input: ComputerUseReadTextInput,
  dependencies: ComputerUseVisionDependencies,
  signal?: AbortSignal,
): Promise<ComputerUseTextFrame> {
  validateComputerUseReadTextInput(input)

  const start = dependencies.now()
  // 只有等待模式才需要预算；单次观察立即返回，不做无意义的 deadline 判断。
  const deadline = start + (input.waitForText ? input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS : 0)
  const waitForText = input.waitForText
  let attempts = 0

  for (;;) {
    signal?.throwIfAborted()
    const frame = await dependencies.observe(input, signal)
    signal?.throwIfAborted()
    attempts++

    // 先过滤噪声再排序：结果顺序稳定（自上而下、自左而右），Agent 才能按阅读顺序取行。
    const regions = frame.regions
      .filter((region) => region.confidence >= REGION_MIN_CONFIDENCE)
      .sort((left, right) => left.bounds.y - right.bounds.y || left.bounds.x - right.bounds.x)
    // 命中判定基于过滤后的整帧，而不是截断后的 regions，避免目标行落在第 200 行之后时漏报。
    const matches = waitForText
      ? regions.filter((region) => region.confidence >= MATCH_MIN_CONFIDENCE && sameOcrLine(region.text, waitForText))
      : []

    const elapsedMs = dependencies.now() - start
    if (!waitForText || matches.length > 0 || dependencies.now() >= deadline || attempts >= MAX_ATTEMPTS) {
      return {
        status: waitForText ? (matches.length > 0 ? 'matched' : 'not_found') : 'ok',
        captureId: frame.captureId,
        capturedAt: frame.capturedAt,
        pid: input.pid,
        windowId: input.windowId,
        session: input.session,
        width: frame.width,
        height: frame.height,
        coordinateSpace: 'screenshot_pixels_top_left',
        regions: regions.slice(0, MAX_REGIONS),
        truncated: regions.length > MAX_REGIONS,
        matches,
        attempts,
        elapsedMs,
        note: READ_TEXT_NOTE,
      }
    }

    await dependencies.pause(signal)
  }
}

/** helper 的 stdout 结构；宽高只做形状检查，具体比对留给尺寸一致性判断。 */
interface HelperFramePayload {
  width: unknown
  height: unknown
  regions: ComputerUseTextRegion[] | undefined
}

/**
 * 解析 helper 输出。
 *
 * Apple Vision 的置信度与坐标在个别行上可能缺失或异常（例如竖排、极小字号），
 * 这些行直接丢弃而不是让整帧失败——少一行可见文字，比让 Agent 拿不到任何结果好。
 */
function readHelperFrame(stdout: string): HelperFramePayload {
  const parsed: unknown = JSON.parse(stdout)
  if (!isPlainObject(parsed)) throw new Error('helper 输出不是对象')
  const rawRegions = parsed.regions
  return {
    width: parsed.width,
    height: parsed.height,
    regions: Array.isArray(rawRegions)
      ? rawRegions.map(readTextRegion).filter((region): region is ComputerUseTextRegion => region !== null)
      : undefined,
  }
}

function readTextRegion(value: unknown): ComputerUseTextRegion | null {
  if (!isPlainObject(value)) return null
  const bounds = value.bounds
  if (!isPlainObject(bounds)) return null
  const { x, y, width, height } = bounds
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) return null
  if (typeof value.text !== 'string') return null
  return {
    text: value.text,
    bounds: { x, y, width, height },
    confidence: isFiniteNumber(value.confidence) ? value.confidence : 0,
  }
}

/** Cua `get_window_state` 里与坐标绑定有关的字段。 */
interface CaptureBinding {
  captureId: string
  screenshotWidth: unknown
  screenshotHeight: unknown
}

/**
 * 从 Cua 响应里取出「可绑定操作的截图」。
 *
 * `screenshot_frame_valid` 为 false 说明这一帧是缓存、占位或与窗口不一致的图；
 * pid/window_id 不匹配说明 Cua 实际抓的是别的窗口。两种情况下返回的坐标都不能用，
 * 必须让 Agent 回退到普通截图观察，而不是带着错坐标去点击。
 */
function readCaptureBinding(stdout: string, input: ComputerUseReadTextInput): CaptureBinding {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error('Cua 返回的窗口状态无法解析，请重新观察')
  }
  const state = isPlainObject(parsed) ? parsed : {}
  if (
    state.screenshot_frame_valid !== true ||
    typeof state.capture_id !== 'string' ||
    state.pid !== input.pid ||
    state.window_id !== input.windowId
  ) {
    throw new Error('Cua 未返回可绑定操作的有效窗口截图，请回退到原有截图观察')
  }
  return {
    captureId: state.capture_id,
    screenshotWidth: state.screenshot_width,
    screenshotHeight: state.screenshot_height,
  }
}

/** 执行本机 OCR helper；失败时保留原始错误供上层判断是否 abort。 */
function runVisionHelper(helperPath: string, payload: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      helperPath,
      [payload],
      { timeout: HELPER_TIMEOUT_MS, maxBuffer: HELPER_MAX_BUFFER, windowsHide: true, signal },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(stdout)
      },
    )
  })
}

/** 生产依赖：Cua 截图落临时目录 → helper 识别 → 校验尺寸与绑定关系。 */
export function createVisionDependencies(helperPath: string): ComputerUseVisionDependencies {
  return {
    now: () => performance.now(),
    pause: (signal) => delay(POLL_INTERVAL_MS, undefined, { signal }),
    async observe(input, signal) {
      const dir = await mkdtemp(join(tmpdir(), 'proma-vision-'))
      try {
        const framePath = join(dir, 'frame.png')
        // 记录在 Cua 调用之前：后续 Agent 用 capturedAt 判断这一帧是否已经过期。
        const capturedAt = Date.now()
        const raw = await callComputerUseDriver(
          'get_window_state',
          {
            pid: input.pid,
            window_id: input.windowId,
            session: input.session,
            include_accessibility_tree: false,
            screenshot_out_file: framePath,
            max_image_dimension: SCREENSHOT_MAX_DIMENSION,
          },
          signal,
        )
        const binding = readCaptureBinding(raw, input)

        const image = await readFile(framePath)
        if (image.length > MAX_SCREENSHOT_BYTES || image.subarray(0, 8).toString('hex') !== PNG_SIGNATURE_HEX) {
          throw new Error('无效窗口截图：不是 PNG 或超出体积上限，请回退到原有截图观察')
        }

        let helperFrame: HelperFramePayload
        try {
          helperFrame = readHelperFrame(await runVisionHelper(helperPath, JSON.stringify({ path: framePath, region: input.region }), signal))
        } catch (error) {
          if (signal?.aborted) throw error
          throw new VisionUnavailableError(HELPER_UNAVAILABLE_MESSAGE, { cause: error })
        }

        if (!helperFrame.regions) {
          throw new Error('本机 OCR 返回的文字区域格式异常，请重新观察')
        }
        // 尺寸必须严格相等：Cua 按长边缩放，OCR 结果直接沿用截图坐标系，
        // 一旦不等，回给模型的每个像素坐标都会错位。
        const { width, height } = helperFrame
        if (!isFiniteNumber(width) || !isFiniteNumber(height) || width !== binding.screenshotWidth || height !== binding.screenshotHeight) {
          throw new Error('OCR 与 Cua 截图尺寸不一致，请重新观察')
        }

        return {
          width,
          height,
          regions: helperFrame.regions,
          captureId: binding.captureId,
          capturedAt,
        }
      } finally {
        // 临时目录只活这一次观察；清理失败不能盖掉真正的失败原因。
        await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}

const readTextParameters = Type.Object({
  pid: Type.Integer({ minimum: 1 }),
  windowId: Type.Integer({ minimum: 1 }),
  session: Type.String({
    minLength: 1,
    maxLength: 100,
    description: '与 Cua 操作共用的 session。由 Agent 在任务结束时 end_session。',
  }),
  region: Type.Optional(
    Type.Object(
      { x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() },
      { description: '可选 OCR 范围：相对整个截图左上角的 0–1 坐标，输出仍为整图像素。' },
    ),
  ),
  waitForText: Type.Optional(
    Type.String({ minLength: 1, maxLength: 200, description: '精确匹配完整 OCR 行；只表示文字可见。' }),
  ),
  timeoutMs: Type.Optional(
    Type.Integer({ minimum: 0, maximum: MAX_WAIT_TIMEOUT_MS, description: '重试等待预算，默认 3000ms；在途捕获/OCR 最多各需 8 秒。' }),
  ),
})

/**
 * 判断 OCR 行是否与待匹配文字是同一段。
 *
 * 只做空白归一后精确比较：既不能变成包含关系（`56` 会命中 `156`），
 * 也要能吸附 OCR 常见的首尾/内部空格差异。
 */
function sameOcrLine(text: string, expected: string): boolean {
  const normalize = (value: string): string => value.replace(/\s+/g, '')
  return normalize(text) === normalize(expected)
}

/** 保持句末只有一个句号：错误文案多数自带标点，直接拼接会出现「。。」。 */
function endWithPeriod(text: string): string {
  const trimmed = text.trim()
  return /[。.!？?！]$/.test(trimmed) ? trimmed : `${trimmed}。`
}

/** 失败结果：错误信息要同时说清「为什么失败」和「接下来别做什么」。 */
function failureResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text }], details: {}, isError: true }
}

/**
 * 构造工具定义（依赖可注入，便于单测粘性不可用与错误文案）。
 *
 * `unavailable` 是闭包级状态：同一进程里 helper 一旦证明不可用，就不再为后续每次观察
 * 付 8 秒超时代价。它是单向的——本轮标记后不会自动恢复，因为恢复通常意味着用户重装或改授权，
 * 那已经是下一次会话的事。
 */
export function buildComputerUseReadTextTool(
  dependencies: ComputerUseVisionDependencies,
): ToolDefinition<typeof readTextParameters> {
  let unavailable = false

  return {
    name: 'ComputerUseReadText',
    label: '识别窗口文字',
    description: READ_TEXT_DESCRIPTION,
    promptSnippet: READ_TEXT_PROMPT_SNIPPET,
    parameters: readTextParameters,
    async execute(_toolCallId, params, signal) {
      const input: ComputerUseReadTextInput = params
      // 参数校验先于不可用判断：调用本身写错了要立刻纠正，而不是收到一句「本轮不可用」。
      validateComputerUseReadTextInput(input)
      if (unavailable) return failureResult(STICKY_UNAVAILABLE_TEXT)

      try {
        const frame = await readComputerUseText(input, dependencies, signal)
        const serialized = serializePiToolResultPayload(frame)
        return { content: [{ type: 'text', text: serialized.text }], details: serialized.details }
      } catch (error) {
        if (signal?.aborted) throw error
        if (error instanceof VisionUnavailableError) unavailable = true
        const message = error instanceof Error ? error.message : String(error)
        // 错误文案已自带句号时不再追加，否则会出现「。。」。
        // 后续指引区分会话失效与其他失败：前者与安装无关，套上「不要重复安装」会误导。
        const hint = error instanceof ComputerUseDriverError && error.code === 'session_ended'
          ? '请换一个新的 session 重新观察。'
          : '请回退 Cua 截图观察，不要重复安装。'
        return failureResult(`本次文字观察失败：${endWithPeriod(message)}${hint}`)
      }
    },
  }
}

/**
 * 创建 `ComputerUseReadText`。
 *
 * 只有 macOS 且 helper 随包存在时才提供；其他平台返回空数组，Agent 看不到这个工具，
 * 也就不会尝试一条一定失败的路。
 */
export function createComputerUseVisionTools(helperPath: string): ToolDefinition[] {
  if (process.platform !== 'darwin' || !existsSync(helperPath)) return []
  return [buildComputerUseReadTextTool(createVisionDependencies(helperPath))]
}
