const MINUTE_MS = 60_000

interface ZonedParts {
  date: string
  weekday: string
  time: string
  zone: string
}

function zonedParts(at: Date, timeZone?: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    timeZoneName: 'shortOffset',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const get = (type: Intl.DateTimeFormatPartTypes): string => (
    parts.find((part) => part.type === type)?.value ?? ''
  )
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    weekday: get('weekday'),
    time: `${get('hour')}:${get('minute')}`,
    zone: get('timeZoneName'),
  }
}

export function formatDay(at: Date, timeZone?: string): string {
  const p = zonedParts(at, timeZone)
  return `${p.date} ${p.weekday}（${p.zone}）`
}

export function formatNow(at: Date, timeZone?: string): string {
  const p = zonedParts(at, timeZone)
  return `${p.date} ${p.weekday} ${p.time}（${p.zone}）`
}

/** 同一天只给时刻；今年内给「月-日 时刻」；跨年才带年份。 */
export function formatClock(at: Date, now: Date, timeZone?: string): string {
  const a = zonedParts(at, timeZone)
  const n = zonedParts(now, timeZone)
  if (a.date === n.date) return a.time
  if (a.date.slice(0, 4) === n.date.slice(0, 4)) return `${a.date.slice(5)} ${a.time}`
  return `${a.date} ${a.time}`
}

export function formatDuration(ms: number): string {
  const minutes = Math.floor(Math.abs(ms) / MINUTE_MS)
  if (minutes < 1) return '不到 1 分钟'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  return [
    days ? `${days} 天` : '',
    hours ? `${hours}小时` : '',
    !days && rest ? `${rest} 分钟` : '',
  ].filter(Boolean).join(' ')
}

export function formatAgo(at: string, now: Date): string {
  const time = Date.parse(at)
  if (Number.isNaN(time)) return ''
  const ms = now.getTime() - time
  return ms < MINUTE_MS ? '刚刚' : `${formatDuration(ms)}前`
}

/** 解析「本地无时区」或「带时区 ISO」两种时间；其余一律返回 undefined。 */
export function parseLocalMinute(text: string): Date | undefined {
  const value = text.trim()
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value)
  if (local) {
    const [year, month, day, hour, minute] = local.slice(1).map(Number) as [number, number, number, number, number]
    const date = new Date(year, month - 1, day, hour, minute)
    if (
      date.getFullYear() !== year
      || date.getMonth() !== month - 1
      || date.getDate() !== day
      || date.getHours() !== hour
    ) {
      return undefined
    }
    return date
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

/** 每轮请求末尾附带的运行环境：称呼与今天日期，不进历史，也不打断提示缓存。 */
export function runtimeContextBlock(input: { userName?: string; now: Date; timeZone?: string }): string {
  const name = input.userName?.replace(/\s+/g, ' ').trim().slice(0, 60)
  return [
    '## 运行环境',
    `用户称呼：${name || '用户'}`,
    `今天：${formatDay(input.now, input.timeZone)}。需要精确到分钟时，以任务板或工具返回的「现在」为准。`,
  ].join('\n')
}
