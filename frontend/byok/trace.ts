import type { ModelMessage, TextStreamPart, ToolSet } from 'ai'
import type { AskAIProblem } from './text'

/**
 * What an answer did, given to the host once it has ended (the `onAnswer` option): for logging,
 * analytics or tracing (OpenTelemetry, Phoenix, a database). Plain JSON. It holds what the
 * conversation holds, tool inputs and outputs included, and never the provider's key or an MCP
 * server's headers; images and files appear as their media type only.
 */
export interface AnswerTrace {
  /** The conversation the answer is in (`Conversation.id`). */
  conversationId: string
  /** The provider preset's id, and the model as the provider named it in its first step's response (none if no step finished). */
  provider: string
  model?: string
  /** The system prompt the answer began with. */
  system: string
  /** What the model was given: the conversation so far, the question last. */
  input: TraceMessage[]
  /** Each model call, in order, the one cut short included. */
  steps: TraceStep[]
  /** How it ended. */
  outcome: AnswerOutcome
  /** When it began and ended, in milliseconds since the epoch. */
  startedAt: number
  endedAt: number
}

/**
 * How an answer ended: answered; stopped short or failed, for the reasons `error` gives
 * (AskAIProblem: `length`, `steps`, `empty`, `connectionLost`, `failed`); or cancelled by the user.
 */
export type AnswerOutcome = 'answered' | 'cancelled' | Extract<AskAIProblem, { reason: 'length' | 'steps' | 'empty' | 'connectionLost' | 'failed' }>['reason']

/** One model call: what it wrote, the tools it called with what they returned, and what it cost. */
export interface TraceStep {
  startedAt: number
  endedAt: number
  /** Whether it had to answer without tools: its last step, or the tool budget was spent (`maxSteps`, `maxToolCalls`). */
  answering: boolean
  text: string
  /** The model's reasoning, where the provider gives it. */
  reasoning?: string
  toolCalls: TraceToolCall[]
  /** Token counts, as the provider reported them. */
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number }
  /** The AI SDK's finish reason (`stop`, `tool-calls`, `length`…); none for a step cut short. */
  finishReason?: string
}

export interface TraceToolCall {
  id: string
  name: string
  input: unknown
  /** What it returned, or why it failed: neither if the answer ended first. */
  output?: unknown
  error?: string
  startedAt: number
  endedAt?: number
}

/** A model message, as plain JSON. */
export interface TraceMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: TracePart[]
}

export type TracePart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'image' | 'file'; mediaType?: string }
  | { type: 'tool-call'; id: string; name: string; input: unknown }
  | { type: 'tool-result'; id: string; name: string; output: unknown }
  /** A part of a kind the trace doesn't spell out (an approval, say), by its type. */
  | { type: 'other'; partType: string }

type ModelPart = Exclude<ModelMessage['content'], string>[number]

function tracePart(part: ModelPart): TracePart {
  switch (part.type) {
    case 'text': return { type: 'text', text: part.text }
    case 'reasoning': return { type: 'reasoning', text: part.text }
    case 'image': return { type: 'image', ...(part.mediaType && { mediaType: part.mediaType }) }
    case 'file': return { type: 'file', mediaType: part.mediaType }
    case 'tool-call': return { type: 'tool-call', id: part.toolCallId, name: part.toolName, input: part.input }
    // A result as the model reads it: its value, whatever kind of output carries it.
    case 'tool-result': return { type: 'tool-result', id: part.toolCallId, name: part.toolName, output: 'value' in part.output ? part.output.value : part.output }
    default: return { type: 'other', partType: part.type }
  }
}

/** Model messages as plain JSON: images and files by their media type. */
export const traceMessages = (messages: readonly ModelMessage[]): TraceMessage[] => messages.map(message => ({
  role: message.role,
  content: typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content.map(tracePart),
}))

/**
 * Records an answer as it runs, from the AI SDK's stream (`fullStream`), for its trace: each step
 * as it starts and finishes, its text, and its tool calls as they are made and return.
 */
export function traceRecorder(start: Pick<AnswerTrace, 'provider' | 'system'>) {
  const startedAt = Date.now()
  let input: TraceMessage[] = []
  const steps: TraceStep[] = []
  let current: TraceStep | undefined
  let answering = false
  let model: string | undefined
  return {
    /** What the model is given: the conversation so far (once its tools and images are ready). */
    given(messages: readonly ModelMessage[]) { input = traceMessages(messages) },
    /** The next step must answer without tools. */
    answerNext() { answering = true },
    /** Takes in one event of a run's stream. */
    record(event: TextStreamPart<ToolSet>) {
      const now = Date.now()
      if (event.type === 'start-step') {
        current = { startedAt: now, endedAt: now, answering, text: '', toolCalls: [] }
        answering = false
      } else if (!current) {
        return
      } else if (event.type === 'text-delta') {
        current.text += event.text
      } else if (event.type === 'reasoning-delta') {
        current.reasoning = (current.reasoning ?? '') + event.text
      } else if (event.type === 'tool-call') {
        current.toolCalls.push({ id: event.toolCallId, name: event.toolName, input: event.input, startedAt: now })
      } else if (event.type === 'tool-result' || event.type === 'tool-error') {
        const call = current.toolCalls.find(each => each.id === event.toolCallId)
        if (!call) return
        call.endedAt = now
        if (event.type === 'tool-result') call.output = event.output
        else call.error = String(event.error)
      } else if (event.type === 'finish-step') {
        const { inputTokens, outputTokens, inputTokenDetails, outputTokenDetails } = event.usage
        const usage = Object.fromEntries(Object.entries({
          inputTokens, outputTokens, cachedInputTokens: inputTokenDetails.cacheReadTokens, reasoningTokens: outputTokenDetails.reasoningTokens,
        }).filter(([, count]) => count !== undefined))
        steps.push({ ...current, endedAt: now, finishReason: event.finishReason, ...(Object.keys(usage).length > 0 && { usage }) })
        model ??= event.response.modelId
        current = undefined
      }
    },
    /** The trace, as the answer ends `outcome`: a step cut short is the last, without a finish reason. */
    finish(outcome: AnswerOutcome): Omit<AnswerTrace, 'conversationId'> {
      const endedAt = Date.now()
      if (current) steps.push({ ...current, endedAt })
      current = undefined
      return { ...start, ...(model && { model }), input, steps, outcome, startedAt, endedAt }
    },
  }
}
