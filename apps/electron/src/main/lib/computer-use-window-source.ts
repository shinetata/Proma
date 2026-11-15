/**
 * Computer Use 窗口枚举
 *
 * 原生窗口流需要确认"目标窗口是否仍在可捕获的窗口列表里"，预览服务也用它做
 * 定时校验。这里只取窗口 ID，不生成缩略图、不取应用图标：`thumbnailSize` 传
 * 0×0 会让 `desktopCapturer` 跳过为每个窗口各抓一帧画面的解码与缩放，
 * 在窗口数量多（多显示器、多桌面）时能显著降低每次枚举的开销。
 *
 * `electron` 走动态 import 而不是顶层静态 import，保证本模块在没有 Electron
 * 运行时（单元测试、纯 node 脚本）也能被安全加载。
 */

/** 窗口 source id 形如 `window:<windowId>:<displayIndex>`，displayIndex 只可能是 0/1。 */
const WINDOW_SOURCE_ID_PATTERN = /^window:\d+:[01]$/

/** source id 中 windowId 所在的冒号分隔段下标。 */
const WINDOW_ID_SEGMENT_INDEX = 1

/** 枚举当前所有可捕获窗口；只返回 ID，不生成缩略图与应用图标。 */
export async function getComputerUseWindowSources(): Promise<Electron.DesktopCapturerSource[]> {
  const { desktopCapturer } = await import('electron')
  return desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: 0, height: 0 },
    fetchWindowIcons: false,
  })
}

/** 在枚举结果中按 Cua 的 window_id 找对应窗口；找不到返回 undefined。 */
export function findComputerUseWindowSource(
  sources: Electron.DesktopCapturerSource[],
  windowId: number,
): Electron.DesktopCapturerSource | undefined {
  return sources.find((source) => WINDOW_SOURCE_ID_PATTERN.test(source.id) && Number(source.id.split(':')[WINDOW_ID_SEGMENT_INDEX]) === windowId)
}

/** 目标窗口是否仍可被捕获；窗口已关闭、被重建或换了 display 都会返回 false。 */
export async function hasComputerUseWindowSource(windowId: number): Promise<boolean> {
  return !!findComputerUseWindowSource(await getComputerUseWindowSources(), windowId)
}
