import { describe, expect, test } from 'bun:test'
import { BOT_DELETE_BUSY_MESSAGE, BOT_DELETE_REMOVING_MESSAGE, createBotRemoval, type BotBusyPhase, type BotRemovalHooks } from './bot-removal'

interface Harness {
  removal: ReturnType<typeof createBotRemoval>
  log: string[]
  state: { busy: Record<BotBusyPhase, boolean>, failStore: boolean, exists: boolean }
  /** 手动放行当前排队的串行任务，用来制造「删除等待对话轮次结束」的时序。 */
  gate: { release: () => void } | undefined
}

/** 等删除任务真正排到队首（gate 在微任务里才建立）再放行，并清掉 gate 以便下一次重新等。 */
async function release(h: Harness): Promise<void> {
  for (let tries = 0; !h.gate && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 0))
  if (!h.gate) throw new Error('删除任务没有排到队首')
  const { gate } = h
  h.gate = undefined
  gate.release()
}

function harness(options: { hold?: boolean } = {}): Harness {
  const log: string[] = []
  const state = { busy: { submit: false, queued: false }, failStore: false, exists: true }
  const h: Harness = { log, state, gate: undefined, removal: undefined as never }
  const queues = new Map<string, Promise<unknown>>()
  const hooks: BotRemovalHooks = {
    isBusy: (_owner, _bot, phase) => state.busy[phase],
    runExclusive: (key, task) => {
      const previous = queues.get(key) ?? Promise.resolve()
      const next = previous.then(async () => {
        if (options.hold) await new Promise<void>((resolve) => { h.gate = { release: resolve } })
        return task()
      })
      queues.set(key, next.catch(() => undefined))
      return next
    },
    assertExists: () => {
      if (!state.exists) throw new Error('当前账号下找不到这个 Bot。')
    },
    removeFromStore: async () => {
      log.push('store')
      if (state.failStore) throw new Error('本机文件未能清理完，请检查文件权限后重试。')
    },
    afterRemoved: () => { log.push('after') },
  }
  h.removal = createBotRemoval(hooks)
  return h
}

describe('删除 Bot 的编排', () => {
  test('Given Bot 空闲 When 删除 Then 先清磁盘与档案、再清内存状态', async () => {
    const h = harness()
    await h.removal.remove('local', 'bot_00000001')
    expect(h.log).toEqual(['store', 'after'])
    expect(h.removal.isRemoving('local', 'bot_00000001')).toBe(false)
  })

  test('Given 对话或任务正在进行 When 删除 Then 立刻拒绝并说明原因，不排队、什么都不动', async () => {
    const h = harness({ hold: true })
    h.state.busy.submit = true
    await expect(h.removal.remove('local', 'bot_00000001')).rejects.toThrow(BOT_DELETE_BUSY_MESSAGE)
    // 立刻拒绝：根本没有排进队列。
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.gate).toBeUndefined()
    expect(h.log).toEqual([])
    expect(h.removal.isRemoving('local', 'bot_00000001')).toBe(false)
    // 忙完以后可以再删。
    h.state.busy.submit = false
    const retry = h.removal.remove('local', 'bot_00000001')
    await release(h)
    await retry
    expect(h.log).toEqual(['store', 'after'])
  })

  test('Given 排队等待期间又有一轮对话开始 When 排到删除 Then 再查一次并拒绝，不清任何数据', async () => {
    const h = harness({ hold: true })
    // 先把结果收成值：不让一个还没人等的 rejected promise 悬在那里。
    const outcome = h.removal.remove('local', 'bot_00000001').then(() => 'resolved', (error: Error) => error.message)
    h.state.busy.queued = true
    await release(h)
    expect(await outcome).toBe(BOT_DELETE_BUSY_MESSAGE)
    expect(h.log).toEqual([])
    expect(h.removal.isRemoving('local', 'bot_00000001')).toBe(false)
  })

  test('Given 删除正在排队 When 再次删除同一个 Bot Then 拒绝重复删除', async () => {
    const h = harness({ hold: true })
    const first = h.removal.remove('local', 'bot_00000001')
    await expect(h.removal.remove('local', 'bot_00000001')).rejects.toThrow(BOT_DELETE_REMOVING_MESSAGE)
    expect(h.removal.isRemoving('local', 'bot_00000001')).toBe(true)
    // 别的 Bot 不受影响。
    expect(h.removal.isRemoving('local', 'bot_00000002')).toBe(false)
    await release(h)
    await first
  })

  test('Given 磁盘清理失败 When 删除 Then 不清内存状态、原因原样抛出，之后可以重试', async () => {
    const h = harness()
    h.state.failStore = true
    await expect(h.removal.remove('local', 'bot_00000001')).rejects.toThrow('本机文件未能清理完')
    expect(h.log).toEqual(['store'])
    expect(h.removal.isRemoving('local', 'bot_00000001')).toBe(false)
    h.state.failStore = false
    await h.removal.remove('local', 'bot_00000001')
    expect(h.log).toEqual(['store', 'store', 'after'])
  })

  test('Given Bot 不存在 When 删除 Then 直接报错且不占位', async () => {
    const h = harness()
    h.state.exists = false
    await expect(h.removal.remove('local', 'bot_00000001')).rejects.toThrow('找不到这个 Bot')
    expect(h.log).toEqual([])
    expect(h.removal.isRemoving('local', 'bot_00000001')).toBe(false)
  })
})
