/**
 * FileTypeIcon — 根据文件名/文件夹名渲染 material icon theme 图标
 *
 * 图标集与解析规则对齐商业版：public/material-icons 下的 SVG 资源 + assets/material-icon-theme.ts 映射表。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { resolvedThemeAtom } from '@/atoms/theme'
import { materialIconTheme } from '@/assets/material-icon-theme'
import { resolveMaterialIconName, resolveMaterialIconPath } from '@/lib/file-icon-theme'

interface FileTypeIconProps {
  /** 文件名或文件夹名（如 "index.ts"、"node_modules"） */
  name: string
  /** 是否为目录 */
  isDirectory: boolean
  /** 目录是否展开（仅目录有效） */
  isOpen?: boolean
  /** 图标尺寸（像素），默认 16 */
  size?: number
  /** 额外 className */
  className?: string
}

export const FileTypeIcon = React.memo(function FileTypeIcon({
  name,
  isDirectory,
  isOpen = false,
  size = 16,
  className,
}: FileTypeIconProps): React.ReactElement {
  const scheme = useAtomValue(resolvedThemeAtom)
  const iconName = resolveMaterialIconName(materialIconTheme, name, isDirectory, isOpen, scheme)
  const iconPath = resolveMaterialIconPath(materialIconTheme, iconName)

  return (
    <span
      className={className}
      style={{ width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
    >
      <img src={`./${iconPath}`} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
    </span>
  )
})
