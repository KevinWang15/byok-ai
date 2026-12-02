import { useAuiState } from '@assistant-ui/react'
import { useAskAI } from './context'
import type { AskAIProblem } from './text'

/** Inside a message: why this answer stopped short or failed, if it is the one the last problem is about. */
export function useAskAIMessageProblem(): AskAIProblem | undefined {
  const { error, errorAnswer } = useAskAI()
  const id = useAuiState(state => state.message.id)
  return error && errorAnswer === id ? error : undefined
}
