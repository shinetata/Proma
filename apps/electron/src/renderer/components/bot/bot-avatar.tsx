/**
 * Bot 头像
 *
 * 与商业版同一套画法：64×64 画布上铺一块实心色块，再叠两只圆角矩形眼睛。
 * 眼睛颜色按底色明暗切换（深色底用暖白，浅色底用墨绿），运行时加一层同色光晕，
 * 并让身体轻微浮动、眼睛周期性眨眼。
 */

import type { BotColor, BotShape } from '@proma/bot-core'

/** 色板与商业版一致。 */
const COLOR_FILL: Record<BotColor, string> = {
  teal: '#3fd6bd',
  violet: '#a27cf8',
  amber: '#ffb03f',
  blue: '#5cb3f5',
  coral: '#ff7f63',
  rose: '#f78fb3',
  pine: '#23806a',
  navy: '#3561b8',
  umber: '#9a5a38',
  graphite: '#4a5468',
}

/** 这几个底色偏深，眼睛改用暖白。 */
const DEEP_COLORS = new Set<BotColor>(['pine', 'navy', 'umber', 'graphite'])
const INK_LIGHT = '#fff7e4'
const INK_DARK = '#14201f'
/** 蘑菇的伞盖不用底色，固定米色，和商业版一致。 */
const MUSHROOM_CAP = '#efe3cb'
/** 煤球外形会在底色上压一层深灰，做出毛球的层次。 */
const SOOT_SHADE = '#20252d'

const SHAPE_PATH: Record<BotShape, string> = {
  cloud:
    'M13 30C9 17 21 9 31 15C41 4 54 13 53 25C68 34 57 52 45 51C39 61 25 58 21 52C4 56 0 36 13 30Z',
  wedge: 'M22 13Q32 -1 42 14L58 41Q65 55 50 56L15 57Q0 57 7 43Z',
  flower:
    'M31 11C39 1 53 8 52 20C66 24 62 40 53 44C55 58 40 63 32 55C20 65 8 55 11 45C-1 39 2 24 13 21C12 9 22 4 31 11Z',
  star:
    'M29 7Q32 1 35 7L42 22L57 24Q64 25 58 31L46 42L48 56Q49 62 43 59L32 52L18 59Q12 62 14 55L17 41L6 30Q1 25 8 24L23 22Z',
  popcorn:
    'M9 36C2 33 4 21 12 20C9 10 20 5 26 12C30 1 43 4 44 14C56 7 62 20 54 27C65 30 60 44 52 44C51 55 43 59 34 54C26 61 14 55 14 47C7 47 4 42 9 36Z',
  jellyfish:
    'M6 36C6 18 16 6 32 6S57 18 59 34Q60 39 55 40Q51 40 50 45L49 51Q48 59 44 56Q41 54 43 48Q45 40 40 40Q36 40 36 46L35 54Q34 62 29 58Q26 56 28 48Q30 40 25 40Q22 40 21 46Q19 56 15 54Q12 53 15 45Q17 39 12 40Q6 41 6 36Z',
  mushroom: 'M24 31Q31 26 40 31L44 49Q46 59 33 59Q18 60 20 51Z',
  shield:
    'M30 5Q32 4 34 5Q45 12 55 13Q57 13 57 16V29Q57 46 36 58Q32 61 28 58Q7 46 7 29V16Q7 13 9 13Q19 12 30 5Z',
  sailboat:
    'M5 41Q25 44 59 39L52 52Q50 57 43 57H19Q14 57 11 53Z M31 5Q33 2 34 6V38H8Q23 24 31 5Z M38 13L55 35L38 37Z',
  soot: 'M8 23L5 17L13 18L14 10L20 13L24 6L29 10L35 4L38 10L46 7L47 14L55 13L53 20L60 23L56 29L62 34L56 38L59 45L51 46L51 54L44 52L40 59L34 55L28 61L24 55L17 57L16 50L9 51L10 44L4 41L8 35L2 30L9 28Z',
}

