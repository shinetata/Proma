/**
 * 受限的文件快照与行级 diff。
 *
 * 记忆目录监听（外部编辑）与工具执行前后追踪（Agent 写入）共用这一份实现，
 * 避免两处 diff 结果不一致。
 */

import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import type { WorkspaceMemoryFileDiff } from '@proma/shared'
import { diffTextLines } from './line-diff'

export const MAX_DIFF_FILE_BYTES = 96 * 1024

export interface FileSnapshot {
  signature: string
  text?: string
}

export interface FileChange {
  relativePath: string
  kind: 'created' | 'modified' | 'deleted'
  changedAt: number
  diffAvailable: boolean
  preview?: string
  diff?: WorkspaceMemoryFileDiff
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 允许 ENOENT（用于删除判定），其余错误照常抛出。 */
export function readSnapshot(path: string): FileSnapshot | undefined {
  try {
    const stats = lstatSync(path)
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('Not a regular file')
    if (stats.size > MAX_DIFF_FILE_BYTES) return { signature: `large:${stats.size}:${stats.mtimeMs}` }
    const raw = readFileSync(path)
    if (raw.includes(0)) return { signature: `binary:${sha256(raw)}` }
    return { signature: sha256(raw), text: raw.toString('utf8') }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export function firstMeaningfulLine(lines: string[]): string | undefined {
  return lines.find((line) => line.trim())?.trim().slice(0, 180)
}

export function createFileChange(
  relativePath: string,
  before: FileSnapshot | undefined,
  after: FileSnapshot | undefined,
  changedAt: number,
): FileChange | undefined {
  if (before?.signature === after?.signature) return undefined
  const kind = !before ? 'created' : !after ? 'deleted' : 'modified'
  if ((before && before.text === undefined) || (after && after.text === undefined)) {
    return { relativePath, kind, changedAt, diffAvailable: false }
  }

  const { hunks, truncated, removedTotal, addedTotal } = diffTextLines(before?.text ?? '', after?.text ?? '')
  return {
    relativePath,
    kind,
    changedAt,
    diffAvailable: true,
    preview: firstMeaningfulLine(hunks.flatMap((hunk) => hunk.added.map((line) => line.text)))
      ?? firstMeaningfulLine(hunks.flatMap((hunk) => hunk.removed.map((line) => line.text))),
    diff: { hunks, truncated, removedTotal, addedTotal },
  }
}
