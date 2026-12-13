/**
 * Bot 列表项的右键菜单
 *
 * 重命名、更换头像、删除。对话或任务在进行时删除置灰并说明原因；删除前要确认。
 * 改名与换头像复用档案已有的 updateIdentity 通道，删除走新增的 remove 通道。
 *
 * 只负责菜单与对话框；状态（列表、选中项）仍由 BotWindowApp 持有，这里通过回调交回去。
 */

import { useEffect, useRef, useState } from 'react'
import { BOT_COLORS, BOT_LIMITS, BOT_SHAPES, type BotColor, type BotRecord, type BotShape } from '@proma/bot-core'
import { Palette, Pencil, Trash2 } from 'lucide-react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { BotSnapshot } from '../../../types/proma-bot'
import { deleteBlockedReason, validateBotName } from '../../lib/bot-list'
import { BotAvatar } from './bot-avatar'

/** 本地账号；与主进程 bot-owner.ts 的 LOCAL_BOT_OWNER 一致。 */
const OWNER = 'local'

type Panel = 'name' | 'look' | 'delete' | null

export interface BotListMenuProps {
  bot: BotRecord
  runningIds: string[]
  /** 触发菜单的那一行（整行都是右键区域）。 */
  children: React.ReactNode
  /** 改名或换头像成功：主进程返回的最新快照。 */
  onUpdated: (snapshot: BotSnapshot) => void
  /** 删除成功。 */
  onRemoved: (botId: string) => void
}

export function BotListMenu({ bot, runningIds, children, onUpdated, onRemoved }: BotListMenuProps): React.ReactElement {
  const [panel, setPanel] = useState<Panel>(null)
  const blocked = deleteBlockedReason(bot.id, runningIds)
  /** 菜单关闭后才打开对话框：同时开着两层浮层，焦点会被菜单抢回去。 */
  const pending = useRef<Panel>(null)

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent
          className="z-[110] w-48"
          onCloseAutoFocus={(event) => {
            if (!pending.current) return
            // 打开对话框时由对话框自己接管焦点，不要把焦点还给被点的那一行。
            event.preventDefault()
            setPanel(pending.current)
            pending.current = null
          }}
        >
          <ContextMenuItem onSelect={() => { pending.current = 'name' }}>
            <Pencil aria-hidden="true" />
            重命名
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => { pending.current = 'look' }}>
            <Palette aria-hidden="true" />
            更换头像
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            disabled={blocked !== null}
            title={blocked ?? undefined}
            aria-description={blocked ?? undefined}
            className={blocked ? 'text-muted-foreground' : 'text-destructive focus:text-destructive'}
            onSelect={() => { pending.current = 'delete' }}
          >
            <Trash2 aria-hidden="true" />
            删除 Bot
          </ContextMenuItem>
          {blocked && <p className="px-2 pb-1.5 pt-0.5 text-[11px] leading-4 text-muted-foreground">{blocked}</p>}
        </ContextMenuContent>
      </ContextMenu>

      {panel === 'name' && (
        <RenameDialog bot={bot} onClose={() => setPanel(null)} onUpdated={onUpdated} />
      )}
      {panel === 'look' && (
        <LookDialog bot={bot} onClose={() => setPanel(null)} onUpdated={onUpdated} />
      )}
      {panel === 'delete' && (
        <DeleteDialog bot={bot} runningIds={runningIds} onClose={() => setPanel(null)} onRemoved={onRemoved} />
      )}
    </>
  )
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(cause)
}

