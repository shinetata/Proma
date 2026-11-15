import { describe, expect, test } from 'bun:test'
import type { ComputerUseDriverErrorCode } from '@proma/shared'
import {
  ComputerUseDriverError,
  checkComputerUseDriverResponse,
  classifyComputerUseDriverError,
  parseComputerUseDriverPath,
} from './computer-use-driver'

describe('parseComputerUseDriverPath', () => {
  test('Given 显式 driver_path When 解析 Then 返回归一化绝对路径', () => {
    expect(parseComputerUseDriverPath('driver_path: /usr/local/bin/cua-driver', 'darwin')).toBe(
      '/usr/local/bin/cua-driver',
    )
  })

  test('Given Markdown 列表与全角冒号 When 解析 Then 仍能识别', () => {
    expect(parseComputerUseDriverPath('- driver_path：/opt/cua/bin/cua-driver', 'darwin')).toBe(
      '/opt/cua/bin/cua-driver',
    )
  })

  test('Given 字段名被反引号包裹 When 解析 Then 不识别（只允许值被包裹）', () => {
    expect(parseComputerUseDriverPath('- `driver_path`: /opt/cua/bin/cua-driver', 'darwin')).toBeUndefined()
  })

  test.each([
    ['Driver 绝对路径: /Applications/CuaDriver.app/Contents/MacOS/cua-driver'],
    ['绝对路径: /Applications/CuaDriver.app/Contents/MacOS/cua-driver'],
    ['Driver 路径: /Applications/CuaDriver.app/Contents/MacOS/cua-driver'],
  ])('Given 中文变体字段 %s When 解析 Then 作为非显式来源识别', (record) => {
    expect(parseComputerUseDriverPath(record, 'darwin')).toBe(
      '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
    )
  })

  test('Given 显式与中文变体同时存在且不同 When 解析 Then 只认显式字段', () => {
    const record = ['driver_path: /opt/cua/bin/cua-driver', '绝对路径: /usr/local/bin/cua-driver'].join('\n')
    expect(parseComputerUseDriverPath(record, 'darwin')).toBe('/opt/cua/bin/cua-driver')
  })

  test('Given 显式字段非法而中文变体合法 When 解析 Then 回退到中文变体', () => {
    const record = ['driver_path: ./bin/cua-driver', '绝对路径: /usr/local/bin/cua-driver'].join('\n')
    expect(parseComputerUseDriverPath(record, 'darwin')).toBe('/usr/local/bin/cua-driver')
  })

  test('Given 显式字段互相冲突 When 解析 Then 返回 undefined 不猜优先级', () => {
    const record = ['driver_path: /opt/a/cua-driver', 'driver_path: /opt/b/cua-driver'].join('\n')
    expect(parseComputerUseDriverPath(record, 'darwin')).toBeUndefined()
  })

  test('Given 中文变体互相冲突 When 解析 Then 返回 undefined', () => {
    const record = ['绝对路径: /opt/a/cua-driver', 'Driver 路径: /opt/b/cua-driver'].join('\n')
    expect(parseComputerUseDriverPath(record, 'darwin')).toBeUndefined()
  })

  test('Given 多处记录同一路径 When 解析 Then 去重后唯一', () => {
    const record = ['driver_path: /opt/a/cua-driver', 'driver_path: "/opt/a/cua-driver"'].join('\n')
    expect(parseComputerUseDriverPath(record, 'darwin')).toBe('/opt/a/cua-driver')
  })

  test('Given 相对路径 When 解析 Then 忽略', () => {
    expect(parseComputerUseDriverPath('driver_path: bin/cua-driver', 'darwin')).toBeUndefined()
  })

  test('Given basename 不是精确的 cua-driver When 解析 Then 忽略', () => {
    expect(parseComputerUseDriverPath('driver_path: /opt/cua/cua-driver-helper', 'darwin')).toBeUndefined()
    expect(parseComputerUseDriverPath('driver_path: /opt/cua/cua', 'darwin')).toBeUndefined()
  })

  test('Given 值被引号包裹 When 解析 Then 去掉引号后校验', () => {
    expect(parseComputerUseDriverPath("driver_path: '/opt/cua/cua-driver'", 'darwin')).toBe('/opt/cua/cua-driver')
    expect(parseComputerUseDriverPath('driver_path: "/opt/cua/cua-driver"', 'darwin')).toBe('/opt/cua/cua-driver')
  })

  test('Given 路径含 NUL When 解析 Then 忽略', () => {
    expect(parseComputerUseDriverPath('driver_path: /opt/cua/cua-driver\0', 'darwin')).toBeUndefined()
  })

  test('Given 空记录 When 解析 Then 返回 undefined', () => {
    expect(parseComputerUseDriverPath('', 'darwin')).toBeUndefined()
    expect(parseComputerUseDriverPath('# Cua Driver\n\n安装后会自动检测。', 'darwin')).toBeUndefined()
  })

  test('Given Windows 绝对路径 When 解析 Then 接受盘符并归一化为反斜杠', () => {
    expect(
      parseComputerUseDriverPath('driver_path: C:\\Program Files\\Cua\\cua-driver.exe', 'win32'),
    ).toBe('C:\\Program Files\\Cua\\cua-driver.exe')
    expect(parseComputerUseDriverPath('driver_path: D:/cua/bin/cua-driver.exe', 'win32')).toBe(
      'D:\\cua\\bin\\cua-driver.exe',
    )
  })

  test('Given Windows 上缺少 .exe When 解析 Then 忽略', () => {
    expect(parseComputerUseDriverPath('driver_path: C:\\cua\\bin\\cua-driver', 'win32')).toBeUndefined()
  })

  test('Given Windows 上相对路径 When 解析 Then 忽略', () => {
    expect(parseComputerUseDriverPath('driver_path: Programs\\Cua\\cua-driver.exe', 'win32')).toBeUndefined()
  })

  test('Given Windows 上大写扩展名 When 解析 Then 仍接受', () => {
    expect(parseComputerUseDriverPath('driver_path: C:\\cua\\cua-driver.EXE', 'win32')).toBe(
      'C:\\cua\\cua-driver.EXE',
    )
  })

  test('Given Linux 上把 Windows 反斜杠路径当记录 When 解析 Then 拒绝', () => {
    expect(parseComputerUseDriverPath('driver_path: C:\\cua\\cua-driver.exe', 'linux')).toBeUndefined()
  })
})

