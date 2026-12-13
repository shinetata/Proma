/**
 * Bot 笔记与图片能力的桌面端适配
 *
 * 工具本身只依赖最小接口；这里把它们接到真实的 vault-service、Proma Cloud 凭据与代理设置上。
 * 与 proma-web-capabilities 一样，只在主进程里使用，测试直接注入假实现。
 */

import { join } from 'node:path'
import { createVaultFileSystem, getVaultConfig, getVaultSummary } from '../../vault-service'
import { resolvePromaCloudCredentials } from '../../proma-cloud-config'
import { getEffectiveProxyUrl } from '../../proxy-settings-service'
import { getFetchFn } from '../../proxy-fetch'
import type { LibraryVaultRef } from '../library-store'
import type { BotVaultAccess } from './bot-documents'
import type { BotImageCloud } from './generate-image'

/**
 * 当前授权的 Vault。每次调用都重新读配置：用户可能刚切换 Vault 或改了写入授权。
 * 摘要与配置分两次读，configuredAt 对不上说明中途被改，按未授权处理。
 */
export function currentBotVault(): BotVaultAccess | undefined {
  const summary = getVaultSummary()
  const config = getVaultConfig()
  if (!summary || !config || summary.configuredAt !== config.configuredAt) return undefined
  return {
    identity: { vaultId: summary.vaultId, configuredAt: summary.configuredAt },
    allowAgentWrites: config.allowAgentWrites,
    fs: createVaultFileSystem(config.rootPath),
  }
}

/**
 * 把资料库里的笔记引用解析回 Vault 原文路径。
 * Vault 已切换或重新授权时拒绝；路径校验（隐藏目录、软链接、非 Markdown）复用 vault-service。
 */
export function resolveBotVaultPath(ref: LibraryVaultRef): string {
  const vault = currentBotVault()
  const config = getVaultConfig()
  if (!vault || !config || vault.identity.vaultId !== ref.vaultId || vault.identity.configuredAt !== ref.configuredAt) {
    throw new Error('Vault 已切换或重新授权，旧引用不可用。')
  }
  const note = vault.fs.readFile(ref.relativePath)
  return join(config.rootPath, ...note.relativePath.split('/'))
}

/** Proma Cloud 图片接口：凭据来自能力中心的 API Key，请求走用户的代理设置。 */
export const promaImageCloud: BotImageCloud = {
  credentials: () => resolvePromaCloudCredentials(),
  fetch: async (url, init) => getFetchFn(await getEffectiveProxyUrl())(url, init),
}
