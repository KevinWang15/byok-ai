import test from 'node:test'
import assert from 'node:assert/strict'
import { MockLanguageModelV4 } from 'ai/test'
import { APICallError, RetryError, simulateReadableStream, tool } from 'ai'
import { z } from 'zod'
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider'
import type { ChatModelRunOptions, ChatModelRunResult, ThreadMessage } from '@assistant-ui/react'
import { createApp } from '../backend/app'
import { createBrowserAdapter, toModelMessages, FINAL_STEP_INSTRUCTION } from '../frontend/byok/agent'
import { defaultText, type AskAIProblem } from '../frontend/byok/text'

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }
function stream(chunks: LanguageModelV4StreamPart[]) {
  return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) }
}
const user = { role: 'user', id: 'u', createdAt: new Date(), content: [{ type: 'text', text: 'What time is it?' }], attachments: [], metadata: { custom: {} } } as ThreadMessage
function runOptions(signal = new AbortController().signal): ChatModelRunOptions {
  return { messages: [user], abortSignal: signal, runConfig: {}, context: {} as ChatModelRunOptions['context'], unstable_getMessage: () => user }
}
test('browser adapter discovers MCP tools, executes a call, and gives its result back to the model', async () => {
  const app = await createApp()
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: url } } })
  try {
    const model = new MockLanguageModelV4({ doStream: [
      stream([{ type: 'tool-call', toolCallId: 'call-1', toolName: 'docs__get_current_time', input: '{"timezone":"UTC"}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage }]),
      stream([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'The current time is available.' }, { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage }]),
    ] })
    const errors: (AskAIProblem | undefined)[] = []
    const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
      values: {}, servers: [{ id: 'docs', name: 'Docs', url: url + '/api/mcp' }], systemPrompt: 'Help.', maxSteps: 3, onError: e => errors.push(e) })
    let last: ChatModelRunResult = {}
    for await (const part of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) last = part
    assert.equal(model.doStreamCalls.length, 2)
    assert.ok(model.doStreamCalls[1].prompt.some(m => m.role === 'tool'))
    assert.ok(last.content?.some(p => p.type === 'tool-call' && p.result !== undefined))
    assert.ok(last.content?.some(p => p.type === 'text' && p.text.includes('current time')))
    assert.deepEqual(errors, [undefined])
  } finally { await app.close() }
})
test('a server may keep its own tool names, take the provider values for its headers, and be left out when out of reach', async () => {
  const app = await createApp()
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: url } } })
  try {
    const model = new MockLanguageModelV4({ doStream: [
      stream([{ type: 'tool-call', toolCallId: 'call-1', toolName: 'get_current_time', input: '{"timezone":"UTC"}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage }]),
      stream([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Done.' }, { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage }]),
    ] })
    const given: unknown[] = []
    const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
      values: { apiKey: 'sk-user' },
      servers: [
        { id: 'gateway', name: 'Gateway', url: url + '/api/mcp', prefixTools: false, headers: values => { given.push(values); return { 'x-key': String(values.apiKey) } } },
        { id: 'down', name: 'Down', url: 'http://127.0.0.1:1/mcp', optional: true },
      ],
      systemPrompt: 'Help.', maxSteps: 3, onError: () => {} })
    let last: ChatModelRunResult = {}
    for await (const part of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) last = part
    assert.deepEqual(given, [{ apiKey: 'sk-user' }], 'the headers had the provider values')
    const offered = model.doStreamCalls[0].tools?.map(t => t.name) ?? []
    assert.ok(offered.includes('get_current_time') && !offered.some(name => name.includes('__')), 'its own names, unprefixed')
    assert.ok(last.content?.some(p => p.type === 'tool-call' && p.toolName === 'get_current_time' && p.result !== undefined && !p.isError), 'called by that name')
    assert.ok(last.content?.some(p => p.type === 'text' && p.text === 'Done.'), 'the answer went on without the server out of reach')

    // Its names may not take another's.
    const clash = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
      values: {}, servers: [{ id: 'a', name: 'A', url: url + '/api/mcp', prefixTools: false }, { id: 'b', name: 'B', url: url + '/api/mcp', prefixTools: false }],
      systemPrompt: '', maxSteps: 1, onError: () => {} })
    await assert.rejects(async () => { for await (const _ of clash.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) { void _ } }, /Provider or MCP request failed/)
  } finally { await app.close() }
})
test('an answer cut off by the output limit, or out of steps, says so; maxOutputTokens reaches the model', async () => {
  const run = async (finish: 'length' | 'tool-calls', maxSteps: number) => {
    const chunks: LanguageModelV4StreamPart[] = finish === 'length'
      ? [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Half an ans' }, { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: { unified: 'length', raw: undefined }, usage }]
      : [{ type: 'tool-call', toolCallId: 'c', toolName: 'missing_tool', input: '{}' }, { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage }]
    const model = new MockLanguageModelV4({ doStream: async () => stream(chunks) })
    const errors: (AskAIProblem | undefined)[] = []
    const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
      values: {}, servers: [], systemPrompt: '', maxSteps, maxOutputTokens: 1234, onError: e => errors.push(e) })
    for await (const _ of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) { void _ }
    return { errors, model }
  }
  const cut = await run('length', 3)
  assert.deepEqual(cut.errors.at(-1), { reason: 'length' })
  assert.equal(cut.model.doStreamCalls[0].maxOutputTokens, 1234)
  const steps = await run('tool-calls', 1)
  assert.deepEqual(steps.errors.at(-1), { reason: 'steps' })
  // Silent every time: retried once, then the notice.
  const silent = new MockLanguageModelV4({ doStream: async () => stream([{ type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage }]) })
  const errors: (AskAIProblem | undefined)[] = []
  const answers: (string | undefined)[] = []
  const named = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => silent },
    values: {}, servers: [], systemPrompt: '', maxSteps: 2, onError: (e, answer) => { errors.push(e); answers.push(answer) } })
  for await (const _ of named.run({ ...runOptions(), unstable_assistantMessageId: 'answer-7' }) as AsyncGenerator<ChatModelRunResult>) { void _ }
  assert.deepEqual(errors.at(-1), { reason: 'empty' })
  assert.deepEqual(answers, [undefined, 'answer-7'], 'cleared as it starts; the problem names the answer it is about')
  assert.equal(silent.doStreamCalls.length, 2, 'asked once more')
})
test('an answer that comes back empty is asked for once more, without tools, with what the tools returned', async () => {
  const app = await createApp()
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: url } } })
  const call = stream([{ type: 'tool-call', toolCallId: 'call-1', toolName: 'docs__get_current_time', input: '{"timezone":"UTC"}' },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage }])
  const blank = stream([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: '\n\n' }, { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage }])
  const answer = stream([{ type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: 'The answer.' }, { type: 'text-end', id: 'a' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage }])
  try {
    const model = new MockLanguageModelV4({ doStream: [call, blank, answer] })
    const errors: (AskAIProblem | undefined)[] = []
    const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
      values: {}, servers: [{ id: 'docs', name: 'Docs', url: url + '/api/mcp' }], systemPrompt: 'Help.', maxSteps: 4, onError: e => errors.push(e) })
    let last: ChatModelRunResult = {}
    for await (const part of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) last = part
    assert.deepEqual(errors, [undefined])
    assert.ok(last.content?.some(p => p.type === 'text' && p.text.includes('The answer.')))
    const retry = model.doStreamCalls[2]
    assert.equal(retry.toolChoice?.type, 'none')
    assert.ok(JSON.stringify(retry.prompt).includes(FINAL_STEP_INSTRUCTION))
    // The retry sees the tool's result, not only the empty step.
    assert.ok(retry.prompt.some(m => m.role === 'tool'), 'tool results carried into the retry')
  } finally { await app.close() }
})
test('a dropped connection says so instead of blaming the key or CORS', async () => {
  const errors: (AskAIProblem | undefined)[] = []
  const model = new MockLanguageModelV4({ doStream: async () => { throw new TypeError('Failed to fetch') } })
  const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
    values: {}, servers: [], systemPrompt: '', maxSteps: 2, onError: e => errors.push(e) })
  await assert.rejects(async () => { for await (const _ of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) { void _ } })
  assert.deepEqual(errors.at(-1), { reason: 'connectionLost' })
})
test('after the tool budget, and on the last step, the model answers without tools', async () => {
  const toolStep = (id: string) => stream([{ type: 'tool-call', toolCallId: id, toolName: 'lookup', input: '{}' },
    { type: 'tool-call', toolCallId: id + 'b', toolName: 'lookup', input: '{}' }, { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage }])
  const answer = stream([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Done.' }, { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage }])
  const run = async (maxSteps: number, maxToolCalls?: number) => {
    const model = new MockLanguageModelV4({ doStream: [toolStep('a'), toolStep('b'), answer] })
    const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
      values: {}, servers: [], systemPrompt: 'Help.', maxSteps, maxToolCalls, onError: () => {},
      clientTools: () => ({ lookup: tool({ description: 'Look up.', inputSchema: z.object({}), execute: () => Promise.resolve('found') }) }) })
    for await (const _ of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) { void _ }
    return model.doStreamCalls.map(call => ({ toolChoice: call.toolChoice?.type, final: JSON.stringify(call.prompt).includes(FINAL_STEP_INSTRUCTION) }))
  }
  // Two calls spend a budget of two: the second step answers.
  assert.deepEqual((await run(10, 2)).map(call => call.final), [false, true])
  assert.equal((await run(10, 2))[1].toolChoice, 'none')
  // Without a budget only the last step is held to answering.
  assert.deepEqual((await run(3)).map(call => call.final), [false, false, true])
})
test('client tools run in the page beside MCP tools; names with "__" are refused', async () => {
  const model = new MockLanguageModelV4({ doStream: [
    stream([{ type: 'tool-call', toolCallId: 'c', toolName: 'set_title', input: '{"title":"Spend"}' },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage }]),
    stream([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Renamed.' }, { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage }]),
  ] })
  const titles: string[] = []
  const define = (version: string) => ({ set_title: tool({ description: 'Rename the draft', inputSchema: z.object({ title: z.string() }),
    execute: async ({ title }) => { titles.push(`${version}:${title}`); return { ok: true } } }) })
  // The page's state changes after the run starts: the call runs the latest definition.
  let clientTools = define('first')
  const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
    values: {}, servers: [], clientTools: () => clientTools, systemPrompt: '', maxSteps: 3, onError: () => {} })
  let last: ChatModelRunResult = {}
  const run = adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>
  clientTools = define('latest')
  for await (const part of run) last = part
  assert.deepEqual(titles, ['latest:Spend'])
  assert.deepEqual(model.doStreamCalls[0].tools?.map(t => t.name), ['set_title'])
  assert.ok(last.content?.some(p => p.type === 'tool-call' && p.toolName === 'set_title' && p.result !== undefined))
  const errors: (AskAIProblem | undefined)[] = []
  const bad = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
    values: {}, servers: [], clientTools: () => ({ a__b: clientTools.set_title }), systemPrompt: '', maxSteps: 1, onError: e => errors.push(e) })
  await assert.rejects(async () => { for await (const _ of bad.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) { void _ } })
})
test('later turns see a tool\'s result as the model first did: a string as it is, anything else as JSON', async () => {
  const assistant = { role: 'assistant', content: [
    { type: 'tool-call', toolCallId: 'a', toolName: 'read', args: {}, argsText: '{}', result: 'Line "one"\nLine two' },
    { type: 'tool-call', toolCallId: 'b', toolName: 'count', args: {}, argsText: '{}', result: { lines: 2 } },
  ] } as unknown as ThreadMessage
  const results = (await toModelMessages([user, assistant])).filter(message => message.role === 'tool')
  const value = (index: number) => ((results[index]!.content as { output: { value: unknown } }[])[0]!.output.value)
  assert.equal(value(0), 'Line "one"\nLine two')
  assert.equal(value(1), '{"lines":2}')
})
test('interrupted tool calls always get a matching result in subsequent history', async () => {
  const assistant = { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c', toolName: 'tool', args: {}, argsText: '{}' }] } as unknown as ThreadMessage
  const result = await toModelMessages([user, assistant])
  assert.equal(result.length, 3)
  assert.equal(result[2].role, 'tool')
  assert.match(JSON.stringify(result[2]), /interrupted/)
})
test('provider failures give a safe error without exposing credentials', async () => {
  const errors: (AskAIProblem | undefined)[] = []
  const model = new MockLanguageModelV4({ doStream: async () => { throw new Error('secret-key-123') } })
  const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
    values: {}, servers: [], systemPrompt: '', maxSteps: 2, onError: e => errors.push(e) })
  await assert.rejects(async () => { for await (const _ of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) { void _ } }, /Provider or MCP request failed/)
  assert.deepEqual(errors.at(-1), { reason: 'failed', mcp: false })
  assert.match(defaultText.problem(errors.at(-1)!), /CORS/)
  assert.doesNotMatch(defaultText.problem(errors.at(-1)!), /MCP/, 'mentions MCP servers only when there are some')
  assert.ok(!JSON.stringify(errors).includes('secret-key'))
})
test('structured API errors surface status, code, and credential-redacted detail', async () => {
  const runWith = async (error: unknown, values: Record<string, string> = { apiKey: 'test-secret-key-999', model: 'gpt-4.1-mini' }) => {
    const errors: (AskAIProblem | undefined)[] = []
    const model = new MockLanguageModelV4({ doStream: async () => { throw error } })
    const adapter = createBrowserAdapter({
      provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => model },
      values, servers: [], systemPrompt: '', maxSteps: 2, onError: e => errors.push(e),
    })
    await assert.rejects(async () => { for await (const _ of adapter.run(runOptions()) as AsyncGenerator<ChatModelRunResult>) { void _ } })
    return errors.at(-1)!
  }

  // Generic HTTP 402 top-level type + nested error message
  const budget = await runWith(new APICallError({
    message: 'Monthly quota exceeded',
    url: 'https://provider.example/v1/chat/completions?api_key=test-secret-key-999',
    requestBodyValues: {},
    statusCode: 402,
    responseBody: JSON.stringify({
      type: 'quota_exceeded',
      error: { message: 'Monthly quota exceeded' },
    }),
  }))
  assert.deepEqual(budget, {
    reason: 'failed',
    mcp: false,
    status: 402,
    code: 'quota_exceeded',
    detail: 'Monthly quota exceeded',
  })
  assert.equal(defaultText.problem(budget), 'Monthly quota exceeded (HTTP 402)')

  // Anthropic nested error type (skips generic top-level "error")
  const overloaded = await runWith(new APICallError({
    message: 'Overloaded',
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: {},
    statusCode: 529,
    responseBody: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
  }))
  assert.deepEqual(overloaded, { reason: 'failed', mcp: false, status: 529, code: 'overloaded_error', detail: 'Overloaded' })

  // Google Gemini nested error status (numeric code, string status)
  const exhausted = await runWith(new APICallError({
    message: 'Resource has been exhausted.',
    url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent',
    requestBodyValues: {},
    statusCode: 429,
    responseBody: JSON.stringify({ error: { code: 429, message: 'Resource has been exhausted.', status: 'RESOURCE_EXHAUSTED' } }),
  }))
  assert.deepEqual(exhausted, { reason: 'failed', mcp: false, status: 429, code: 'RESOURCE_EXHAUSTED', detail: 'Resource has been exhausted.' })

  // Provider echoing API key / bearer token / query key + RetryError unwrapping: secrets redacted, model name preserved
  const rejected = await runWith(new RetryError({
    message: 'Failed after 1 attempt',
    reason: 'maxRetriesExceeded',
    errors: [new APICallError({
      message: 'Incorrect API key provided: test-secret-key-999 for gpt-4.1-mini',
      url: 'https://api.openai.com/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 401,
      responseBody: JSON.stringify({
        error: {
          message: 'Incorrect API key provided: test-secret-key-999 (Bearer eyJhbGciOiJIUzI1NiJ9.abc) at https://api.example?api_key=rawsecret123 for gpt-4.1-mini',
          code: 'invalid_api_key',
        },
      }),
    })],
  }))
  assert.equal(rejected.reason, 'failed')
  assert.equal(rejected.status, 401)
  assert.equal(rejected.code, 'invalid_api_key')
  assert.equal(rejected.detail, 'Incorrect API key provided: [redacted] (Bearer [redacted]) at https://api.example?api_key=[redacted] for gpt-4.1-mini')
  assert.ok(!JSON.stringify(rejected).includes('test-secret-key-999'))
  assert.ok(!JSON.stringify(rejected).includes('eyJhbGci'))
  assert.ok(!JSON.stringify(rejected).includes('rawsecret123'))

  // HTML proxy error page omits raw markup but preserves status
  const html502 = await runWith(new APICallError({
    message: '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>',
    url: 'https://provider.example/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 502,
    responseBody: '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>',
  }))
  assert.deepEqual(html502, { reason: 'failed', mcp: false, status: 502 })
  assert.equal(defaultText.problem(html502), 'The provider returned HTTP 502. Try again in a moment.')

  // Mid-stream SSE provider error object
  const streamErr = await runWith({ error: { message: 'Context length exceeded', code: 'context_length_exceeded' } })
  assert.deepEqual(streamErr, { reason: 'failed', mcp: false, code: 'context_length_exceeded', detail: 'Context length exceeded' })
})
test('pre-aborted runs stop before connecting or invoking a model', async () => {
  const controller = new AbortController(); controller.abort()
  let invoked = false
  const adapter = createBrowserAdapter({ provider: { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => { invoked = true; return new MockLanguageModelV4() } },
    values: {}, servers: [{ id: 'test', name: 'Test', url: 'http://localhost:1' }], systemPrompt: '', maxSteps: 2, onError: () => {} })
  for await (const _ of adapter.run(runOptions(controller.signal)) as AsyncGenerator<ChatModelRunResult>) { void _ }
  assert.equal(invoked, false)
})
