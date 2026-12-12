/** 各处长度上限集中在这里，主进程校验与界面输入框共用同一份数字。 */
export const BOT_LIMITS = Object.freeze({
  name: 80,
  question: 500,
  minOptions: 2,
  maxOptions: 4,
  option: 100,
  answer: 2000,
  description: 500,
  instructions: 4000,
})

/** 模型用 ask_user 提给用户的问题：一句话 + 2～4 个选项。 */
export interface BotQuestion {
  question: string
  options: string[]
}

/** Bot 档案：职责（做什么）与指令（怎么做）。 */
export interface BotProfile {
  description: string
  instructions: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function exactKeys(obj: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(obj).length === keys.length && keys.every((k) => Object.hasOwn(obj, k))
}

function text(value: unknown, max: number, label: string): string {
  const s = typeof value === 'string' ? value.trim() : ''
  if (!s || s.length > max) throw new Error(`请将${label}填写为 1–${max} 个字符。`)
  return s
}

export function parseQuestion(value: unknown): BotQuestion {
  if (!isRecord(value) || !exactKeys(value, ['question', 'options'])) {
    throw new Error('模型未返回有效的问题。')
  }
  const options = value.options
  if (
    !Array.isArray(options)
    || options.length < BOT_LIMITS.minOptions
    || options.length > BOT_LIMITS.maxOptions
  ) {
    throw new Error('问题选项数量无效。')
  }
  const parsed = Array.from(options, (v) => text(v, BOT_LIMITS.option, '选项'))
  if (new Set(parsed).size !== parsed.length) throw new Error('问题包含重复选项。')
  return { question: text(value.question, BOT_LIMITS.question, '问题'), options: parsed }
}

export function parseProfile(value: unknown): BotProfile {
  if (!isRecord(value) || !exactKeys(value, ['description', 'instructions'])) {
    throw new Error('Bot 档案须包含职责与指令。')
  }
  return {
    description: text(value.description, BOT_LIMITS.description, '职责'),
    instructions: text(value.instructions, BOT_LIMITS.instructions, '指令'),
  }
}
