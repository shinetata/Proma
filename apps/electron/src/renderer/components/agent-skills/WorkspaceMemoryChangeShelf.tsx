import * as React from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { WorkspaceMemoryDiffHunk, WorkspaceMemoryDiffSpan, WorkspaceMemoryFileChange } from '@proma/shared'
import { cn } from '@/lib/utils'

interface WorkspaceMemoryChangeShelfProps {
  changes: readonly WorkspaceMemoryFileChange[]
  /** 用户主动从知识更新卡片打开对应的原始记忆文件。 */
  onOpenFile?: (change: WorkspaceMemoryFileChange) => void
  /** 完成查看后清空本次变更列表（对应标签页随之收起）。 */
  onDismissChanges?: () => void
  className?: string
}

const REMARK_PLUGINS = [remarkGfm]

/** 同一文件以绝对路径去重，外部目录监听没有绝对路径时退回分类标签。 */
export function changeKey(change: WorkspaceMemoryFileChange): string {
  return change.absolutePath ? `absolute:${change.absolutePath}` : `relative:${change.relativePath}`
}

/** 同一文件只保留最新一条，新的排在最前。 */
export function mergeChange(
  changes: readonly WorkspaceMemoryFileChange[],
  change: WorkspaceMemoryFileChange,
  limit = 8,
): WorkspaceMemoryFileChange[] {
  const key = changeKey(change)
  return [change, ...changes.filter((item) => changeKey(item) !== key)].slice(0, limit)
}

function formatKind(kind: WorkspaceMemoryFileChange['kind']): string {
  if (kind === 'created') return '新增'
  if (kind === 'deleted') return '删除'
  return '更新'
}

function isMarkdownPath(relativePath: string): boolean {
  return /\.(md|markdown)$/i.test(relativePath)
}

interface LineRange {
  startLine: number
  endLine: number
}

interface HunkView {
  /** 渲染态使用的 Markdown 片段：上下文 + 新增行。 */
  after: string
  addedRange: LineRange | null
  /** 被移除的内容单独折叠展示。 */
  before: string
  removedRange: LineRange | null
}

function toHunkView(hunk: WorkspaceMemoryDiffHunk): HunkView {
  return {
    after: [...hunk.context, ...hunk.added.map((line) => line.text)].join('\n'),
    addedRange: hunk.added.length > 0
      ? { startLine: hunk.context.length + 1, endLine: hunk.context.length + hunk.added.length }
      : null,
    before: hunk.removed.map((line) => line.text).join('\n'),
    removedRange: hunk.removed.length > 0 ? { startLine: 1, endLine: hunk.removed.length } : null,
  }
}

/** 纯表格片段缺少表头时 Markdown 渲染会坍塌成段落，这类文件退回源码视图。 */
function isTableSource(lines: string[]): boolean {
  const meaningful = lines.filter((line) => line.trim().length > 0)
  if (meaningful.length === 0) return false
  if (meaningful.filter((line) => /^\s*\|/.test(line)).length !== meaningful.length) return false
  return !meaningful.some((line) => /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line))
}

/** 行数对不上、或内容其实是表格时不做渲染态，避免片段失去结构后误导。 */
function isRenderableView(view: HunkView): boolean {
  const source = view.addedRange ? view.after : view.before
  if (!source.trim()) return false
  return !isTableSource(source.split(/\r?\n/))
}

interface MarkdownNodeLike {
  position?: { start?: { line?: number }; end?: { line?: number } }
}

function isNodeInRange(node: MarkdownNodeLike | undefined, range: LineRange): boolean {
  const startLine = node?.position?.start?.line
  if (startLine === undefined || startLine === null) return false
  const endLine = node?.position?.end?.line ?? startLine
  return startLine <= range.endLine && endLine >= range.startLine
}

type MarkdownComponents = NonNullable<React.ComponentProps<typeof Markdown>['components']>

const DIFF_TONE_CLASS = {
  added: 'md-diff-added',
  removed: 'md-diff-removed',
} as const

