/**
 * Bot 对话分页在界面侧的合并规则
 *
 * 主进程每次推来的快照只含「最近一页」；用户向上翻过的更早消息要保留，
 * 不能被下一次推送冲掉。两条规则都只看「代号 + 位置」：
 * - 代号（generation）相同，说明这之前的行没变，新旧两页可以按位置拼接；
 * - 位置必须首尾相接，中间缺一段就不拼，宁可只显示最新的一页。
 */

import type { BotChatRow, BotHistoryPage, BotHistoryWindow, BotSnapshot } from '../../types/proma-bot'

/** 乐观插入的本地用户消息 id 前缀：它不在会话文件里，位置计算时要先剔除。 */
export const LOCAL_ROW_PREFIX = 'local_'

function withoutLocal(items: BotChatRow[]): BotChatRow[] {
  return items.filter((row) => !row.id.startsWith(LOCAL_ROW_PREFIX))
}

/** 某一行之前是否还有更早的消息。没有分页信息（旧版主进程）时一律认为没有。 */
export function hasOlder(snapshot: BotSnapshot | undefined): boolean {
  return !!snapshot?.page && snapshot.page.start > 0
}

/**
 * 收到主进程推来的新快照：能接上就保留已加载的更早消息，否则以新快照为准。
 * 乐观插入的本地消息一律丢弃——新快照里已经有真正的那一条。
 */
export function mergeSnapshot(previous: BotSnapshot | undefined, next: BotSnapshot): BotSnapshot {
  const before = previous?.page
  const after = next.page
  if (!previous || !before || !after) return next
  const adjacent = before.generation === after.generation && before.start < after.start && before.end >= after.start
  if (!adjacent) return next
  const kept = withoutLocal(previous.items).slice(0, after.start - before.start)
  // 先前的窗口已含本地行时按剔除后的行数判断：行数对不上说明位置不可信，放弃拼接。
  if (kept.length !== after.start - before.start) return next
  const page: BotHistoryWindow = { start: before.start, end: after.end, total: after.total, generation: after.generation }
  return { ...next, items: [...kept, ...next.items], page }
}

/**
 * 把向上翻页取到的一段接到现有快照前面。
 * 代号变了或位置对不上（期间有压缩、改写）返回 null，调用方应重新取最近一页。
 */
export function prependOlder(current: BotSnapshot, older: BotHistoryPage): BotSnapshot | null {
  const window = current.page
  if (!window || older.generation !== window.generation || older.end !== window.start) return null
  if (older.items.length !== older.end - older.start) return null
  const page: BotHistoryWindow = { start: older.start, end: window.end, total: older.total, generation: window.generation }
  return { ...current, items: [...older.items, ...current.items], page }
}

/** 最近一页取回后整体替换（代号变化或首次进入）。 */
export function replaceWithLatest(current: BotSnapshot, latest: BotHistoryPage): BotSnapshot {
  const { items, ...page } = latest
  return { ...current, items, page }
}

/** 列表里那行灰字：最后一行是文字就取文字，是问题卡取问题，是交付卡片就说发了几个文件。 */
export function previewOf(snapshot: BotSnapshot): string {
  const last = snapshot.items.at(-1)
  if (!last) return '开始对话'
  const text = last.kind === 'files' ? `发送了 ${last.items.length} 个文件` : last.kind === 'ask' ? last.question : last.text
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 400 ? collapsed.slice(0, 400) : collapsed
}

/** 把字节数写成界面用的短文本。 */
export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}
