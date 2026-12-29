/**
 * FileBrowser 异步根目录加载的纯状态判断。
 *
 * 请求无法由 IPC 取消，因此渲染层以单调递增的代次拒绝过期结果；
 * 空态只在当前根目录至少成功加载一次后展示，后台刷新期间保持已确认的空态。
 */

export interface FileBrowserEmptyStateInput {
  /** 当前 FileBrowser 实际消费的根目录稳定签名。 */
  currentRootsKey: string
  /** 最近一次成功完成目录读取的根目录签名。 */
  loadedRootsKey: string | null
  entryCount: number
  hasError: boolean
  hideEmpty: boolean | undefined
}

/** 只有仍属于最新加载代次的异步结果才能写回文件树状态。 */
export function isCurrentFileBrowserLoadRequest(requestId: number, latestRequestId: number): boolean {
  return requestId === latestRequestId
}

/**
 * 判断是否展示“目录为空”。
 *
 * 不以 loading 为条件：已确认为空的目录在 watcher 触发后台刷新时应保持稳定，
 * 避免“目录为空”文案和下方上传区反复出现、消失而造成面板闪烁。
 */
export function shouldShowFileBrowserEmptyState({
  currentRootsKey,
  loadedRootsKey,
  entryCount,
  hasError,
  hideEmpty,
}: FileBrowserEmptyStateInput): boolean {
  return !hasError
    && !hideEmpty
    && entryCount === 0
    && loadedRootsKey === currentRootsKey
}

/**
 * 会话工作台根是否出现在文件树里。
 *
 * 判定沿用上一次结果，只有根目录集合真正变化时才改变可见性。
 */
export function isSessionWorkbenchRootVisible(
  sessionPath: string | null | undefined,
  showProjectFileRoot: boolean,
  hasEntries: boolean,
): boolean {
  return Boolean(sessionPath) && (!showProjectFileRoot || hasEntries)
}

/**
 * watcher 刷新（同一会话内的 filesVersion 递增）只更新判定值，
 * 不能先把判定清零再等结果返回，否则会话工作台根会消失一帧，
 * 根目录签名、展开状态与滚动位置全部重来，表现为 Files 面板闪烁。
 * 只有会话或工作台路径真正切换时才重置。
 */
export function shouldResetSessionWorkbenchState(
  previousSessionKey: string | null,
  nextSessionKey: string,
): boolean {
  return previousSessionKey !== nextSessionKey
}
