import { describe, expect, test } from 'bun:test'
import { materialIconTheme } from '@/assets/material-icon-theme'
import { resolveMaterialIconName, resolveMaterialIconPath } from './file-icon-theme'

describe('文件图标解析', () => {
  test('命中文件名映射', () => {
    expect(resolveMaterialIconName(materialIconTheme, 'AGENTS.md', false)).toBe('agent')
    expect(resolveMaterialIconName(materialIconTheme, 'README.md', false)).toBe('readme')
  })

  test('未命中文件名时按扩展名回退', () => {
    expect(resolveMaterialIconName(materialIconTheme, 'index.ts', false)).toBe('typescript')
    expect(resolveMaterialIconName(materialIconTheme, 'Panel.TSX', false)).toBe('react_ts')
  })

  test('未知扩展名落到默认文件图标', () => {
    expect(resolveMaterialIconName(materialIconTheme, 'unknown.zzz', false)).toBe(materialIconTheme.file)
  })

  test('目录按名称与展开态解析', () => {
    expect(resolveMaterialIconName(materialIconTheme, '.context', true)).toBe('folder-context')
    expect(resolveMaterialIconName(materialIconTheme, '.context', true, true)).toBe('folder-context-open')
    expect(resolveMaterialIconName(materialIconTheme, 'src', true)).toBe('folder-src')
    expect(resolveMaterialIconName(materialIconTheme, 'my-custom-dir', true)).toBe(materialIconTheme.folder)
  })

  test('浅色主题使用 light 变体', () => {
    const lightExt = Object.entries(materialIconTheme.light?.fileExtensions ?? {})[0]
    expect(lightExt).toBeDefined()
    const [extension, iconName] = lightExt!
    expect(resolveMaterialIconName(materialIconTheme, `sample.${extension}`, false, false, 'light')).toBe(iconName)
  })

  test('图标定义都有可用资源路径', () => {
    expect(resolveMaterialIconPath(materialIconTheme, 'agent')).toBe('material-icons/agent.svg')
    expect(resolveMaterialIconPath(materialIconTheme, '不存在的图标')).toBe('material-icons/file.svg')
  })
})