/** 代表性输入 → 期望错误码；顺序即分类优先级，同一段文本只取最靠前命中的一类。 */
const CLASSIFY_CASES: ReadonlyArray<readonly [string, ComputerUseDriverErrorCode]> = [
  ['window_id_not_found', 'window_unavailable'],
  ['window_owner_pid_mismatch: expected 42', 'window_unavailable'],
  ['Invalid window 0x1234', 'window_unavailable'],
  ['stale HWND handle', 'window_unavailable'],
  ['error 0x80070578', 'window_unavailable'],
  ['screen_locked: the display is locked', 'desktop_unavailable'],
  ['interactive desktop is unavailable', 'desktop_unavailable'],
  ['disconnected from session 2', 'desktop_unavailable'],
  ['activation blocked by system', 'activation_blocked'],
  ['foreground activation rejected', 'activation_blocked'],
  ['landed_on_target: false', 'activation_blocked'],
  ['Access denied while reading window', 'permission_denied'],
  ['EACCES: permission denied', 'permission_denied'],
  ['UIPI blocks cross-integrity input', 'permission_denied'],
  ['request timeout after 8000ms', 'timeout'],
  ['operation timed out', 'timeout'],
  ['px_frame_mismatch: 1200x800 != 960x640', 'capture_failed'],
  ['capture failed: empty bitmap', 'capture_failed'],
  ['screenshot unavailable', 'capture_failed'],
  // 驱动原文：end_session 后同名 session 不可复用。要让 Agent 换 session，而不是排查连接。
  ['session has ended; tool call \'get_window_state\' was rejected. Call start_session with session \'/tmp/x\' to start it again, or use a new session label.', 'session_ended'],
  ['use a new session label', 'session_ended'],
  ['something unexpected happened', 'driver_error'],
  ['', 'driver_error'],
]

