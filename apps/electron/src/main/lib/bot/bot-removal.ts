/**
 * 删除 Bot 的编排
 *
 * 删除要同时满足三件事：忙的时候不能删、删的时候没人能再用、删完不留残余。
 * 这里只做编排，存储与运行时的具体动作都由调用方注入，所以不依赖 Electron，
 * 测试可以直接换成假实现。
 *
 * 顺序很重要：
 * 1. 先查「正在忙」：对话轮次或任务还在跑，立刻拒绝并说明原因，不排队等它结束；
 * 2. 通过后进该 Bot 的串行队列执行，并在轮到时再查一次——排队的这一小段时间里
 *    可能又有一轮对话挤了进来；
 * 3. 先清磁盘与档案，成功后再清内存里的缓存、通知记录与定时器；
 *    磁盘清理中途失败时，档案还在，用户可以重试，而不是留下找不到的孤儿目录。
 */

/** 删除被拒绝时给用户看的原因。 */
export const BOT_DELETE_BUSY_MESSAGE = '这个 Bot 还有对话或任务在进行，请等它们结束或先停止任务后再删除。'
export const BOT_DELETE_REMOVING_MESSAGE = '这个 Bot 正在删除，请稍候。'

/**
 * 查忙闲的两个时机：submit 是提交时（队列里有对话轮次也算忙）；
 * queued 是已排到删除任务本身（队列必然非空，只看真正在跑的对话与任务）。
 */
export type BotBusyPhase = 'submit' | 'queued'

export interface BotRemovalHooks {
  /** 该 Bot 是否有进行中的对话轮次、运行中的任务或执行者。 */
  isBusy(ownerId: string, botId: string, phase: BotBusyPhase): boolean
  /** 在该 Bot 的串行队列里执行，保证不会和对话轮次交错。 */
  runExclusive<T>(key: string, task: () => Promise<T>): Promise<T>
  /** 确认 Bot 存在（不存在会抛错）。 */
  assertExists(ownerId: string, botId: string): void
  /** 清磁盘与档案；失败要抛错，档案保留以便重试。 */
  removeFromStore(ownerId: string, botId: string): Promise<void>
  /** 磁盘已清完：释放内存里的会话索引、通知记录、定时器、运行状态等。 */
  afterRemoved(ownerId: string, botId: string): void
}

export interface BotRemoval {
  remove(ownerId: string, botId: string): Promise<void>
  /** 是否正在删除：删除期间其他入口（发消息、翻页）应拒绝。 */
  isRemoving(ownerId: string, botId: string): boolean
}

export function createBotRemoval(hooks: BotRemovalHooks): BotRemoval {
  const removing = new Set<string>()
  const keyOf = (ownerId: string, botId: string): string => `${ownerId}:${botId}`

  return {
    isRemoving: (ownerId, botId) => removing.has(keyOf(ownerId, botId)),
    async remove(ownerId, botId) {
      const key = keyOf(ownerId, botId)
      if (removing.has(key)) throw new Error(BOT_DELETE_REMOVING_MESSAGE)
      hooks.assertExists(ownerId, botId)
      if (hooks.isBusy(ownerId, botId, 'submit')) throw new Error(BOT_DELETE_BUSY_MESSAGE)
      // 先占位再排队：排队期间其他删除请求会被拒绝，发消息等入口也据此拒绝。
      removing.add(key)
      try {
        await hooks.runExclusive(key, async () => {
          if (hooks.isBusy(ownerId, botId, 'queued')) throw new Error(BOT_DELETE_BUSY_MESSAGE)
          await hooks.removeFromStore(ownerId, botId)
          hooks.afterRemoved(ownerId, botId)
        })
      } finally {
        removing.delete(key)
      }
    },
  }
}