const DIFF_TONE_WRAPPER: Record<'added' | 'removed', string> = {
  added: '[&_.md-diff-added]:rounded-[3px] [&_.md-diff-added]:bg-emerald-500/[0.10] dark:[&_.md-diff-added]:bg-emerald-400/[0.15] [&_.md-diff-added_.md-diff-added]:bg-transparent',
  removed: '[&_.md-diff-removed]:rounded-[3px] [&_.md-diff-removed]:bg-rose-500/[0.10] dark:[&_.md-diff-removed]:bg-rose-400/[0.15] [&_.md-diff-removed_.md-diff-removed]:bg-transparent',
}

const BLOCK_TAGS = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'pre', 'blockquote', 'tr'] as const

function createMarkdownComponents(range: LineRange | null, tone: 'added' | 'removed'): MarkdownComponents {
  const blockWithTone = (Tag: string) => function DiffBlock(props: {
    node?: MarkdownNodeLike
    className?: string
    children?: React.ReactNode
  }): React.ReactElement {
    const { node, className, ...rest } = props
    const highlighted = range !== null && isNodeInRange(node, range)
    return React.createElement(Tag, {
      ...rest,
      className: cn(className, Tag === 'pre' && 'scrollbar-thin', highlighted && DIFF_TONE_CLASS[tone]),
    })
  }

  const blockComponents = Object.fromEntries(BLOCK_TAGS.map((Tag) => [Tag, blockWithTone(Tag)]))

  return {
    ...blockComponents,
    img: ({ alt }: { alt?: string }) => (
      <span className="text-[13px] text-muted-foreground">[图片：{alt || '未命名'}]</span>
    ),
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      const safeHref = typeof href === 'string' && /^(https?:|mailto:)/i.test(href) ? href : null
      if (!safeHref) return <span>{children}</span>
      return (
        <a
          href={safeHref}
          className="text-primary underline underline-offset-2"
          onClick={(event) => {
            event.preventDefault()
            window.electronAPI.openExternal(safeHref)
          }}
        >
          {children}
        </a>
      )
    },
  } as MarkdownComponents
}

interface MarkdownDiffBlockProps {
  source: string
  range: LineRange | null
  tone: 'added' | 'removed'
  className?: string
}

/** 渲染态：把变更片段当 Markdown 渲染，只给落在变更行范围内的块加底色。 */
function MarkdownDiffBlock({ source, range, tone, className }: MarkdownDiffBlockProps): React.ReactElement {
  const components = React.useMemo(() => createMarkdownComponents(range, tone), [range, tone])
  return (
    <div
      className={cn(
        'prose prose-sm dark:prose-invert max-w-none text-[14px] leading-[22px]',
        'prose-p:my-1 prose-p:leading-[22px]',
        'prose-headings:my-1.5 prose-headings:font-semibold prose-headings:leading-tight',
        'prose-h1:text-[16px] prose-h2:text-[15px] prose-h3:text-[14px] prose-h4:text-[14px] prose-h5:text-[14px] prose-h6:text-[14px]',
        'prose-li:my-0.5 prose-li:leading-[22px] prose-ul:my-1 prose-ol:my-1',
        'prose-blockquote:my-1 prose-blockquote:border-l-2 prose-blockquote:pl-3 prose-blockquote:font-normal prose-blockquote:not-italic',
        'prose-pre:my-1 prose-pre:bg-muted/60 prose-pre:text-[13px] prose-pre:text-foreground [&_pre_code]:text-inherit',
        'prose-table:my-1 prose-hr:my-2 prose-code:text-[13px]',
        '[&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        DIFF_TONE_WRAPPER[tone],
        className,
      )}
    >
      <Markdown remarkPlugins={REMARK_PLUGINS} components={components}>{source}</Markdown>
    </div>
  )
}

