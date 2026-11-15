import { describe, expect, test } from 'bun:test'
import type { ComputerUseInstallationDependencies } from './computer-use-installation'
import { detectComputerUseInstallation, getComputerUseInstallationStatus } from './computer-use-installation'
import { ComputerUseDriverError } from './computer-use-driver'

const DRIVER_PATH = '/Applications/CuaDriver.app/Contents/MacOS/cua-driver'

function dependencies(overrides: Partial<ComputerUseInstallationDependencies> = {}): ComputerUseInstallationDependencies {
  return {
    platform: 'darwin',
    resolvePath: () => DRIVER_PATH,
    readVersion: async () => 'cua-driver 0.37.0 (git 2d2f99228d4d)\n',
    ...overrides,
  }
}

describe('detectComputerUseInstallation 平台映射', () => {
  test('darwin / win32 / linux 映射到对应平台名', async () => {
    expect((await detectComputerUseInstallation(dependencies({ platform: 'darwin' }))).platform).toBe('macos')
    expect((await detectComputerUseInstallation(dependencies({ platform: 'win32' }))).platform).toBe('windows')
    expect((await detectComputerUseInstallation(dependencies({ platform: 'linux' }))).platform).toBe('linux')
  })

  test('其他平台直接返回 unsupported 且不做任何探测', async () => {
    let probed = false
    const state = await detectComputerUseInstallation(
      dependencies({
        platform: 'freebsd',
        resolvePath: () => {
          probed = true
          return DRIVER_PATH
        },
      }),
    )

    expect(state).toEqual({ platform: 'unsupported', status: 'unsupported' })
    expect(probed).toBe(false)
  })
})

describe('detectComputerUseInstallation 状态判定', () => {
  test('版本行合法时返回 installed 并去掉首尾空白', async () => {
    const state = await detectComputerUseInstallation(dependencies())

    expect(state).toEqual({
      platform: 'macos',
      status: 'installed',
      driverPath: DRIVER_PATH,
      version: 'cua-driver 0.37.0 (git 2d2f99228d4d)',
    })
  })

  test('driver_not_found 归类为未安装', async () => {
    const state = await detectComputerUseInstallation(
      dependencies({
        resolvePath: () => {
          throw new ComputerUseDriverError('driver_not_found')
        },
      }),
    )

    expect(state).toEqual({ platform: 'macos', status: 'not_installed' })
  })

  test('其他解析错误继续向上抛，不伪装成未安装', async () => {
    await expect(
      detectComputerUseInstallation(
        dependencies({
          resolvePath: () => {
            throw new ComputerUseDriverError('permission_denied')
          },
        }),
      ),
    ).rejects.toBeInstanceOf(ComputerUseDriverError)

    await expect(
      detectComputerUseInstallation(
        dependencies({
          resolvePath: () => {
            throw new Error('磁盘异常')
          },
        }),
      ),
    ).rejects.toThrow('磁盘异常')
  })

  test('版本正则匹配语义', async () => {
    const installed = [
      'cua-driver 0.37.0',
      'cua-driver  1.0.0 build 7',
      'CUA-DRIVER 2.10.3 (git abc)',
      'cua-driver 0.37.0 (git 2d2f99228d4d) extra text',
      // 版本号之后的余量按设计不校验，四段版本也能通过，避免把合法构建信息判成异常。
      'cua-driver 0.37.0.1',
    ]
    for (const version of installed) {
      const state = await detectComputerUseInstallation(dependencies({ readVersion: async () => `${version}\n` }))
      expect(state.status).toBe('installed')
      expect(state.version).toBe(version)
    }

    const needsAttention = [
      'cua-driver 0.37',
      'cua-driver v0.37.0',
      'cuadriver 0.37.0',
      'cua-driver 0.37.0\ncua-driver 0.37.0',
      '',
      '随便一段文本',
    ]
    for (const version of needsAttention) {
      const state = await detectComputerUseInstallation(dependencies({ readVersion: async () => version }))
      expect(state).toEqual({ platform: 'macos', status: 'needs_attention', driverPath: DRIVER_PATH })
    }
  })

  test('版本行超过 120 字符视为异常', async () => {
    const version = `cua-driver 0.37.0 ${'x'.repeat(120)}`
    const state = await detectComputerUseInstallation(dependencies({ readVersion: async () => version }))

    expect(state.status).toBe('needs_attention')
    expect(state.driverPath).toBe(DRIVER_PATH)
    expect(state.version).toBeUndefined()
  })

  test('--version 执行失败归类为 needs_attention 并保留路径', async () => {
    const state = await detectComputerUseInstallation(
      dependencies({
        readVersion: async () => {
          throw Object.assign(new Error('Command failed'), { code: 'ENOEXEC' })
        },
      }),
    )

    expect(state).toEqual({ platform: 'macos', status: 'needs_attention', driverPath: DRIVER_PATH })
  })
})

describe('getComputerUseInstallationStatus', () => {
  test('并发调用复用同一次检测', async () => {
    const first = getComputerUseInstallationStatus()
    const second = getComputerUseInstallationStatus()

    expect(second).toBe(first)
    const state = await first
    expect(['installed', 'not_installed', 'needs_attention', 'unsupported']).toContain(state.status)
  })

  test('上一次检测结束后重新检测', async () => {
    const first = await getComputerUseInstallationStatus()
    const second = await getComputerUseInstallationStatus()

    expect(second).not.toBe(first)
    expect(second.platform).toBe(first.platform)
  })
})