function RenameDialog({ bot, onClose, onUpdated }: {
  bot: BotRecord
  onClose: () => void
  onUpdated: (snapshot: BotSnapshot) => void
}): React.ReactElement {
  const [name, setName] = useState(bot.name)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => { inputRef.current?.select() }, [])

  const submit = async (): Promise<void> => {
    const problem = validateBotName(name, BOT_LIMITS.name)
    if (problem) { setError(problem); return }
    if (name.trim() === bot.name) { onClose(); return }
    setSaving(true)
    setError(null)
    try {
      onUpdated(await window.electronAPI.bot.updateIdentity(OWNER, bot.id, { name: name.trim(), color: bot.color, shape: bot.shape }))
      onClose()
    } catch (cause) {
      setError(messageOf(cause))
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>重命名</DialogTitle>
          <DialogDescription className="sr-only">修改这个 Bot 的名称</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); void submit() }} className="space-y-2">
          <input
            ref={inputRef}
            autoFocus
            value={name}
            maxLength={BOT_LIMITS.name}
            aria-label="Bot 名称"
            onChange={(event) => setName(event.target.value)}
            className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm outline-none focus:border-ring"
          />
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          <DialogFooter>
            <button type="button" disabled={saving} onClick={onClose} className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50">取消</button>
            <button type="submit" disabled={saving} className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50">
              {saving ? '保存中…' : '保存'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function LookDialog({ bot, onClose, onUpdated }: {
  bot: BotRecord
  onClose: () => void
  onUpdated: (snapshot: BotSnapshot) => void
}): React.ReactElement {
  const [color, setColor] = useState<BotColor>(bot.color)
  const [shape, setShape] = useState<BotShape>(bot.shape)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const unchanged = color === bot.color && shape === bot.shape

  const submit = async (): Promise<void> => {
    if (unchanged) { onClose(); return }
    setSaving(true)
    setError(null)
    try {
      onUpdated(await window.electronAPI.bot.updateIdentity(OWNER, bot.id, { name: bot.name, color, shape }))
      onClose()
    } catch (cause) {
      setError(messageOf(cause))
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose() }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>更换头像</DialogTitle>
          <DialogDescription className="sr-only">选择这个 Bot 的头像颜色与外形</DialogDescription>
        </DialogHeader>
        <div className="flex justify-center py-1"><BotAvatar color={color} shape={shape} size={64} still /></div>
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">颜色</p>
          <div className="flex flex-wrap gap-1.5">
            {BOT_COLORS.map((item) => (
              <button
                key={item}
                type="button"
                aria-label={item}
                aria-pressed={item === color}
                onClick={() => setColor(item)}
                className={`rounded-full p-0.5 ${item === color ? 'ring-2 ring-ring' : ''}`}
              >
                <BotAvatar color={item} shape={shape} size={24} still />
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">外形</p>
          <div className="flex flex-wrap gap-1.5">
            {BOT_SHAPES.map((item) => (
              <button
                key={item}
                type="button"
                aria-label={item}
                aria-pressed={item === shape}
                onClick={() => setShape(item)}
                className={`rounded-full p-0.5 ${item === shape ? 'ring-2 ring-ring' : ''}`}
              >
                <BotAvatar color={color} shape={item} size={24} still />
              </button>
            ))}
          </div>
        </div>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <DialogFooter>
          <button type="button" disabled={saving} onClick={onClose} className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50">取消</button>
          <button type="button" disabled={saving || unchanged} onClick={() => void submit()} className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50">
            {saving ? '保存中…' : '保存'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function DeleteDialog({ bot, runningIds, onClose, onRemoved }: {
  bot: BotRecord
  runningIds: string[]
  onClose: () => void
  onRemoved: (botId: string) => void
}): React.ReactElement {
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 确认框开着的时候 Bot 可能又忙起来：再按当前状态判断一次，主进程也会兜底拒绝。
  const blocked = deleteBlockedReason(bot.id, runningIds)

  const confirm = async (): Promise<void> => {
    setDeleting(true)
    setError(null)
    try {
      await window.electronAPI.bot.remove(OWNER, bot.id)
      onRemoved(bot.id)
      onClose()
    } catch (cause) {
      setError(messageOf(cause))
      setDeleting(false)
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title={`删除「${bot.name}」？`}
      confirmLabel="删除"
      loadingLabel="删除中…"
      loading={deleting}
      onConfirm={(event?: unknown) => {
        // AlertDialogAction 点击后会自己关闭；失败时要留着框显示原因，所以拦下默认关闭。
        if (event && typeof (event as { preventDefault?: () => void }).preventDefault === 'function') {
          (event as { preventDefault: () => void }).preventDefault()
        }
        if (blocked) { setError(blocked); return }
        void confirm()
      }}
    >
      <div className="space-y-2 text-sm text-muted-foreground">
        <p>会同时删除它的全部对话、任务、工作文件和资料库，无法恢复。</p>
        {(error ?? blocked) && <p role="alert" className="text-destructive">{error ?? blocked}</p>}
      </div>
    </ConfirmDialog>
  )
}
