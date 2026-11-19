import { promises as fsPromises, type Dirent, type Stats } from 'node:fs'
import { resolve } from 'node:path'
import type { FileEntry } from '@proma/shared'

/** 文件浏览器中不展示的系统文件。 */
const HIDDEN_FS_ENTRIES = new Set(['.DS_Store', 'Thumbs.db'])

/** 文件项 stat 的并发上限：大目录取 size 时避免同时打开过多文件描述符。 */
export const STAT_CONCURRENCY = 32

interface DirectoryListingFs {
  readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  stat(path: string): Promise<Stats>
}

const nativeFs: DirectoryListingFs = {
  readdir: (path, options) => fsPromises.readdir(path, options),
  stat: (path) => fsPromises.stat(path),
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === code
}

/** 目录优先、隐藏文件靠后、再按名称本地化排序。 */
function compareFileEntries(a: FileEntry, b: FileEntry): number {
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
  const aHidden = a.name.startsWith('.')
  const bHidden = b.name.startsWith('.')
  if (aHidden !== bHidden) return aHidden ? 1 : -1
  return a.name.localeCompare(b.name)
}

/**
 * 浅层列出目录内容。
 *
 * 目录在枚举后可能被 Git、构建工具或同步服务修改；悬空符号链接也会在 stat 时返回
 * ENOENT。此时跳过失效条目，避免一个无效条目阻断整个文件面板。
 *
 * 全部 IO 走异步接口：大目录枚举与逐项 stat 不再阻塞主进程事件循环。
 */
export async function listShallowDirectory(
  directoryPath: string,
  fs: DirectoryListingFs = nativeFs,
): Promise<FileEntry[]> {
  let items: Dirent[]
  try {
    items = await fs.readdir(directoryPath, { withFileTypes: true })
  } catch (error) {
    // 根目录在请求期间被删除时，文件面板应退化为空列表。
    if (hasErrorCode(error, 'ENOENT')) return []
    throw error
  }

  const candidates = items.filter((item) => !HIDDEN_FS_ENTRIES.has(item.name))
  const entries: Array<FileEntry | undefined> = new Array(candidates.length)
  const fileIndexes: number[] = []

  candidates.forEach((item, index) => {
    if (item.isDirectory()) {
      entries[index] = {
        name: item.name,
        path: resolve(directoryPath, item.name),
        isDirectory: true,
      }
    } else {
      fileIndexes.push(index)
    }
  })

  // 文件项需要 size：按固定并发分批读取，单项消失时跳过。
  for (let start = 0; start < fileIndexes.length; start += STAT_CONCURRENCY) {
    const batch = fileIndexes.slice(start, start + STAT_CONCURRENCY)
    const batchEntries = await Promise.all(batch.map(async (index) => {
      const item = candidates[index]!
      const fullPath = resolve(directoryPath, item.name)
      try {
        const stats = await fs.stat(fullPath)
        return {
          index,
          entry: { name: item.name, path: fullPath, isDirectory: false, size: stats.size } satisfies FileEntry,
        }
      } catch (error) {
        // readdir 与 stat 之间条目可能消失；悬空符号链接也属于该情况。
        if (hasErrorCode(error, 'ENOENT')) return { index, entry: undefined }
        throw error
      }
    }))
    for (const { index, entry } of batchEntries) entries[index] = entry
  }

  return entries
    .filter((entry): entry is FileEntry => entry != null)
    .sort(compareFileEntries)
}