/** 少数外形眼位不在正中，按商业版的偏移量挪一下。 */
const EYE_TRANSFORM: Partial<Record<BotShape, string>> = {
  mushroom: 'translate(7 19) scale(.78)',
  jellyfish: 'translate(0 -4)',
  sailboat: 'translate(8 25) scale(.75)',
}

function parseHex(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

function mixHex(from: string, to: string, ratio: number): string {
  const a = parseHex(from)
  const b = parseHex(to)
  return `#${a
    .map((channel, index) => Math.round(channel * ratio + (b[index] ?? 0) * (1 - ratio)).toString(16).padStart(2, '0'))
    .join('')}`
}

function resolveFill(shape: BotShape, color: BotColor): string {
  if (shape === 'soot') return mixHex(COLOR_FILL[color] ?? COLOR_FILL.graphite, SOOT_SHADE, 0.3)
  if (shape === 'mushroom') return MUSHROOM_CAP
  return COLOR_FILL[color] ?? COLOR_FILL.graphite
}

/** 蘑菇的伞盖单独一层，颜色仍用底色。 */
function resolveMushroomCap(color: BotColor): string {
  return COLOR_FILL[color] ?? COLOR_FILL.graphite
}

export interface BotAvatarProps {
  color: string
  shape: string
  size?: number
  /** 正在执行任务：加光晕并播放浮动动画。 */
  running?: boolean
  /** 强制关闭动画，用于静态展示。 */
  still?: boolean
  className?: string
}

export function BotAvatar({ color, shape, size = 40, running = false, still = false, className = '' }: BotAvatarProps): React.ReactElement {
  const safeColor = (color in COLOR_FILL ? color : 'teal') as BotColor
  const safeShape = (shape in SHAPE_PATH ? shape : 'cloud') as BotShape
  const animated = running && !still
  const cap = resolveMushroomCap(safeColor)
  const ink = DEEP_COLORS.has(safeColor) || safeShape === 'soot' ? INK_LIGHT : INK_DARK

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      data-bot-shape={safeShape}
      data-working={animated ? 'true' : undefined}
      className={`bot-avatar shrink-0 overflow-visible ${className}`}
      style={animated
        ? { filter: `drop-shadow(0 0 ${Math.max(3, Math.round(size * 0.16))}px ${COLOR_FILL[safeColor]})` }
        : undefined}
    >
      <g className={animated ? 'bot-avatar-body' : undefined}>
        <path d={SHAPE_PATH[safeShape]} fillRule="evenodd" fill={resolveFill(safeShape, safeColor)} />
        {safeShape === 'sailboat' && <path d="M38 13L55 35L38 37Z" fill="#fff" opacity="0.35" />}
        {safeShape === 'shield' && <path d="M32 10Q42 16 51 18V29Q50 43 32 54Z" fill="#000" opacity="0.09" />}
        {safeShape === 'mushroom' && (
          <>
            <path d="M4 31C7 17 22 5 32 5S56 17 60 30Q64 37 53 36Q32 33 11 37Q1 38 4 31Z" fill={cap} />
            <g fill="#fff" opacity="0.68">
              <ellipse cx="20" cy="23" rx="4" ry="3" />
              <circle cx="36" cy="15" r="3" />
              <circle cx="47" cy="25" r="2.5" />
            </g>
          </>
        )}
        {safeShape === 'popcorn' && (
          <path
            d="M14 21Q20 15 23 22M31 14Q38 10 40 17M43 43Q50 41 51 35"
            fill="none"
            stroke="#fff"
            strokeOpacity="0.52"
            strokeWidth="3.5"
            strokeLinecap="round"
          />
        )}
        <g transform={EYE_TRANSFORM[safeShape]}>
          <g className={animated ? 'bot-avatar-gaze' : undefined}>
            <g className={animated ? 'bot-avatar-eyes' : undefined} fill={ink}>
              <rect x="24" y="26" width="4.5" height="12" rx="2.25" />
              <rect x="36" y="26" width="4.5" height="12" rx="2.25" />
            </g>
          </g>
        </g>
      </g>
    </svg>
  )
}

export { COLOR_FILL as BOT_COLOR_FILL, SHAPE_PATH as BOT_SHAPE_PATH }
