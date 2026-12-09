/** 以约 6:4 的比例保留路径首尾，与商业版窄栏展示一致。 */
export function fitChangePath(path: string, width: number, measure: (value: string) => number): string {
  if (!path || width <= 0 || measure(path) <= width) return path

  const chars = Array.from(path)
  let low = 2
  let high = chars.length - 1
  let best = '…'
  while (low <= high) {
    const visible = Math.floor((low + high) / 2)
    const head = Math.round(visible * 0.6)
    const tail = chars.slice(chars.length - (visible - head)).join('')
    const candidate = `${chars.slice(0, head).join('')}…${tail.replace(/^\./, '')}`
    if (measure(candidate) <= width) {
      best = candidate
      low = visible + 1
    } else {
      high = visible - 1
    }
  }
  return best
}
