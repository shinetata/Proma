/**
 * Proma Bot 的本地账号定位
 *
 * 商业版按 Proma Cloud 账号分目录存放 Bot 数据；开源版是本地优先的，
 * 没有云端身份，因此固定一个本地账号。保留 ownerId 参数形态，是为了让
 * 上层（存储、服务、IPC）与商业版结构一致，将来接入账号时不改签名。
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { getConfigDir } from './config-paths'

/** 本地账号的唯一 ID。 */
export const LOCAL_BOT_OWNER = 'local'

export function getBotOwnerId(): string {
  return LOCAL_BOT_OWNER
}

/** 校验 IPC 传来的 ownerId，杜绝跨账号读写的可能。 */
export function assertBotOwner(expected: unknown): string {
  if (typeof expected !== 'string' || !expected) {
    throw new Error('缺少账号标识，请重新打开 Proma Bot。')
  }
  if (expected !== LOCAL_BOT_OWNER) {
    throw new Error('Bot 数据只属于本机账号，请重新打开 Proma Bot。')
  }
  return expected
}

/** Bot 数据根：<配置目录>/bots，与商业版的 users/<hash>/bots 区分开，互不覆盖。 */
export function getBotDataRoot(): string {
  return join(getConfigDir(), 'bots')
}

/** 指定配置目录下的账号数据根；测试用它把数据放进临时目录，不碰真实配置。 */
export function botAccountRootIn(configDir: string, ownerId: string): string {
  const accountKey = createHash('sha256').update(assertBotOwner(ownerId)).digest('hex')
  return join(configDir, 'users', accountKey)
}

/** 账号数据根：保留按账号分层的目录结构，本地账号也要能平滑迁到多账号。 */
export function getBotAccountRoot(ownerId: string): string {
  return botAccountRootIn(getConfigDir(), ownerId)
}
