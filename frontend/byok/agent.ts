import { APICallError, RetryError, streamText, stepCountIs, ToolChoiceViolationError, type ModelMessage, type ToolSet, type UserContent } from 'ai'
import { createMCPClient, type MCPClient } from '@ai-sdk/mcp'
import type { ChatModelAdapter, ThreadMessage, ThreadAssistantMessagePart } from '@assistant-ui/react'
import type { McpServerConfig, ProviderPreset, ProviderValues } from './types'
import type { AskAIProblem } from './text'
import type { ImageStore, Workspace } from './conversation-files'
import { isImageAttachment } from './images'
import type { ScriptRunner } from './script-runner'
import { WORKSPACE_ID, workspaceTools } from './workspace-tools'
import { isPageElementAttachment, PAGE_CONTEXT_ID, pageContextTools, pageElementsIn, pageElementsNote, type PageElementRegistry, type PageReaders } from './page-context'
import { traceRecorder, type AnswerOutcome, type AnswerTrace } from './trace'

/** Said in place of an image the model can't be given. */
export const IMAGE_NOTES = {
  unsupported: 'The user attached an image here, but this model does not accept images.',
  missing: 'The user attached an image here that is no longer stored in this browser.',
}

/**
 * Preserve interleaved calls/results, and repair calls interrupted before a result arrived. A user
 * message's images come from `images` when the model accepts them; otherwise a note says one was
 * there. Its page elements are listed after its text, as readable when `pageElements` is true.
 */
export async function toModelMessages(messages: readonly ThreadMessage[], options: { images?: { store: ImageStore; accepted: boolean }; pageElements?: boolean } = {}): Promise<ModelMessage[]> {
  const { images } = options
  const output: ModelMessage[] = []
  for (const message of messages) {
    if (message.role !== 'assistant') {
      const attachments = message.role === 'user' ? message.attachments : []
      const elements = attachments.filter(isPageElementAttachment)
      const text = [...message.content.flatMap(p => p.type === 'text' ? [p.text] : []), ...(elements.length ? [pageElementsNote(elements, options.pageElements === true)] : [])].join('\n')
      const attached = attachments.filter(isImageAttachment)
      if (message.role === 'system' || !attached.length) { output.push({ role: message.role, content: text }); continue }
      const content: Exclude<UserContent, string> = text ? [{ type: 'text', text }] : []
      for (const attachment of attached) {
        const image = images?.accepted ? await images.store.load(attachment.id).catch(() => undefined) : undefined
        if (image) content.push({ type: 'image', image: new Uint8Array(await image.arrayBuffer()), mediaType: attachment.contentType })
        else content.push({ type: 'text', text: images?.accepted ? IMAGE_NOTES.missing : IMAGE_NOTES.unsupported })
      }
      output.push({ role: 'user', content })
      continue
    }
    for (const part of message.content) {
      if (part.type === 'text') output.push({ role: 'assistant', content: part.text })
      if (part.type === 'tool-call') {
        output.push({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: part.toolCallId, toolName: part.toolName, input: part.args }] })
        // As the AI SDK gives a result to the model in the turn it ran: a string as it is, anything else as JSON.
        output.push({ role: 'tool', content: [{
          type: 'tool-result', toolCallId: part.toolCallId, toolName: part.toolName,
          output: { type: 'text', value: part.result === undefined ? 'Tool execution was interrupted. No result is available.' : typeof part.result === 'string' ? part.result : JSON.stringify(part.result) },
        }] })
      }
    }
  }
  return output
}

/** Added to the system prompt for the step that must answer: the tool budget is spent, or it is the last step. */
export const FINAL_STEP_INSTRUCTION = 'No more tool calls are available for this answer. Answer now from the results you have, and say briefly what you could not check.'

// fetch rejects with a TypeError when the network fails, in browsers and in Node.
const isNetworkFailure = (error: unknown) => error instanceof TypeError || (typeof navigator !== 'undefined' && navigator.onLine === false)

const SECRET_KEY_NAME = /key|token|secret|password|auth/i
const MAX_ERROR_DETAIL = 400

