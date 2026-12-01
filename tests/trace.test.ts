import test from 'node:test'
import assert from 'node:assert/strict'
import { MockLanguageModelV4 } from 'ai/test'
import { simulateReadableStream, tool } from 'ai'
import { z } from 'zod'
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider'
import type { ChatModelRunOptions, ChatModelRunResult, ThreadMessage } from '@assistant-ui/react'
import { createBrowserAdapter } from '../frontend/byok/agent'
import { traceMessages, type AnswerTrace } from '../frontend/byok/trace'

// An answer's trace (the onAnswer option, trace.ts): what the model was given, each step with its
// text and tool calls, and how the answer ended, given once it has ended.

const usage = { inputTokens: { total: 12, noCache: 10, cacheRead: 2, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }
const stream = (chunks: LanguageModelV4StreamPart[]) => ({ stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) })
const finish = (unified: 'stop' | 'tool-calls' | 'length'): LanguageModelV4StreamPart => ({ type: 'finish', finishReason: { unified, raw: undefined }, usage })
const say = (text: string): LanguageModelV4StreamPart[] => [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: text }, { type: 'text-end', id: 't' }]
const user = { role: 'user', id: 'u', createdAt: new Date(), content: [{ type: 'text', text: 'Rename the draft to Spend' }], attachments: [], metadata: { custom: {} } } as ThreadMessage
const runOptions = (signal = new AbortController().signal): ChatModelRunOptions =>
  ({ messages: [user], abortSignal: signal, runConfig: {}, context: {} as ChatModelRunOptions['context'], unstable_getMessage: () => user })

/** Runs an answer to its end, and the trace onAnswer was given once it had ended. */
async function traced(model: MockLanguageModelV4, options: { maxSteps?: number; signal?: AbortSignal; rejects?: boolean } = {}) {
  const traces: Omit<AnswerTrace, 'conversationId'>[] = []
  const adapter = createBrowserAdapter({
    provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model }, values: { apiKey: 'secret-key-123' }, servers: [],
    clientTools: () => ({ set_title: tool({ description: 'Rename the draft', inputSchema: z.object({ title: z.string() }), execute: async () => ({ ok: true }) }) }),
    systemPrompt: 'Help.', maxSteps: options.maxSteps ?? 3, onError: () => {}, onAnswer: trace => traces.push(trace),
  })
  const run = async () => { for await (const _ of adapter.run(runOptions(options.signal)) as AsyncGenerator<ChatModelRunResult>) { void _ } }
  if (options.rejects) await assert.rejects(run)
  else await run()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(traces.length, 1, 'once')
  return traces[0]
}

test('an answer’s trace holds what the model was given, each step, its tool calls and how it ended', async () => {
  const model = new MockLanguageModelV4({ doStream: [
    stream([{ type: 'tool-call', toolCallId: 'c', toolName: 'set_title', input: '{"title":"Spend"}' }, finish('tool-calls')]),
    stream([...say('Renamed.'), finish('stop')]),
  ] })
  const trace = await traced(model)
  assert.equal(trace.outcome, 'answered')
  assert.deepEqual([trace.provider, trace.model, trace.system], ['test', 'mock-model-id', 'Help.'])
  assert.deepEqual(trace.input, [{ role: 'user', content: [{ type: 'text', text: 'Rename the draft to Spend' }] }])
  assert.equal(trace.steps.length, 2)
  const [calling, answering] = trace.steps
  assert.deepEqual(calling.toolCalls.map(({ name, input, output, error }) => ({ name, input, output, error })),
    [{ name: 'set_title', input: { title: 'Spend' }, output: { ok: true }, error: undefined }])
  assert.deepEqual([calling.finishReason, calling.answering, calling.text], ['tool-calls', false, ''])
  assert.deepEqual([answering.text, answering.finishReason, answering.toolCalls], ['Renamed.', 'stop', []])
  assert.deepEqual(answering.usage, { inputTokens: 12, outputTokens: 5, cachedInputTokens: 2, reasoningTokens: 0 })
  const call = calling.toolCalls[0]
  assert.ok(trace.startedAt <= calling.startedAt && call.startedAt <= call.endedAt! && calling.endedAt <= answering.startedAt && answering.endedAt <= trace.endedAt, 'in order')
  assert.ok(!JSON.stringify(trace).includes('secret-key'), 'never the provider’s key')
  assert.doesNotThrow(() => structuredClone(trace), 'plain data')
})

test('a step made to answer without tools says so; an answer cut short says how', async () => {
  const cut = await traced(new MockLanguageModelV4({ doStream: async () => stream([...say('Half an ans'), finish('length')]) }), { maxSteps: 1 })
  assert.equal(cut.outcome, 'length')
  assert.deepEqual(cut.steps.map(step => [step.answering, step.text]), [[true, 'Half an ans']], 'its last step answers')
  // An empty answer is asked for once more, without tools: a step of its own.
  const empty = await traced(new MockLanguageModelV4({ doStream: [stream([...say(' '), finish('stop')]), stream([finish('stop')])] }))
  assert.equal(empty.outcome, 'empty')
  assert.deepEqual(empty.steps.map(step => step.answering), [false, true])
})

test('a failed answer is traced without the provider’s error; a cancelled one, as cancelled', async () => {
  const failed = await traced(new MockLanguageModelV4({ doStream: async () => { throw new Error('secret-key-123') } }), { rejects: true })
  assert.equal(failed.outcome, 'failed')
  assert.ok(!JSON.stringify(failed).includes('secret-key'))
  const controller = new AbortController()
  controller.abort()
  const cancelled = await traced(new MockLanguageModelV4(), { signal: controller.signal })
  assert.deepEqual([cancelled.outcome, cancelled.steps, cancelled.input], ['cancelled', [], []], 'before anything was asked')
})

test('a callback that throws is the host’s to see, and doesn’t touch the answer', async t => {
  const logged: unknown[] = []
  t.mock.method(console, 'error', (error: unknown) => { logged.push(error) })
  const model = new MockLanguageModelV4({ doStream: async () => stream([...say('Fine.'), finish('stop')]) })
  const adapter = createBrowserAdapter({
    provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model }, values: {}, servers: [],
    systemPrompt: '', maxSteps: 2, onError: () => {}, onAnswer: () => { throw new Error('the host’s bug') },
  })
  let last: ChatModelRunResult = {}
  for await (const part of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) last = part
  assert.ok(last.content?.some(part => part.type === 'text' && part.text === 'Fine.'))
  await new Promise(resolve => setImmediate(resolve))
  assert.match(String(logged[0]), /the host’s bug/)
})

test('model messages become plain data: images and files by their media type, results by their value', () => {
  assert.deepEqual(traceMessages([
    { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', image: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c', toolName: 'look', input: { q: 'cat' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c', toolName: 'look', output: { type: 'json', value: { found: 1 } } }] },
    { role: 'assistant', content: 'A cat.' },
  ]), [
    { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', mediaType: 'image/png' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'look', input: { q: 'cat' } }] },
    { role: 'tool', content: [{ type: 'tool-result', id: 'c', name: 'look', output: { found: 1 } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'A cat.' }] },
  ])
})
