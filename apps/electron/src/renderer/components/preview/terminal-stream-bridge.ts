/**
 * 终端只读预览的数据桥。
 *
 * 预览卡和 Terminal Tab 的区别在于：预览卡是「后挂上来的观察者」。它挂载时
 * PTY 早已在跑，屏幕内容在快照里，而快照是异步取的——这段空窗里实时输出
 * 会照常推送过来。直接边收边写会让输出错位：实时流的开头部分写进去、快照
 * 随后又整屏覆盖，用户看到的是「先闪一段新内容，再跳回旧画面，然后从中间接上」。
 *
 * 所以这里按「先快照、后实时」两段式：快照写入完成之前只缓冲不落屏，
 * 写入完成的回调里才把缓冲按 sequence 补发，并把之前收到的退出事件补写出去。
 */

import type { TerminalExitEvent, TerminalOutputEvent } from '@proma/shared'

export interface AttachTerminalStreamOptions {
  terminalId: string
  /** xterm 实例或任何有 write 方法的接收端。 */
  sink: { write: (data: string, callback?: () => void) => void }
  /** 退出时回调，用于显示「无法读取终端」。 */
  onUnavailable?: () => void
  /** 首屏快照写入完成（含补发缓冲）后回调。 */
  onReady?: () => void
}

/** 终端退出提示：与 Terminal Tab 里保持一致，灰字单独一行。 */
function formatExitNotice(exitCode: number): string {
  return `\r\n\x1B[90m终端已退出（${exitCode}）\x1B[0m\r\n`
}

/**
 * 把某个终端的输出接到 sink 上，返回 detach。
 *
 * 只读：不 ack、不写 PTY、不 resize。预览不是这条终端的拥有者，
 * 任何「按预览尺寸调整行列」都会把用户正在用的真实终端重排掉。
 */
export function attachTerminalStream(options: AttachTerminalStreamOptions): () => void {
  const { terminalId, sink, onUnavailable, onReady } = options
  const api = window.electronAPI

  let destroyed = false
  /** 快照尚未写入完成：此时实时输出只能进 pending，绝不能直接落屏。 */
  let buffering = true
  /** 已落屏的最大 sequence，用于丢弃重复投递（IPC 重放、快照与实时流交叠）。 */
  let lastSequence = 0
  /** 快照到达前就收到的退出事件，等快照落屏后再补。 */
  let bufferedExit: TerminalExitEvent | null = null
  const pending: TerminalOutputEvent[] = []

  const writeExit = (event: TerminalExitEvent): void => {
    sink.write(formatExitNotice(event.exitCode))
  }

  const renderOutput = (event: TerminalOutputEvent): void => {
    if (event.sequence <= lastSequence) return
    lastSequence = event.sequence
    sink.write(event.data)
  }

  const disposeOutput = api.onTerminalOutput((event) => {
    if (destroyed || event.terminalId !== terminalId) return
    if (buffering) {
      pending.push(event)
      return
    }
    renderOutput(event)
    // 实时输出能到达就说明终端可读：把「无法读取终端」的提示撤掉。
    // 状态值相同时 React 会跳过渲染，这里不必自己去重。
    onReady?.()
  })

  const disposeExit = api.onTerminalExit((event) => {
    if (destroyed || event.terminalId !== terminalId) return
    if (buffering) {
      bufferedExit = event
      return
    }
    writeExit(event)
  })

  void api
    .getTerminalSnapshot(terminalId)
    .then((snapshot) => {
      if (destroyed) return
      // 先记下快照末尾的 sequence：缓冲里那些「快照已经包含」的事件会在补发时被去重丢掉，
      // 否则同一段输出会写两遍。
      lastSequence = snapshot.sequence
      sink.write(snapshot.output, () => {
        if (destroyed) return
        buffering = false
        // 按 sequence 升序补发，保证缓冲区里的行序与 PTY 实际产生的顺序一致。
        pending.sort((left, right) => left.sequence - right.sequence).forEach(renderOutput)
        pending.length = 0
        if (bufferedExit) writeExit(bufferedExit)
        onReady?.()
      })
    })
    .catch(() => {
      if (destroyed) return
      // 快照都拿不到，这个终端对预览而言就是不可读的：清空缓冲，别让后续实时流
      // 在没有首屏的情况下从半截开始写。
      buffering = false
      pending.length = 0
      onUnavailable?.()
    })

  return () => {
    // detach 必须幂等：StrictMode 会重复卸载、卡片退出动画期间也可能再次触发。
    if (destroyed) return
    destroyed = true
    pending.length = 0
    bufferedExit = null
    disposeOutput()
    disposeExit()
  }
}