function collectSecrets(provider: ProviderPreset, values: ProviderValues): string[] {
  const passwordFields = new Set(provider.fields?.filter(field => field.type === 'password').map(field => field.name) ?? [])
  const secrets: string[] = []
  for (const [name, value] of Object.entries(values)) {
    const trimmed = value.trim()
    if (trimmed.length >= 6 && (passwordFields.has(name) || SECRET_KEY_NAME.test(name))) {
      secrets.push(trimmed)
    }
  }
  return secrets
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function nonGenericCode(value: unknown): string | undefined {
  const code = nonEmptyString(value)
  return code && code.toLowerCase() !== 'error' ? code : undefined
}

function sanitizeDetail(raw: string, secrets: readonly string[]): string | undefined {
  let text = raw.replace(/\s+/g, ' ').trim()
  if (!text || /^<!doctype\b|^<html\b/i.test(text)) return undefined
  for (const secret of secrets) {
    if (text.includes(secret)) text = text.split(secret).join('[redacted]')
  }
  // Defense-in-depth: scrub echoed bearer tokens, key query params, or common API key prefixes.
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/([?&](?:api_?key|key|token|access_token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(?:sk|pk|vk|rk|ak|ghp|gho|xoxb|xoxp)-[A-Za-z0-9._-]{8,}\b/g, '[redacted]')
  if (text.length > MAX_ERROR_DETAIL) text = `${text.slice(0, MAX_ERROR_DETAIL - 1).trimEnd()}…`
  return text || undefined
}

function extractStructuredError(body: unknown): { code?: string; detail?: string } {
  if (!body || typeof body !== 'object') return {}
  const record = body as Record<string, unknown>
  const nested = record.error && typeof record.error === 'object' ? (record.error as Record<string, unknown>) : undefined
  const extra = record.extra_fields && typeof record.extra_fields === 'object' ? (record.extra_fields as Record<string, unknown>) : undefined
  const code = nonGenericCode(nested?.code)
    ?? nonGenericCode(record.type)
    ?? nonGenericCode(nested?.type)
    ?? nonGenericCode(record.code)
    ?? nonGenericCode(extra?.error_type)
  const detail = nonEmptyString(nested?.message)
    ?? nonEmptyString(record.message)
    ?? nonEmptyString(record.error)
  return { ...(code && { code }), ...(detail && { detail }) }
}

/**
 * Extracts only safe, credential-redacted provider error metadata (`status`, `code`, `detail`)
 * from structured HTTP/stream API failures. Arbitrary Error instances (which may include request
 * headers, URLs with query keys, or internal stack details) yield `{}`.
 */
function extractProviderFailure(
  error: unknown,
  provider: ProviderPreset,
  values: ProviderValues,
): { status?: number; code?: string; detail?: string } {
  const unwrapped = RetryError.isInstance(error) ? error.lastError : error
  const secrets = collectSecrets(provider, values)
  if (APICallError.isInstance(unwrapped)) {
    const status = typeof unwrapped.statusCode === 'number' && Number.isFinite(unwrapped.statusCode)
      ? unwrapped.statusCode
      : undefined
    let parsed: unknown = unwrapped.data
    if (typeof unwrapped.responseBody === 'string' && unwrapped.responseBody.trim()) {
      try { parsed = JSON.parse(unwrapped.responseBody) } catch { /* fall back to unwrapped.data */ }
    }
    const structured = extractStructuredError(parsed)
    const rawDetail = structured.detail ?? nonEmptyString(unwrapped.message)
    const detail = rawDetail ? sanitizeDetail(rawDetail, secrets) : undefined
    return {
      ...(status !== undefined && { status }),
      ...(structured.code && { code: structured.code }),
      ...(detail && { detail }),
    }
  }
  // Mid-stream SSE provider error objects (plain records, never arbitrary Error instances).
  if (unwrapped && typeof unwrapped === 'object' && !(unwrapped instanceof Error)) {
    const structured = extractStructuredError(unwrapped)
    const detail = structured.detail ? sanitizeDetail(structured.detail, secrets) : undefined
    return {
      ...(structured.code && { code: structured.code }),
      ...(detail && { detail }),
    }
  }
  return {}
}

function lastToolCall(content: ThreadAssistantMessagePart[]) {
  for (let i = content.length - 1; i >= 0; i--) if (content[i].type === 'tool-call') return i
  return -1
}

export function createBrowserAdapter(options: {
  provider: ProviderPreset; values: ProviderValues; servers: McpServerConfig[]
  // The page's tools, read when a run starts and again by each call, so a call runs the latest definition.
  clientTools?: () => ToolSet
  // The open conversation's files and how scripts run over them: adds the workspace tools.
  workspace?: { open: () => Workspace; run: ScriptRunner }
  // The open conversation's images, which go to the model if its provider accepts images.
  images?: ImageStore
  // The elements the user picked from the page: adds the page context tool, which reads them.
  pageElements?: PageElementRegistry
  // The host's readers for page sources, read when a read starts, so it uses the latest.
  pageReaders?: () => PageReaders
  systemPrompt: string; maxSteps: number; maxOutputTokens?: number; maxToolCalls?: number
  // Called with undefined when a run starts, then with why it stopped short or failed, if it did,
  // and the id of the answer (assistant message) it is about.
  onError: (problem: AskAIProblem | undefined, answer?: string) => void
  // Called once the run has ended, however it ended, with what it did (trace.ts). Its errors don't reach the run.
  onAnswer?: (trace: Omit<AnswerTrace, 'conversationId'>) => void
}): ChatModelAdapter {
  return {
    async *run({ messages, abortSignal, unstable_assistantMessageId: answer }) {
      options.onError(undefined)
      const trace = traceRecorder({ provider: options.provider.id, system: options.systemPrompt })
      let outcome: AnswerOutcome = 'answered'
      const clients: MCPClient[] = []
      const content: ThreadAssistantMessagePart[] = []
      const close = () => { for (const client of clients) void client.close().catch(() => {}) }
      abortSignal.addEventListener('abort', close, { once: true })
      try {
        abortSignal.throwIfAborted()
        const tools: ToolSet = {}
        // Client tool names cannot contain '__', so they never collide with MCP tools.
        for (const [name, tool] of Object.entries(options.clientTools?.() ?? {})) {
          if (!/^[a-zA-Z0-9_-]+$/.test(name) || name.includes('__')) throw new Error('Client tool names must contain only letters, numbers, underscores or hyphens, and no "__".')
          tools[name] = { ...tool, execute: async (input: unknown, callOptions: never) => {
            const current = options.clientTools?.()[name]?.execute
            if (!current) throw new Error(`The page no longer offers ${name}.`)
            return current(input as never, callOptions)
          } } as typeof tool
        }
        const mcpTools = new Set<string>()
        for (const server of options.servers) {
          abortSignal.throwIfAborted()
          if (!/^[a-zA-Z0-9_-]+$/.test(server.id)) throw new Error('MCP IDs must contain only letters, numbers, underscores or hyphens.')
          if (options.workspace && server.id === WORKSPACE_ID) throw new Error(`The MCP id "${WORKSPACE_ID}" is taken by the workspace tools.`)
          if (options.pageElements && server.id === PAGE_CONTEXT_ID) throw new Error(`The MCP id "${PAGE_CONTEXT_ID}" is taken by the page context tools.`)
          let discovered: Awaited<ReturnType<MCPClient['tools']>>
          try {
            const client = await createMCPClient({ transport: {
              type: 'http', url: new URL(server.url, window.location.href).href,
              fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.any([abortSignal, AbortSignal.timeout(60_000), ...(init?.signal ? [init.signal] : [])]) }),
              headers: typeof server.headers === 'function' ? await server.headers(options.values) : server.headers,
            } })
            clients.push(client)
            abortSignal.throwIfAborted()
            discovered = await client.tools()
          } catch (error) {
            // An optional server out of reach is left out of this answer, which goes on without it.
            if (!server.optional || abortSignal.aborted) throw error
            continue
          }
          for (const [name, tool] of Object.entries(discovered)) {
            const key = server.prefixTools === false ? name : server.id + '__' + name
            if (tools[key]) throw new Error('Duplicate MCP tool: ' + key)
            tools[key] = tool
            mcpTools.add(key)
          }
        }
        if (options.workspace) {
          const { open, run } = options.workspace
          let workspace: Workspace | undefined
          Object.assign(tools, workspaceTools({ workspace: () => workspace ??= open(), run, tools: () => tools, isMcp: name => mcpTools.has(name) }))
        }
        if (options.pageElements) {
          Object.assign(tools, pageContextTools({
            registry: options.pageElements, elements: pageElementsIn(messages), tools: () => tools, isMcp: name => mcpTools.has(name), readers: options.pageReaders,
            canSave: options.workspace !== undefined,
          }))
        }
        const model = options.provider.createModel(options.values)
        const history = await toModelMessages(messages, {
          images: options.images && { store: options.images, accepted: options.provider.acceptsImages === true },
          pageElements: options.pageElements !== undefined,
        })
        trace.given(history)
        const finalInstructions = [options.systemPrompt, FINAL_STEP_INSTRUCTION].filter(Boolean).join('\n\n')
        // Streams one run into content; returns how it ended.
        const pump = async function* (result: ReturnType<typeof streamText>) {
          for await (const event of result.fullStream) {
            trace.record(event)
            // A model that calls tools on the answering step anyway has run out of steps.
            if (event.type === 'error' && ToolChoiceViolationError.isInstance(event.error)) return 'tool-calls'
            if (event.type === 'error') throw event.error
            if (event.type === 'finish') return event.finishReason
            if (event.type === 'text-delta') {
              const last = content.at(-1)
              if (last?.type === 'text') content[content.length - 1] = { type: 'text', text: last.text + event.text }
              else content.push({ type: 'text', text: event.text })
            } else if (event.type === 'tool-call') {
              content.push({ type: 'tool-call', toolCallId: event.toolCallId, toolName: event.toolName,
                args: event.input as Record<string, never>, argsText: JSON.stringify(event.input) })
            } else if (event.type === 'tool-result' || event.type === 'tool-error') {
              const index = content.findIndex(p => p.type === 'tool-call' && p.toolCallId === event.toolCallId)
              const part = content[index]
              if (part?.type === 'tool-call') content[index] = { ...part,
                result: event.type === 'tool-result' ? event.output : { error: String(event.error) },
                isError: event.type === 'tool-error' }
            }
            yield { content: [...content] }
          }
          return undefined
        }
        // Text written before the last tool call is not the answer.
        const answered = () => content.slice(lastToolCall(content) + 1).some(p => p.type === 'text' && p.text.trim())
        const result = streamText({
          model, system: options.systemPrompt, messages: history, tools,
          stopWhen: stepCountIs(options.maxSteps), abortSignal, maxRetries: 0, onError: () => {},
          // The last step, or the first after the tool budget is spent, answers instead of calling tools.
          prepareStep: ({ steps, stepNumber }) => {
            const calls = steps.reduce((total, step) => total + step.toolCalls.length, 0)
            const spent = options.maxToolCalls !== undefined && calls >= options.maxToolCalls
            if (!spent && stepNumber < options.maxSteps - 1) return undefined
            trace.answerNext()
            return { toolChoice: 'none', instructions: finalInstructions }
          },
          ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
        })
        let finish = yield* pump(result)
        // Models sometimes stop with nothing but whitespace. Ask once more, without tools,
        // with everything this run did so far.
        if (finish === 'stop' && !answered()) {
          // Each step's messages hold only that step; the empty last one is left out.
          const done = (await result.steps).slice(0, -1).flatMap(step => step.response.messages)
          trace.answerNext()
          finish = yield* pump(streamText({
            model, system: finalInstructions, messages: [...history, ...done, { role: 'user', content: FINAL_STEP_INSTRUCTION }],
            tools, toolChoice: 'none', abortSignal, maxRetries: 0, onError: () => {},
            ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
          }))
        }
        // How the answer ended: 'length' was cut off; 'tool-calls' means the step limit ended the loop.
        if (finish === 'length') outcome = 'length'
        else if (finish === 'tool-calls') outcome = 'steps'
        else if (!answered()) outcome = 'empty'
        if (outcome !== 'answered') options.onError({ reason: outcome }, answer)
      } catch (error) {
        if (!abortSignal.aborted) {
          // Raw provider errors are never attached or traced; only sanitized structured API error
          // details (status, code, redacted provider message) are surfaced in AskAIProblem.
          outcome = isNetworkFailure(error) ? 'connectionLost' : 'failed'
          options.onError(
            outcome === 'connectionLost'
              ? { reason: outcome }
              : { reason: outcome, mcp: options.servers.length > 0, ...extractProviderFailure(error, options.provider, options.values) },
            answer,
          )
          // eslint-disable-next-line preserve-caught-error
          throw new Error('Provider or MCP request failed.')
        }
      } finally {
        abortSignal.removeEventListener('abort', close)
        await Promise.allSettled(clients.map(client => client.close()))
        const { onAnswer } = options
        if (onAnswer) {
          const ended = trace.finish(abortSignal.aborted ? 'cancelled' : outcome)
          // After the run, and apart from it: a callback that throws or rejects is the host's to see, not the run's.
          void Promise.resolve().then(() => onAnswer(ended)).catch((error: unknown) => console.error(error))
        }
      }
    },
  }
}
