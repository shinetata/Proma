/**
 * material-icon-theme 文件图标解析。
 *
 * 与商业版渲染层同一套规则：文件名优先、其次按扩展名逐级回退，目录按名称与展开态匹配；
 * 浅色主题下优先使用 light 变体。图标资源位于 public/material-icons，由 FileTypeIcon 渲染。
 */

/** light / highContrast 变体覆盖的映射表 */
interface MaterialIconThemeVariant {
  fileNames?: Record<string, string>
  fileExtensions?: Record<string, string>
  folderNames?: Record<string, string>
  folderNamesExpanded?: Record<string, string>
  languageIds?: Record<string, string>
  rootFolderNames?: Record<string, string>
  rootFolderNamesExpanded?: Record<string, string>
  rootFolder?: string
  rootFolderExpanded?: string
  file?: string
  folder?: string
  folderExpanded?: string
}

export interface MaterialIconTheme extends MaterialIconThemeVariant {
  iconDefinitions: Record<string, { iconPath: string }>
  fileNames: Record<string, string>
  fileExtensions: Record<string, string>
  folderNames: Record<string, string>
  folderNamesExpanded: Record<string, string>
  file: string
  folder: string
  folderExpanded: string
  light?: MaterialIconThemeVariant
  highContrast?: MaterialIconThemeVariant
  hidesExplorerArrows?: boolean
}

export type ColorScheme = 'light' | 'dark'

function lookup(map: Record<string, string> | undefined, key: string): string | undefined {
  if (!map || !Object.hasOwn(map, key)) return undefined
  return map[key]
}

/**
 * 解析文件或目录对应的图标定义名。
 *
 * @param theme material-icon-theme 数据
 * @param name 文件名、目录名或包含扩展名的路径
 * @param isDirectory 是否为目录
 * @param isOpen 目录是否展开
 * @param scheme 当前明暗主题
 */
export function resolveMaterialIconName(
  theme: MaterialIconTheme,
  name: string,
  isDirectory: boolean,
  isOpen: boolean = false,
  scheme: ColorScheme = 'dark',
): string {
  const key = name.toLowerCase()
  const light = scheme === 'light' ? theme.light : undefined

  if (isDirectory) {
    const namesKey = isOpen ? 'folderNamesExpanded' : 'folderNames'
    const folderKey = isOpen ? 'folderExpanded' : 'folder'
    return (
      lookup(light?.[namesKey], key) ??
      lookup(theme[namesKey], key) ??
      light?.[folderKey] ??
      theme[folderKey] ??
      'folder'
    )
  }

  const byName = lookup(light?.fileNames, key) ?? lookup(theme.fileNames, key)
  if (byName) return byName

  for (let index = key.indexOf('.'); index !== -1; index = key.indexOf('.', index + 1)) {
    const extension = key.slice(index + 1)
    const byExtension = lookup(light?.fileExtensions, extension) ?? lookup(theme.fileExtensions, extension)
    if (byExtension) return byExtension
  }

  return light?.file ?? theme.file ?? 'file'
}

/** 图标定义名对应的资源相对路径（相对 index.html） */
export function resolveMaterialIconPath(theme: MaterialIconTheme, iconName: string): string {
  return theme.iconDefinitions[iconName]?.iconPath ?? 'material-icons/file.svg'
}
