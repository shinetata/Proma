import { atom } from 'jotai'
import { atomFamily } from 'jotai-family'
import type { SteeringProjection } from '@/lib/agent-steering'

const EMPTY: SteeringProjection[] = []
const agentSteeringMessagesAtom = atom(new Map<string, SteeringProjection[]>())

/** 未消费的引导不进入正式消息列表，不触发上一轮的重新分组。 */
export const agentSteeringMessagesAtomFamily = atomFamily((sessionId: string) => atom(
  (get) => get(agentSteeringMessagesAtom).get(sessionId) ?? EMPTY,
  (get, set, update: (current: SteeringProjection[]) => SteeringProjection[]) => {
    const current = get(agentSteeringMessagesAtom)
    const previous = current.get(sessionId) ?? EMPTY
    const items = update(previous)
    if (items === previous) return
    const next = new Map(current)
    if (items.length) next.set(sessionId, items)
    else next.delete(sessionId)
    set(agentSteeringMessagesAtom, next)
  },
))
