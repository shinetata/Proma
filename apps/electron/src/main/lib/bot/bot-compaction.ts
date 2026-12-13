/**
 * Bot 会话的自动压缩阈值。
 *
 * 单独成文件是为了不引入 Electron：设置读取与 SDK 组装留在 pi-session，
 * 这里只做纯计算，测试可以直接跑。
 */

import { calculatePiAutoCompactionReserveTokens } from '@proma/shared'

/**
 * 按模型窗口留出 20% 余量；窗口缺失或非法时关闭压缩，
 * 避免用一个猜出来的阈值把上下文截断。
 */
export function resolveBotCompactionSettings(
  enabled: boolean | undefined,
  contextWindow: number | undefined,
): { enabled: false } | { enabled: true, reserveTokens: number } {
  if (enabled === false) return { enabled: false }
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) return { enabled: false }
  return { enabled: true, reserveTokens: calculatePiAutoCompactionReserveTokens(contextWindow) }
}
