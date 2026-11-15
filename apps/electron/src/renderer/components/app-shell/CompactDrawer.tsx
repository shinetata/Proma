/**
 * CompactDrawer - 紧凑窗口（手机屏 / 窄窗口）下的侧栏浮层。
 *
 * 宽窗口里左右两栏是常驻的分栏；窄于 768 后它们改成覆盖在内容上的浮层，
 * 由顶部紧凑标题栏的按钮开合。这里只管「怎么浮起来」，内容仍由调用方传入，
 * 左侧传入的仍是原来的 LeftSidebar，避免两套侧栏分叉。
 *
 * 关闭时整块置为 inert 而不是只靠 hidden：hidden 挡不住键盘导航，
 * 焦点会跑进看不见的抽屉里。另配 Esc 关闭与 Tab 焦点循环，
 * 保证只有手机触屏、没有鼠标时也能退出来。
 */
import * as React from 'react'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'

interface CompactDrawerProps {
  /** 是否处于紧凑窗口。非紧凑时完全不介入，按普通分栏渲染。 */
  compact: boolean
  /** 浮层是否展开。 */
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 抽屉的无障碍名称，例如「会话与工具导航」。 */
  label: string
  /** 关闭按钮的无障碍名称。 */
  closeLabel: string
  children: React.ReactNode
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), input:not([disabled]), select, textarea, a[href], [tabindex="0"]'

export function CompactDrawer({
  compact,
  open,
  onOpenChange,
  label,
  closeLabel,
  children,
}: CompactDrawerProps): React.ReactElement {
  const panelRef = React.useRef<HTMLDivElement>(null)
  const closeButtonRef = React.useRef<HTMLButtonElement>(null)
  // 非紧凑窗口下抽屉始终「在」，只是它本来就是分栏的一部分。
  const interactive = !compact || open

  React.useLayoutEffect(() => {
    panelRef.current?.toggleAttribute('inert', !interactive)
  }, [interactive])

  React.useEffect(() => {
    if (!compact || !open) return
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeButtonRef.current?.focus()

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        onOpenChange(false)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      // 收起后把焦点还给打开抽屉的那个按钮；它已经不在文档里时不要抢焦点。
      if (previouslyFocused?.isConnected && !previouslyFocused.closest('[inert]')) previouslyFocused.focus()
    }
  }, [compact, open, onOpenChange])

  // Tab 在抽屉内循环，避免焦点跑到底下被遮住的内容里。
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!compact || !open || event.key !== 'Tab' || event.defaultPrevented) return
    const panel = panelRef.current
    if (!panel?.contains(event.target as Node)) return
    const focusable = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
      .filter((element) => element.getClientRects().length > 0 && !element.closest('[inert]'))
    const first = focusable[0]
    const last = focusable.at(-1)
    if (!first || !last) return
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <>
      {compact && open && (
        <div
          className="absolute inset-0 z-[89] bg-black/35"
          aria-hidden="true"
          onClick={() => onOpenChange(false)}
        />
      )}
      <div
        ref={panelRef}
        role={compact ? 'dialog' : undefined}
        aria-modal={compact && open ? true : undefined}
        aria-label={compact ? label : undefined}
        aria-hidden={interactive ? undefined : true}
        onKeyDown={handleKeyDown}
        onClick={(event) => {
          // 点会话即切换，抽屉随即收起，不用再点一次关闭。
          if (compact && (event.target as HTMLElement).closest('[data-session-switch-id]')) onOpenChange(false)
        }}
        className={cn(
          'crt-sidebar relative z-[70]',
          compact && 'absolute inset-y-0 left-0 z-[90] overflow-hidden bg-[hsl(var(--sidebar-surface))] shadow-2xl',
          !interactive && 'hidden',
        )}
      >
        {children}
        {compact && (
          <Button
            ref={closeButtonRef}
            variant="ghost"
            size="icon"
            className="titlebar-no-drag absolute right-2 top-1 z-[80] size-11"
            aria-label={closeLabel}
            onClick={() => onOpenChange(false)}
          >
            <X className="size-5" />
          </Button>
        )}
      </div>
    </>
  )
}