/** 源码态单行：整行标色，命中词级区间的位置用 mark 再加深一层。 */
function HighlightedLine({
  text,
  spans,
  tone,
}: {
  text: string
  spans?: WorkspaceMemoryDiffSpan[] | null
  tone: 'added' | 'removed'
}): React.ReactElement {
  if (!spans || spans.length === 0) return <>{text || ' '}</>

  const parts: React.ReactNode[] = []
  let cursor = 0
  for (const span of [...spans].sort((left, right) => left.start - right.start)) {
    const start = Math.max(cursor, Math.min(span.start, text.length))
    const end = Math.max(start, Math.min(span.end, text.length))
    if (start > cursor) parts.push(text.slice(cursor, start))
    if (end > start) {
      parts.push(
        <mark
          key={`${start}-${end}`}
          className={cn(
            'rounded-[2px] text-foreground',
            tone === 'added' ? 'bg-emerald-500/30 dark:bg-emerald-400/30' : 'bg-rose-500/30 dark:bg-rose-400/30',
          )}
        >
          {text.slice(start, end)}
        </mark>,
      )
    }
    cursor = end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return <>{parts.length > 0 ? parts : text || ' '}</>
}

/** 渲染态里的移除内容默认折叠，点开才逐段展示被删掉的 Markdown。 */
function RemovedLinesDisclosure({ fragments, count }: { fragments: HunkView[]; count: number }): React.ReactElement | null {
  const [expanded, setExpanded] = React.useState(false)
  if (fragments.length === 0) return null

  return (
    <div className="pt-0.5">
      <button
        type="button"
        aria-expanded={expanded}
        className="flex items-center gap-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground"
        onClick={() => setExpanded((previous) => !previous)}
      >
        <span className={cn('transition-transform', expanded && 'rotate-90')} aria-hidden="true">▸</span>
        移除 {count} 行
      </button>
      {expanded && (
        <div className="mt-1.5 space-y-1.5">
          {fragments.map((fragment, index) => (
            <MarkdownDiffBlock
              key={index}
              source={fragment.before}
              range={fragment.removedRange}
              tone="removed"
            />
          ))}
        </div>
      )}
    </div>
  )
}

function SourceDiffView({ hunks, truncated }: { hunks: WorkspaceMemoryDiffHunk[]; truncated: boolean }): React.ReactElement {
  return (
    <pre className="scrollbar-thin overflow-x-auto whitespace-pre-wrap break-words font-mono text-[13px] leading-[20px]">
      {hunks.map((hunk, hunkIndex) => (
        <div key={hunkIndex} className={cn(hunkIndex > 0 && 'mt-2')}>
          {hunk.context.map((line, lineIndex) => (
            <div key={`context-${lineIndex}`} className="text-muted-foreground/70">  {line || ' '}</div>
          ))}
          {hunk.removed.map((line, lineIndex) => (
            <div key={`removed-${lineIndex}`} className="text-rose-700 dark:text-rose-300">
              <span className="select-none pr-2 text-muted-foreground/50">{line.line}</span>
              - <HighlightedLine text={line.text} spans={hunk.wordSpans?.removed[lineIndex]} tone="removed" />
            </div>
          ))}
          {hunk.added.map((line, lineIndex) => (
            <div key={`added-${lineIndex}`} className="text-emerald-700 dark:text-emerald-300">
              <span className="select-none pr-2 text-muted-foreground/50">{line.line}</span>
              + <HighlightedLine text={line.text} spans={hunk.wordSpans?.added[lineIndex]} tone="added" />
            </div>
          ))}
        </div>
      ))}
      {truncated && <div className="mt-1 text-muted-foreground">… 其余变更见原文件</div>}
    </pre>
  )
}

/** 渲染态：新增内容按 Markdown 呈现，删除内容折叠；只对 modified 标出新增行范围。 */
function RenderedDiffView({ change, hunks }: { change: WorkspaceMemoryFileChange; hunks: WorkspaceMemoryDiffHunk[] }): React.ReactElement {
  const views = hunks.map(toHunkView)
  const isModified = change.kind === 'modified'
  const removedFragments = views.filter((view, index) => (hunks[index]?.removed.length ?? 0) > 0)
  const removedTotal = hunks.reduce((total, hunk) => total + hunk.removed.length, 0)

  return (
    <div className="space-y-1.5">
      {hunks.map((_hunk, index) => {
        const view = views[index]
        if (!view?.addedRange) return null
        return (
          <MarkdownDiffBlock
            key={index}
            source={view.after}
            range={isModified ? view.addedRange : null}
            tone="added"
          />
        )
      })}
      <RemovedLinesDisclosure fragments={removedFragments} count={removedTotal} />
      {change.diff?.truncated && <p className="text-[12px] text-muted-foreground">… 其余变更见原文件</p>}
    </div>
  )
}

function DiffTextButton({
  children,
  onClick,
  disabled,
}: {
  children: React.ReactNode
  onClick?: () => void
  disabled?: boolean
}): React.ReactElement {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="shrink-0 rounded px-1.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
    >
      {children}
    </button>
  )
}

