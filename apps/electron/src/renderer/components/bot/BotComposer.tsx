/**
 * Bot 输入框
 *
 * 与商业版同一条胶囊输入栏：左侧一个「+」，中间自适应高度的输入区，右侧圆形发送键。
 * 单行时是浑圆的胶囊，长到多行时变成带圆角的方块，图标自动换行。
 */

import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Plus } from 'lucide-react'
import { BOT_LIMITS } from '@proma/bot-core'

export interface BotComposerProps {
  value: string
  disabled: boolean
  onChange: (value: string) => void
  onSubmit: () => void
  /** 占位文案；未选择 Bot 时由外层传入。 */
  hint?: string
}

export function BotComposer({ value, disabled, onChange, onSubmit, hint }: BotComposerProps): React.ReactElement {
  const ref = useRef<HTMLTextAreaElement>(null)
  const [expanded, setExpanded] = useState(false)

  // 高度跟着内容长，超过一行半就切到多行布局。
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const style = getComputedStyle(element)
    const lineHeight = parseFloat(style.lineHeight) || 24
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
    setExpanded(value.length > 0 && element.scrollHeight - padding > lineHeight * 1.5)
  }, [value])

  useEffect(() => {
    if (!disabled) ref.current?.focus()
  }, [disabled])

  const tooLong = value.length > BOT_LIMITS.answer
  const canSend = !disabled && !tooLong && value.trim().length > 0

  return (
    <footer className="w-full shrink-0 px-4 pb-5 md:px-8">
      <form
        aria-label="私聊输入栏"
        data-expanded={expanded}
        onSubmit={(event) => {
          event.preventDefault()
          if (canSend) onSubmit()
        }}
        onMouseDown={(event) => {
          if (event.target !== event.currentTarget) return
          event.preventDefault()
          ref.current?.focus()
        }}
        className={`relative mx-auto grid w-full max-w-[1000px] grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 border border-border/60 bg-muted/70 px-1.5 text-muted-foreground ${
          expanded ? 'gap-y-1.5 rounded-[22px] pb-1.5 pt-2.5' : 'rounded-full py-[5px]'
        }`}
      >
        <Plus aria-hidden="true" className={`col-start-1 mx-1.5 size-4 shrink-0 opacity-60 ${expanded ? 'row-start-2' : ''}`} />
        <textarea
          ref={ref}
          aria-label="消息输入"
          rows={1}
          value={value}
          disabled={disabled}
          placeholder={hint ?? (disabled ? '正在回复…' : '给对方发消息')}
          className={`w-full max-h-[192px] resize-none overflow-y-auto bg-transparent text-[length:var(--md-preview-font-size,15px)] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60 ${
            expanded ? 'col-span-3 row-start-1 px-2' : 'col-start-2'
          }`}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              if (!event.repeat && canSend) onSubmit()
            } else if (event.key === 'Escape') {
              ref.current?.blur()
            }
          }}
        />
        <button
          type="submit"
          aria-label="发送"
          disabled={!canSend}
          className={`col-start-3 grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 ${
            expanded ? 'row-start-2' : ''
          }`}
        >
          <ArrowUp aria-hidden="true" className="size-4" />
        </button>
      </form>
      {tooLong && (
        <p className="mx-auto mt-1 max-w-[1000px] text-right text-[11px] text-destructive">
          已超出 {value.length - BOT_LIMITS.answer} 字
        </p>
      )}
    </footer>
  )
}
