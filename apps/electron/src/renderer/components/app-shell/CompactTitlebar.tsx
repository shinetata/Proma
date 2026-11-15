/**
 * CompactTitlebar - 紧凑窗口（手机屏 / 窄窗口）的顶部标题栏。
 *
 * 窄窗口里没有空间常驻左右两栏，入口改由这一条承载：
 * 左边是会话导航抽屉开关，中间是会话标题，右边是工作区。
 * 打开工作区后标题换成「返回对话」，因为此时工作区独占整屏。
 *
 * 高度 48px 与按钮 44px 起步是为触控定的：手指按不到 44 以下的方块。
 * macOS 上左上角要让出 64px 给窗口红绿灯。
 */
import * as React from 'react'
import { ChevronLeft, Menu, PanelRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

interface CompactTitlebarProps {
  /** 工作区正在独占整屏（决定了标题区显示「返回对话」还是「Proma」）。 */
  workspaceMode: boolean
  /** 当前会话是否有右侧工作区，没有就不显示工作区按钮。 */
  showWorkspaceButton: boolean
  /** 是否为 Windows/Linux 自绘标题栏（此时不需要给红绿灯留位）。 */
  desktopShell: boolean
  /** 整个应用覆盖层（设置等）打开时置为 inert，避免焦点落到后台。 */
  inert: boolean
  onOpenNavigation: () => void
  onToggleWorkspace: () => void
}

export function CompactTitlebar({
  workspaceMode,
  showWorkspaceButton,
  desktopShell,
  inert,
  onOpenNavigation,
  onToggleWorkspace,
}: CompactTitlebarProps): React.ReactElement {
  const titlebarRef = React.useRef<HTMLDivElement>(null)

  React.useLayoutEffect(() => {
    titlebarRef.current?.toggleAttribute('inert', inert)
  }, [inert])

  return (
    <div
      ref={titlebarRef}
      className="titlebar-no-drag flex h-12 shrink-0 items-center gap-1 bg-content-area px-2"
    >
      {/* macOS 红绿灯压在标题栏左上角，留出这段空白免得按钮被盖住。 */}
      {!desktopShell && <span className="w-[64px] shrink-0" aria-hidden="true" />}
      <Button
        variant="ghost"
        size="icon"
        className="size-11 shrink-0"
        aria-label="打开会话与工具"
        onClick={onOpenNavigation}
      >
        <Menu className="size-5" />
      </Button>
      {workspaceMode ? (
        <Button variant="ghost" className="h-11 min-w-0 gap-1 px-2" onClick={onToggleWorkspace}>
          <ChevronLeft className="size-4" />
          <span>返回对话</span>
        </Button>
      ) : (
        <span className="min-w-0 flex-1 truncate px-1 text-sm font-medium">Proma</span>
      )}
      {workspaceMode && <span className="min-w-0 flex-1" />}
      {showWorkspaceButton && (
        <Button
          variant="ghost"
          className="h-11 shrink-0 gap-1.5 px-2"
          aria-label={workspaceMode ? '当前工作区' : '打开工作区'}
          onClick={onToggleWorkspace}
        >
          <PanelRight className="size-4" />
          <span>工作区</span>
        </Button>
      )}
    </div>
  )
}