/** 单个知识文件的变更卡片：默认渲染态，可切源码；Markdown 才提供渲染/源码切换。 */
function MemoryChangeCard({
  change,
  onOpenFile,
}: {
  change: WorkspaceMemoryFileChange
  onOpenFile?: (change: WorkspaceMemoryFileChange) => void
}): React.ReactElement {
  const hunks = change.diff?.hunks ?? []
  const hasDiff = Boolean(change.diffAvailable && hunks.length > 0)
  const canRender = Boolean(hasDiff && isMarkdownPath(change.relativePath) && hunks.every((hunk) => isRenderableView(toHunkView(hunk))))
  const [mode, setMode] = React.useState<'rendered' | 'source'>(canRender ? 'rendered' : 'source')

  return (
    <article className="overflow-hidden rounded-lg border border-border/60 bg-background/40">
      <div className="flex items-center gap-1.5 border-b border-border/50 px-3 py-1.5">
        <p className="min-w-0 flex-1 truncate font-mono text-[13px] text-muted-foreground" title={change.absolutePath ?? change.relativePath}>
          {change.relativePath}
        </p>
        {change.kind !== 'modified' && (
          <span className="shrink-0 text-[12px] text-muted-foreground/80">{formatKind(change.kind)}</span>
        )}
        {canRender && (
          <DiffTextButton onClick={() => setMode((previous) => (previous === 'rendered' ? 'source' : 'rendered'))}>
            {mode === 'rendered' ? '源码' : '渲染'}
          </DiffTextButton>
        )}
        {onOpenFile && (
          <DiffTextButton disabled={change.kind === 'deleted'} onClick={() => onOpenFile(change)}>查看</DiffTextButton>
        )}
      </div>
      <div className="px-3 py-2">
        {mode === 'rendered' && canRender ? (
          <RenderedDiffView change={change} hunks={hunks} />
        ) : hasDiff ? (
          <SourceDiffView hunks={hunks} truncated={Boolean(change.diff?.truncated)} />
        ) : (
          <p className="text-[13px] text-muted-foreground">该文件已变化，但无法生成受限文本 Diff。</p>
        )}
      </div>
    </article>
  )
}

/** 知识变更（项目记忆 / 项目规则 / 全局画像）的只读 Diff 列表。 */
export function WorkspaceMemoryChangeShelf({
  changes,
  onOpenFile,
  onDismissChanges,
  className,
}: WorkspaceMemoryChangeShelfProps): React.ReactElement | null {
  if (changes.length === 0) return null

  return (
    <section className={className ?? 'scrollbar-thin h-full min-h-0 overflow-y-auto bg-content-area p-4'} aria-label="知识更新">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="min-w-0 text-[15px] font-medium text-foreground">
          知识已更新<span className="ml-2 font-normal text-muted-foreground">{changes.length} 个文件</span>
        </h2>
        {onDismissChanges && <DiffTextButton onClick={onDismissChanges}>完成</DiffTextButton>}
      </div>
      <div className="space-y-2.5">
        {changes.map((change) => (
          <MemoryChangeCard key={`${changeKey(change)}:${change.changedAt}`} change={change} onOpenFile={onOpenFile} />
        ))}
      </div>
    </section>
  )
}
