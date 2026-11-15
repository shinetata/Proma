/**
 * 浮层预览（浏览器 / 终端）共用的活动态折算。
 *
 * 预览卡要回答的问题只有一个：这个会话现在到底在干什么。
 * - idle：本轮还什么都没跑过，卡片只是「点开看看」的入口；
 * - running：同一轮 run 仍在进行（含后台任务等待态），卡片要实时跟；
 * - finished：这轮跑完了，完成徽章播完就该自动收起来。
 *
 * 这里刻意只做纯函数 + 一个极薄的 hook：两个预览卡的判定必须完全一致，
 * 否则同一个会话里浏览器卡已经收起、终端卡还挂着，看起来像卡死。
 */

import * as React from 'react'

/** 浏览器/终端预览能看到的「这个会话当前在做什么」的最小投影。 */
export interface PreviewActivityState {
  /** 本轮 run 开始的渲染层时间戳，用于识别是否同一次 run。 */
  startedAt?: number
  /** 主进程按 session 单调递增的 run 代际；避免 startedAt 同毫秒碰撞。 */
  runGeneration?: number
  running: boolean
  backgroundWaiting?: boolean
}

/**
 * 流状态。
 *
 * 除了 running/backgroundWaiting，还带上 startedAt/runGeneration：
 * 判定「快照里的 run 与当前流的 run 是否同一轮」需要两边都能拿到代际，
 * 只靠 startedAt 时同一毫秒内连开两轮会被误判成同一轮（徽章永远不消失）。
 */
export interface PreviewStreamState {
  running: boolean
  backgroundWaiting?: boolean
  startedAt?: number
  runGeneration?: number
}

export type PreviewPhase = 'idle' | 'running' | 'finished'

/** 正常完成后让完成徽章停留的时间。 */
export const PREVIEW_FINISHED_DISMISS_DELAY_MS = 900

/**
 * 把「活动快照 + 当前流状态」折算成预览阶段。
 * idle：还没跑过；running：同一 run 且仍在跑；finished：跑过了但这轮已结束。
 */
export function resolvePreviewPhase(
  activity: PreviewActivityState | undefined,
  stream: PreviewStreamState | undefined,
): PreviewPhase {
  // 没有任何 run 标记说明会话还没真正开始跑过：此时浮层只是入口，不该有完成态。
  if (!activity || (activity.startedAt == null && activity.runGeneration == null)) return 'idle'
  // 快照对应的会话已经不在流里了（切走、结束、被清理）：按完成处理，让卡片收起来。
  if (!stream) return 'finished'

  // runGeneration 优先：两边都有代际时它就是唯一可靠的同轮依据。
  const sameRun =
    activity.runGeneration != null && stream.runGeneration != null
      ? activity.runGeneration === stream.runGeneration
      : activity.startedAt != null && activity.startedAt === stream.startedAt

  // 不同 run：快照是上一轮留下的，这一轮还没轮到它，视为已完成。
  if (!sameRun) return 'finished'
  return stream.running || stream.backgroundWaiting ? 'running' : 'finished'
}

/** 完成徽章在某个阶段该做什么。 */
export type BadgeAction = 'none' | 'track' | 'animate' | 'retire'

/**
 * 徽章三态机的一步：
 * - track：running 且卡片可见，记下「这一轮我已跟到底」，等它结束后要播徽章；
 * - animate：finished 且仍在看，播 900ms 完成动画；
 * - retire：finished 但用户根本没在看（或者动画播完了），直接收掉，不打扰。
 */
export function resolveBadgeAction(phase: PreviewPhase, visible: boolean, tracked: boolean): BadgeAction {
  if (phase === 'running') return visible ? 'track' : 'none'
  if (phase !== 'finished') return 'none'
  return visible && tracked ? 'animate' : 'retire'
}

/**
 * 完成徽章的生命周期：running 时重置，finished 且仍可见时播 900ms 动画后回调 retire。
 * 返回值表示「现在应该显示完成徽章」。
 *
 * 用 `useLayoutEffect` 而不是 `useEffect`：徽章要与卡片的状态条同帧出现，
 * 否则会看到内容已经停了、徽章下一帧才跳出来。
 */
export function usePreviewCompletionBadge(
  phase: PreviewPhase,
  visible: boolean,
  onRetire: () => void,
): boolean {
  const [show, setShow] = React.useState(false)
  /** 这一轮是否一直在被观看。放 ref 里，因为它只影响判定，不该触发重渲染。 */
  const trackedRef = React.useRef(false)
  // 回调每轮渲染都是新函数，进依赖数组会让动画被反复打断，因此只经 ref 转交。
  const onRetireRef = React.useRef(onRetire)

  React.useLayoutEffect(() => {
    onRetireRef.current = onRetire
  }, [onRetire])

  React.useLayoutEffect(() => {
    // 新一轮开始：上一轮的徽章状态必须彻底清掉，否则会残留半个动画。
    if (phase === 'running') setShow(false)

    const action = resolveBadgeAction(phase, visible, trackedRef.current)
    if (action === 'track') trackedRef.current = true
    if (action === 'retire') {
      trackedRef.current = false
      onRetireRef.current()
    }
    // 只有真正播动画这一支才置可见并挂定时器。
    if (action !== 'animate') return

    trackedRef.current = false
    setShow(true)
    const timer = setTimeout(() => onRetireRef.current(), PREVIEW_FINISHED_DISMISS_DELAY_MS)
    return () => clearTimeout(timer)
    // onRetire 走 ref，不进依赖
  }, [phase, visible])

  return phase === 'finished' && visible && (show || trackedRef.current)
}
