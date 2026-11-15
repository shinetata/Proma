/**
 * Computer Use 驱动安装状态检测
 *
 * 界面只需要一个结论：驱动可用、没装、还是装了但不对劲。这里把判断压成三步，
 * 并刻意把「找不到驱动」与「驱动在但跑不起来」分开：
 *
 * - `not_installed`：路径解析失败，用户需要去装。
 * - `needs_attention`：文件在，但 `--version` 跑不通或输出不是预期格式。这种情况重装往往
 *   不解决问题（可能是权限、架构不匹配或文件被移动），所以文案要给「检查」而不是「重装」。
 * - `installed`：版本行符合 `cua-driver x.y.z` 且长度合理。
 *
 * 只有 `driver_not_found` 会被吞成 `not_installed`；其他错误（例如磁盘异常、内部逻辑错误）
 * 继续向上抛，避免把真正的 bug 伪装成「用户没装」。
 *
 * 检测本身要起子进程，界面可能在启动时并发问多次，因此用模块级共享 Promise 去重：
 * 同一时刻只有一个子进程，全部结束后立刻清空，下一次提问会重新检测（用户可能刚装完）。
 */

import { execFile } from 'node:child_process'

import type { ComputerUseInstallationState, ComputerUseInstallationStatus } from '@proma/shared'

import { ComputerUseDriverError, resolveComputerUseDriverPath } from './computer-use-driver'

/** `--version` 只需要读到一行版本号，5 秒足够；卡住说明文件有问题而不是慢。 */
const VERSION_TIMEOUT_MS = 5_000

/** 版本行上限，远小于一次正常输出。 */
const VERSION_MAX_BUFFER = 16 * 1024

/** 版本行长度上限；异常长的输出通常说明拿到的不是版本号。 */
const MAX_VERSION_LENGTH = 120

/** 允许的版本行格式：`cua-driver <semver>` 之后允许带 git 描述等后缀。 */
const VERSION_PATTERN = /^cua-driver\s+\d+\.\d+\.\d+[^\r\n]*$/i

export interface ComputerUseInstallationDependencies {
  platform: NodeJS.Platform
  /** 解析驱动绝对路径；找不到时抛 `ComputerUseDriverError('driver_not_found')`。 */
  resolvePath: () => string
  /** 执行 `<driverPath> --version` 并返回原始 stdout。 */
  readVersion: (driverPath: string) => Promise<string>
}

function toComputerUsePlatform(platform: NodeJS.Platform): ComputerUseInstallationState['platform'] {
  if (platform === 'darwin') return 'macos'
  if (platform === 'win32') return 'windows'
  if (platform === 'linux') return 'linux'
  return 'unsupported'
}

/** 纯函数形式的安装检测，依赖全部注入，便于覆盖各分支。 */
export async function detectComputerUseInstallation(
  dependencies: ComputerUseInstallationDependencies,
): Promise<ComputerUseInstallationState> {
  const platform = toComputerUsePlatform(dependencies.platform)
  // 其他平台的驱动根本没有平台包，继续探测只会误报；直接给出明确的 unsupported。
  if (platform === 'unsupported') return { platform, status: 'unsupported' }

  let driverPath: string
  try {
    driverPath = dependencies.resolvePath()
  } catch (error) {
    if (error instanceof ComputerUseDriverError && error.code === 'driver_not_found') {
      return { platform, status: 'not_installed' }
    }
    throw error
  }

  try {
    const version = (await dependencies.readVersion(driverPath)).trim()
    if (!VERSION_PATTERN.test(version) || version.length > MAX_VERSION_LENGTH) {
      return { platform, status: 'needs_attention', driverPath }
    }
    return { platform, status: 'installed', driverPath, version }
  } catch {
    // 文件存在但执行失败：可能是权限、架构不匹配或签名被破坏，重装不一定管用。
    return { platform, status: 'needs_attention', driverPath }
  }
}

/** 读取 `--version` 原始 stdout；失败由调用方归类。 */
function readDriverVersion(driverPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(driverPath, ['--version'], { timeout: VERSION_TIMEOUT_MS, maxBuffer: VERSION_MAX_BUFFER, windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error)
        return
      }
      resolve(stdout)
    })
  })
}

/** 并发调用共用同一次检测；`finally` 里清空，让下一次提问拿到最新状态。 */
let pending: Promise<ComputerUseInstallationState> | undefined

export function getComputerUseInstallationStatus(): Promise<ComputerUseInstallationState> {
  pending ??= detectComputerUseInstallation({
    platform: process.platform,
    resolvePath: resolveComputerUseDriverPath,
    readVersion: readDriverVersion,
  }).finally(() => {
    pending = undefined
  })
  return pending
}
