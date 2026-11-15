import { describe, expect, test } from 'bun:test'
import { buildBrowserPreviewCaption, hasRenderableUrl } from '../browser-preview-caption'

describe('hasRenderableUrl', () => {
  test('空值与 about:blank 都视为没有可截内容', () => {
    expect(hasRenderableUrl(undefined)).toBe(false)
    expect(hasRenderableUrl('')).toBe(false)
    expect(hasRenderableUrl('about:blank')).toBe(false)
  })

  test('真实页面才算有内容', () => {
    expect(hasRenderableUrl('https://example.com')).toBe(true)
    // 其它 about: 页面（如 about:settings）也不是空白页
    expect(hasRenderableUrl('about:settings')).toBe(true)
  })
})

describe('buildBrowserPreviewCaption', () => {
  test('完成态不区分有没有 url', () => {
    expect(buildBrowserPreviewCaption('finished', true)).toEqual({ text: '浏览器已使用完毕', tone: 'done' })
    expect(buildBrowserPreviewCaption('finished', false)).toEqual({ text: '浏览器已使用完毕', tone: 'done' })
  })

  test('运行态按是否有页面分两句文案', () => {
    expect(buildBrowserPreviewCaption('running', true)).toEqual({
      text: 'Proma 正在安静地使用浏览器',
      tone: 'active',
    })
    expect(buildBrowserPreviewCaption('running', false)).toEqual({
      text: 'Proma 正在安静地打开网页…',
      tone: 'active',
    })
  })

  test('空闲态是可点击引导', () => {
    expect(buildBrowserPreviewCaption('idle', true)).toEqual({ text: '点击查看完整浏览器', tone: 'idle' })
    expect(buildBrowserPreviewCaption('idle', false)).toEqual({ text: '正在加载网页…', tone: 'idle' })
  })
})
