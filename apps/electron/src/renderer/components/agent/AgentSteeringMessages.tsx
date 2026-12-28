import { memo, useLayoutEffect, useRef, type ReactElement } from 'react'
import { useStickToBottomContext } from 'use-stick-to-bottom'
import { useAtomValue } from 'jotai'
import type { SDKUserMessage } from '@proma/shared'
import { agentSteeringMessagesAtomFamily } from '@/atoms/agent-steering'
import { buildQueuedMessageSendPayload, type AgentQueuedMessage } from '@/lib/agent-message-queue'
import type { SteeringStatus } from '@/lib/agent-steering'
import { buildQuotedSelectionBlock } from '@/lib/quoted-selection'
import { UserInputMessage } from './SDKMessageRenderer'

const STATUS_TEXT: Record<SteeringStatus, string> = {
  sending: '正在引导当前执行…',
  waiting: '将在当前步骤结束后应用',
  'not-applied': '本轮已结束，引导未应用',
  unconfirmed: '未能确认引导是否送达',
}

export const AgentSteeringMessages = memo(function AgentSteeringMessages({ sessionId, onRecover }: {
  sessionId: string
  onRecover?: (message: AgentQueuedMessage) => void
}): ReactElement | null {
  const messages = useAtomValue(agentSteeringMessagesAtomFamily(sessionId))
  const { isAtBottom, scrollToBottom } = useStickToBottomContext()
  const latestId = messages.at(-1)?.message.id
  const previous = useRef({ latestId, isAtBottom })
  useLayoutEffect(() => {
    const wasAtBottom = previous.current.isAtBottom
    const hasNewMessage = latestId != null && latestId !== previous.current.latestId
    previous.current = { latestId, isAtBottom }
    if (hasNewMessage && wasAtBottom) scrollToBottom('instant')
  }, [isAtBottom, latestId, scrollToBottom])
  if (!messages.length) return null
  return (
    <>
      {messages.map(({ message, status }) => {
        const quote = message.quotedSelection ? buildQuotedSelectionBlock(message.quotedSelection) : ''
        const { rawText } = buildQueuedMessageSendPayload(message, quote)
        const preview: SDKUserMessage & { _createdAt: number } = {
          type: 'user', uuid: message.id, parent_tool_use_id: null, _createdAt: message.createdAt,
          message: { content: [{ type: 'text', text: rawText }] },
        }
        return (
          <div key={message.id} className="w-full pb-1" data-steering-status={status}>
            <UserInputMessage
              message={preview}
              deliveryStatus={STATUS_TEXT[status]}
              onRecover={(status === 'not-applied' || status === 'unconfirmed') && onRecover ? () => onRecover(message) : undefined}
            />
          </div>
        )
      })}
    </>
  )
})
