/** 每个会话键的串行队列：同一 Bot 的对话轮次与档案写入绝不交叉。 */
export interface TurnQueue {
  run<T>(key: string, task: () => Promise<T>): Promise<T>
  isBusy(key: string): boolean
}

export function createTurnQueue(): TurnQueue {
  const tails = new Map<string, Promise<void>>()

  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(key)
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = previous ? previous.then(() => gate) : gate
      tails.set(key, tail)

      const settle = (): void => {
        if (tails.get(key) === tail) tails.delete(key)
        release()
      }

      return (async () => {
        try {
          if (previous) await previous
          return await task()
        } finally {
          settle()
        }
      })()
    },
    isBusy(key: string): boolean {
      return tails.has(key)
    },
  }
}
