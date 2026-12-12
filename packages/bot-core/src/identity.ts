/** Bot 头像可选颜色；与界面上的色板一一对应。 */
export const BOT_COLORS = [
  'amber',
  'coral',
  'rose',
  'violet',
  'blue',
  'teal',
  'pine',
  'navy',
  'umber',
  'graphite',
] as const

/** Bot 头像可选外形；界面用 SVG 轮廓渲染。 */
export const BOT_SHAPES = [
  'cloud',
  'wedge',
  'flower',
  'star',
  'popcorn',
  'jellyfish',
  'mushroom',
  'shield',
  'sailboat',
  'soot',
] as const

export type BotColor = (typeof BOT_COLORS)[number]
export type BotShape = (typeof BOT_SHAPES)[number]

export const DEFAULT_BOT_SHAPE: BotShape = 'cloud'
export const DEFAULT_BOT_NAME = 'Proma Bot'
