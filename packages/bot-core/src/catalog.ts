import {
  BOT_COLORS,
  BOT_SHAPES,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_SHAPE,
  type BotColor,
  type BotShape,
} from './identity'
import { BOT_LIMITS, isRecord, parseProfile } from './model'

/** 目录文件结构版本；读到更老的版本会写回新版。 */
const CATALOG_VERSION = 4
const LEGACY_VERSION = 3
const BOT_ID = /^bot_[0-9a-f]{8}$/
const SHORT_ID = /^[0-9a-f]{8}$/

export interface BotRecord {
  id: string
  name: string
  color: BotColor
  shape: BotShape
  createdAt: string
  description?: string
  instructions?: string
}

export interface BotCatalogFile {
  schemaVersion: number
  ownerId: string
  defaultBotInitialized: boolean
  bots: BotRecord[]
}

/** 目录的持久层：读整份文本，写整份文本。加密与原子写由调用方保证。 */
export interface BotCatalogStorage {
  read(ownerId: string): string | null
  write(ownerId: string, text: string): void
}

export interface BotCreateInput {
  name?: unknown
  color?: unknown
  shape?: unknown
}

export interface BotIdentityInput {
  name?: unknown
  color?: unknown
  shape?: unknown
}

export interface BotIdentity {
  name: string
  color: BotColor
  shape: BotShape
}

export interface BotCatalog {
  list(ownerId: string): BotRecord[]
  get(ownerId: string, botId: string): BotRecord
  create(ownerId: string, input: unknown): BotRecord
  ensureDefault(ownerId: string): BotRecord[]
  updateProfile(ownerId: string, botId: string, profile: unknown): BotRecord
  updateIdentity(ownerId: string, botId: string, identity: unknown): BotRecord
  /**
   * 删除一份档案。`defaultBotInitialized` 保持原值：删到空列表也不会在下次打开时重建默认 Bot。
   * 这里只管目录本身；会话、任务与资料库等磁盘数据由调用方清理。
   */
  remove(ownerId: string, botId: string): void
}

function fail(): never {
  throw new Error('Bot 目录与当前账号不匹配或格式已损坏，未覆盖已有数据。')
}

function isColor(value: unknown): value is BotColor {
  return BOT_COLORS.some((color) => color === value)
}

function isShape(value: unknown): value is BotShape {
  return BOT_SHAPES.some((shape) => shape === value)
}

function copy(bot: BotRecord): BotRecord {
  return {
    id: bot.id,
    name: bot.name,
    color: bot.color,
    shape: bot.shape,
    createdAt: bot.createdAt,
    ...(bot.description === undefined ? {} : { description: bot.description }),
    ...(bot.instructions === undefined ? {} : { instructions: bot.instructions }),
  }
}

function parseBot(raw: unknown): BotRecord {
  if (!isRecord(raw)) fail()
  const { id, name, color, shape, createdAt, description, instructions } = raw
  if (typeof id !== 'string' || !BOT_ID.test(id)) fail()
  if (typeof name !== 'string' || !name.trim() || name.length > BOT_LIMITS.name) fail()
  if (!isColor(color)) fail()
  if (typeof createdAt !== 'string' || !createdAt) fail()
  if (description !== undefined && (typeof description !== 'string' || description.length > BOT_LIMITS.description)) fail()
  if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > BOT_LIMITS.instructions)) fail()

  return copy({
    id,
    name,
    color,
    shape: isShape(shape) ? shape : DEFAULT_BOT_SHAPE,
    createdAt,
    ...(description === undefined ? {} : { description }),
    ...(instructions === undefined ? {} : { instructions }),
  })
}

/** 8 位十六进制短 ID；crypto 由调用方注入以便测试。 */
export function defaultShortId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 8)
}