describe('classifyComputerUseDriverError', () => {
  test.each(CLASSIFY_CASES)('Given stderr %s When 分类 Then 得到 %s', (detail, code) => {
    expect(classifyComputerUseDriverError(detail).code).toBe(code)
  })

  test('Given 同时出现窗口失效与权限拒绝 When 分类 Then 优先判为目标窗口不可用', () => {
    expect(classifyComputerUseDriverError('window_id_not_found (Access denied)').code).toBe('window_unavailable')
  })

  test('Given 会话已结束同时夹带其它失败 When 分类 Then 优先选更具体的失败原因', () => {
    // 驱动会把一次被拒绝的动作和会话已结束写在一起；
    // 此时「窗口不存在」更有解释力，归为 session_ended 会掩盖真正的问题。
    expect(classifyComputerUseDriverError('session has ended; window_id_not_found').code).toBe('window_unavailable')
    expect(classifyComputerUseDriverError('session has ended; timed out').code).toBe('timeout')
  })

  test('Given 同时出现桌面不可用与超时 When 分类 Then 优先判为桌面不可用', () => {
    expect(classifyComputerUseDriverError('screen_locked; retry timeout').code).toBe('desktop_unavailable')
  })

  test('Given 同时出现激活失败与权限拒绝 When 分类 Then 优先判为激活受阻', () => {
    expect(classifyComputerUseDriverError('landed_on_target=false (permission denied)').code).toBe(
      'activation_blocked',
    )
  })

  test('Given 同时出现权限拒绝与超时 When 分类 Then 优先判为权限拒绝', () => {
    expect(classifyComputerUseDriverError('EACCES then timeout').code).toBe('permission_denied')
  })

  test('Given 大写输出 When 分类 Then 大小写不敏感', () => {
    expect(classifyComputerUseDriverError('WINDOW_ID_NOT_FOUND').code).toBe('window_unavailable')
  })

  test('Given 任何错误码 When 构造错误 Then 信息面向用户且不含堆栈', () => {
    const failure = new ComputerUseDriverError('driver_not_found')
    expect(failure).toBeInstanceOf(Error)
    expect(failure.code).toBe('driver_not_found')
    expect(failure.message).toContain('Cua Driver')
  })
})

describe('checkComputerUseDriverResponse', () => {
  test('Given 正常成功响应 When 校验 Then 不抛错', () => {
    expect(() => checkComputerUseDriverResponse('{"success":true,"window_id":12}')).not.toThrow()
    expect(() =>
      checkComputerUseDriverResponse('{"structuredContent":{"success":true,"landed_on_target":true}}'),
    ).not.toThrow()
  })

  test('Given isError 为真 When 校验 Then 抛错', () => {
    expect(() => checkComputerUseDriverResponse('{"isError":true}')).toThrow(ComputerUseDriverError)
  })

  test('Given success 为 false When 校验 Then 抛错', () => {
    expect(() => checkComputerUseDriverResponse('{"success":false}')).toThrow(ComputerUseDriverError)
  })

  test('Given error 字段非空 When 校验 Then 抛错', () => {
    expect(() => checkComputerUseDriverResponse('{"error":"window_id_not_found"}')).toThrow(ComputerUseDriverError)
    try {
      checkComputerUseDriverResponse('{"error":"window_id_not_found"}')
    } catch (failure) {
      expect((failure as ComputerUseDriverError).code).toBe('window_unavailable')
    }
  })

  test('Given landed_on_target 为 false When 校验 Then 抛错并归类为激活受阻', () => {
    expect(() => checkComputerUseDriverResponse('{"success":true,"landed_on_target":false}')).toThrow(
      ComputerUseDriverError,
    )
    try {
      checkComputerUseDriverResponse('{"landed_on_target":false}')
    } catch (failure) {
      expect((failure as ComputerUseDriverError).code).toBe('activation_blocked')
    }
  })

  test('Given 失败字段嵌在 structuredContent 内 When 校验 Then 同样抛错', () => {
    expect(() => checkComputerUseDriverResponse('{"structuredContent":{"isError":true}}')).toThrow(
      ComputerUseDriverError,
    )
    expect(() => checkComputerUseDriverResponse('{"structuredContent":{"success":false}}')).toThrow(
      ComputerUseDriverError,
    )
    expect(() => checkComputerUseDriverResponse('{"structuredContent":{"landed_on_target":false}}')).toThrow(
      ComputerUseDriverError,
    )
    expect(() => checkComputerUseDriverResponse('{"structuredContent":{"error":"boom"}}')).toThrow(
      ComputerUseDriverError,
    )
  })

  test('Given 非 JSON 输出 When 校验 Then 不做判定', () => {
    expect(() => checkComputerUseDriverResponse('cua-driver 0.37.0')).not.toThrow()
    expect(() => checkComputerUseDriverResponse('')).not.toThrow()
  })

  test('Given JSON 但不是对象 When 校验 Then 不做判定', () => {
    expect(() => checkComputerUseDriverResponse('null')).not.toThrow()
    expect(() => checkComputerUseDriverResponse('"ok"')).not.toThrow()
    expect(() => checkComputerUseDriverResponse('[1,2,3]')).not.toThrow()
  })

  test('Given structuredContent 不是对象 When 校验 Then 忽略嵌套字段', () => {
    expect(() => checkComputerUseDriverResponse('{"structuredContent":"isError"}')).not.toThrow()
  })

  test('Given 同名字段取值非布尔 When 校验 Then 不误判', () => {
    expect(() => checkComputerUseDriverResponse('{"isError":"false","success":"true"}')).not.toThrow()
  })
})
