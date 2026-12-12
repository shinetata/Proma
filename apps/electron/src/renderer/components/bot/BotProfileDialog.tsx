/**
 * Bot 档案编辑
 *
 * 职责是「做什么」，指令是「怎么做」；两个字段都会进系统提示，
 * 所以长度上限与主进程校验保持一致。
 */

import { useState } from 'react'
import { BOT_COLORS, BOT_LIMITS, BOT_SHAPES, type BotColor, type BotRecord, type BotShape } from '@proma/bot-core'
import { BotAvatar } from './bot-avatar'

export interface BotProfileDialogProps {
  bot: BotRecord
  onClose: () => void
  onSave: (
    profile: { description: string; instructions: string },
    identity: { name: string; color: string; shape: string },
  ) => Promise<void>
}

export function BotProfileDialog({ bot, onClose, onSave }: BotProfileDialogProps): React.ReactElement {
  const [name, setName] = useState(bot.name)
  const [color, setColor] = useState<BotColor>(bot.color)
  const [shape, setShape] = useState<BotShape>(bot.shape)
  const [description, setDescription] = useState(bot.description ?? '')
  const [instructions, setInstructions] = useState(bot.instructions ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (): Promise<void> => {
    if (!name.trim()) {
      setError('名称不能为空。')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSave(
        { description: description.trim(), instructions: instructions.trim() },
        { name: name.trim(), color, shape },
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" role="dialog" aria-modal="true">
      <div className="w-full max-w-lg rounded-2xl border border-border bg-background p-5 shadow-xl">
        <div className="flex items-center gap-3">
          <BotAvatar color={color} shape={shape} size={36} />
          <input
            value={name}
            maxLength={BOT_LIMITS.name}
            onChange={(event) => setName(event.target.value)}
            className="flex-1 rounded-lg border border-border bg-card px-3 py-1.5 text-sm outline-none focus:border-ring"
            placeholder="Bot 名称"
          />
        </div>

        <div className="mt-4 space-y-2">
          <p className="text-xs text-muted-foreground">颜色</p>
          <div className="flex flex-wrap gap-1.5">
            {BOT_COLORS.map((item) => (
              <button
                key={item}
                type="button"
                aria-label={item}
                aria-pressed={item === color}
                className={`rounded-full p-0.5 ${item === color ? 'ring-2 ring-ring' : ''}`}
                onClick={() => setColor(item)}
              >
                <BotAvatar color={item} shape={shape} size={22} />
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
                className={`rounded-full p-0.5 ${item === shape ? 'ring-2 ring-ring' : ''}`}
                onClick={() => setShape(item)}
              >
                <BotAvatar color={color} shape={item} size={22} />
              </button>
            ))}
          </div>
        </div>

        <label className="mt-4 block text-xs text-muted-foreground">
          职责（一句话：它负责什么）
          <textarea
            value={description}
            maxLength={BOT_LIMITS.description}
            onChange={(event) => setDescription(event.target.value)}
            rows={2}
            className="mt-1 w-full resize-none rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground outline-none focus:border-ring"
          />
        </label>

        <label className="mt-3 block text-xs text-muted-foreground">
          工作指令（怎么做、有哪些讲究）
          <textarea
            value={instructions}
            maxLength={BOT_LIMITS.instructions}
            onChange={(event) => setInstructions(event.target.value)}
            rows={6}
            className="mt-1 w-full resize-none rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground outline-none focus:border-ring"
          />
        </label>

        {error && <p className="mt-2 text-xs text-destructive">{error}</p>}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
            onClick={() => void submit()}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}
