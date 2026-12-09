import { describe, expect, it } from 'bun:test'
import { fitChangePath } from './turn-change-path'

const measure = (text: string): number => [...text].length

describe('轮末改动卡的路径显示', () => {
  it('空间足够时显示完整的相对路径', () => {
    const path = 'docs/guide/intro.md'
    expect(fitChangePath(path, measure(path), measure)).toBe(path)
  })

  it('空间不足时从中间截断，保留路径的开头和文件扩展名', () => {
    const compact = fitChangePath('content/cn/contribution/writing_docs.md', 14, measure)
    expect(compact).toBe('content/…cs.md')
    expect(measure(compact)).toBeLessThanOrEqual(14)
  })

  it('窄到无法同时显示路径两端时只显示省略号', () => {
    expect(fitChangePath('docs/intro.md', 2, measure)).toBe('…')
  })

  it('窗口缩到没有可用宽度时不尝试重排文本', () => {
    expect(fitChangePath('intro.md', 0, measure)).toBe('intro.md')
  })

  it('截断时不会拆开 Unicode 扩展字符', () => {
    const compact = fitChangePath('𠮷文档/路径/指南.md', 5, measure)
    expect(compact).toBe('𠮷文…md')
  })
})
