/**
 * 渠道模型列表工具。
 *
 * 模型 ID 在 Pi 运行时按大小写不敏感处理。历史配置里同一个模型可能同时存在
 * 「供应商拉取」与「手动添加」两条记录；编辑页按 ID 切换启用状态时，两条记录
 * 会一起被翻转（一条禁用、另一条启用），表现为点击「取消启用」后模型仍留在
 * 已启用列表里。所有模型列表在进入状态前都应先合并重复 ID。
 */

import type { ChannelModel } from '@proma/shared'

/** 模型 ID 的比较键：去掉首尾空白并忽略大小写 */
export function normalizeModelKey(modelId: string): string {
  return modelId.trim().toLowerCase()
}

/**
 * 合并同一模型 ID 的重复条目，保留该 ID 首次出现的位置。
 *
 * - 任一条目启用即视为启用
 * - 优先保留手动添加条目的 ID、显示名与 source
 */
export function dedupeChannelModels(models: readonly ChannelModel[]): ChannelModel[] {
  const deduped: ChannelModel[] = []
  const indexByKey = new Map<string, number>()

  for (const model of models) {
    const key = normalizeModelKey(model.id)
    const existingIndex = indexByKey.get(key)

    if (existingIndex === undefined) {
      indexByKey.set(key, deduped.length)
      deduped.push({ ...model })
      continue
    }

    const existing = deduped[existingIndex]!
    const preferIncoming = model.source === 'manual' && existing.source !== 'manual'
    const base = preferIncoming ? model : existing
    const other = preferIncoming ? existing : model
    deduped[existingIndex] = {
      ...base,
      enabled: existing.enabled || model.enabled,
      ...(base.source === undefined && other.source !== undefined ? { source: other.source } : {}),
    }
  }

  return deduped
}
