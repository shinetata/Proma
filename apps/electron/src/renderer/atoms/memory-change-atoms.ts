import { atom } from 'jotai'
import type { WorkspaceMemoryFileChange } from '@proma/shared'

/** Renderer-lifetime presentation state for the global, current-workspace Memory change dock. */
export const workspaceMemoryChangesAtom = atom<Map<string, WorkspaceMemoryFileChange[]>>(new Map())

/**
 * 右侧「知识更新」标签页的变更列表，按发起写入的会话隔离。
 *
 * 与工作区级 dock 分开保存：一个项目可能有多个会话同时改记忆，只有当前会话自己的写入
 * 才应弹出这个临时标签页；用户点「完成」后整张列表清空，标签页随之收起。
 */
export const sessionMemoryChangesAtom = atom<Map<string, WorkspaceMemoryFileChange[]>>(new Map())


/** One-shot route from a memory update into WorkspaceMemoryTab. */
export const memoryFileNavigationAtom = atom<{
  workspaceSlug: string
  relativePath: string
  mode: 'preview' | 'edit' | 'change'
} | null>(null)
