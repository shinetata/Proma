/**
 * Bot 会话的存活信号
 *
 * 关掉 Bot 入口或切换渠道时，所有在跑的 Pi 会话必须立刻停下：
 * 它们持有用户的模型凭据与文件权限，不能留在后台继续跑。
 */

let controller = new AbortController()

export function getBotSessionSignal(): AbortSignal {
  return controller.signal
}

/** 终止当前所有 Bot 会话；下次取值会得到一个新的、未中止的信号。 */
export function abortBotSessions(): void {
  controller.abort()
  controller = new AbortController()
}