export function createBotCatalog(
  storage: BotCatalogStorage,
  nextId: () => string = defaultShortId,
): BotCatalog {
  function save(catalog: BotCatalogFile): void {
    const text = `${JSON.stringify(
      {
        schemaVersion: CATALOG_VERSION,
        ownerId: catalog.ownerId,
        defaultBotInitialized: catalog.defaultBotInitialized,
        bots: catalog.bots.map(copy),
      },
      null,
      2,
    )}\n`
    storage.write(catalog.ownerId, text)
  }

  function load(ownerId: string): BotCatalogFile {
    const text = storage.read(ownerId)
    if (text === null) {
      return { schemaVersion: CATALOG_VERSION, ownerId, defaultBotInitialized: false, bots: [] }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      fail()
    }
    if (!isRecord(parsed)) fail()
    const version = parsed.schemaVersion
    if (version !== CATALOG_VERSION && version !== LEGACY_VERSION) fail()
    if (parsed.ownerId !== ownerId) fail()
    if (typeof parsed.defaultBotInitialized !== 'boolean' || !Array.isArray(parsed.bots)) fail()

    const bots = parsed.bots.map(parseBot)
    if (new Set(bots.map((bot) => bot.id)).size !== bots.length) fail()

    const catalog: BotCatalogFile = {
      schemaVersion: CATALOG_VERSION,
      ownerId,
      defaultBotInitialized: parsed.defaultBotInitialized,
      bots,
    }
    // 老版本读进来立刻按新结构写回，避免两个版本字段长期并存。
    if (version === LEGACY_VERSION) save(catalog)
    return catalog
  }

  function allocate(catalog: BotCatalogFile): string {
    const used = new Set(catalog.bots.map((bot) => bot.id.slice(4)))
    for (let attempt = 0; attempt < 32; attempt++) {
      const candidate = nextId()
      if (SHORT_ID.test(candidate) && !used.has(candidate)) return `bot_${candidate}`
    }
    throw new Error('短 ID 分配失败，请重试。')
  }

  function find(catalog: BotCatalogFile, botId: string): BotRecord {
    const bot = catalog.bots.find((item) => item.id === botId)
    if (!bot) throw new Error('当前账号下找不到这个 Bot。')
    return bot
  }

  function parseIdentity(input: unknown): BotIdentity {
    const candidate = isRecord(input) ? input : {}
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
    if (name.length > BOT_LIMITS.name) throw new Error(`请输入 1–${BOT_LIMITS.name} 字的名称。`)
    if (!isColor(candidate.color)) throw new Error('请选择有效的头像颜色。')
    if (!isShape(candidate.shape)) throw new Error('请选择有效的头像外形。')
    return { name: name || DEFAULT_BOT_NAME, color: candidate.color, shape: candidate.shape }
  }

  function add(catalog: BotCatalogFile, input: unknown): BotRecord {
    const candidate = isRecord(input) ? input : {}
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
    if (!name || name.length > BOT_LIMITS.name) throw new Error(`请输入 1–${BOT_LIMITS.name} 字的名称。`)
    if (!isColor(candidate.color)) throw new Error('请选择有效的头像颜色。')
    if (candidate.shape !== undefined && !isShape(candidate.shape)) throw new Error('请选择有效的头像外形。')

    const bot: BotRecord = {
      id: allocate(catalog),
      name,
      color: candidate.color,
      shape: candidate.shape ?? DEFAULT_BOT_SHAPE,
      createdAt: new Date().toISOString(),
    }
    catalog.bots.push(bot)
    return bot
  }

  return {
    list(ownerId: string): BotRecord[] {
      return load(ownerId).bots.map(copy)
    },
    get(ownerId: string, botId: string): BotRecord {
      return copy(find(load(ownerId), botId))
    },
    create(ownerId: string, input: unknown): BotRecord {
      const catalog = load(ownerId)
      const bot = add(catalog, input)
      save(catalog)
      return copy(bot)
    },
    /** 首次进入时的默认 Bot：只在「未初始化且列表为空」时创建一次，重复调用不写盘。 */
    ensureDefault(ownerId: string): BotRecord[] {
      const catalog = load(ownerId)
      if (catalog.defaultBotInitialized) return catalog.bots.map(copy)
      if (!catalog.bots.length) add(catalog, { name: 'Proma Bot', color: 'teal', shape: 'cloud' })
      catalog.defaultBotInitialized = true
      save(catalog)
      return catalog.bots.map(copy)
    },
    /** 整体覆盖职责与指令；不做版本比对，读改写由调用方的串行队列保证。 */
    updateProfile(ownerId: string, botId: string, profile: unknown): BotRecord {
      const parsed = parseProfile(profile)
      const catalog = load(ownerId)
      const bot = find(catalog, botId)
      bot.description = parsed.description
      bot.instructions = parsed.instructions
      save(catalog)
      return copy(bot)
    },
    remove(ownerId: string, botId: string): void {
      const catalog = load(ownerId)
      find(catalog, botId)
      catalog.bots = catalog.bots.filter((bot) => bot.id !== botId)
      save(catalog)
    },
    /** 只替换名称与头像；其他字段和对话历史不受影响。 */
    updateIdentity(ownerId: string, botId: string, identity: unknown): BotRecord {
      const parsed = parseIdentity(identity)
      const catalog = load(ownerId)
      const bot = find(catalog, botId)
      bot.name = parsed.name
      bot.color = parsed.color
      bot.shape = parsed.shape
      save(catalog)
      return copy(bot)
    },
  }
}

export { CATALOG_VERSION, BOT_ID }
