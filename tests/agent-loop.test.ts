import test from 'node:test'
import assert from 'node:assert/strict'
import { MockLanguageModelV4 } from 'ai/test'
import { APICallError, jsonSchema, Output, simulateReadableStream, tool } from 'ai'
import type { LanguageModelV4StreamPart } from '@ai-sdk/provider'
import { createApp } from '../backend/app'
import { agentProblem, connectMcpServers, FINAL_STEP_INSTRUCTION, runAgentLoop, type AgentEvent, type AgentLoopOptions, type AgentLoopResult } from '../frontend/byok/agent'

// `runAgentLoop` on its own, against a scripted model: the events it yields, how it ends, and what
// it sends the model on the steps that must answer.

const usage = { inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } }
const finish = (unified: 'stop' | 'tool-calls' | 'length') => ({ type: 'finish' as const, finishReason: { unified, raw: undefined }, usage })
function stream(chunks: LanguageModelV4StreamPart[]) {
  return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) }
}
const says = (text: string) => stream([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: text }, { type: 'text-end', id: 't' }, finish('stop')])
const calls = (...names: string[]) => stream([
  ...names.map((name, index) => ({ type: 'tool-call' as const, toolCallId: `call-${index}`, toolName: name, input: '{}' })),
  finish('tool-calls'),
])
const ping = tool({ description: 'Ping.', inputSchema: jsonSchema({ type: 'object' }), execute: () => Promise.resolve('pong') })

async function run(options: Omit<AgentLoopOptions, 'abortSignal' | 'messages'> & Partial<Pick<AgentLoopOptions, 'abortSignal' | 'messages'>>) {
  const loop = runAgentLoop({ abortSignal: new AbortController().signal, messages: [{ role: 'user', content: 'Go.' }], ...options })
  const events: AgentEvent[] = []
  for (;;) {
    const step = await loop.next()
    if (step.done) return { events, result: step.value as AgentLoopResult }
    events.push(step.value)
  }
}

test('it yields each tool call with its result, then the answer; the result is the text after the last call, with usage', async () => {
  const model = new MockLanguageModelV4({ doStream: [
    stream([{ type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: 'Let me check.' }, { type: 'text-end', id: 'a' },
      { type: 'tool-call', toolCallId: 'call-0', toolName: 'ping', input: '{}' }, finish('tool-calls')]),
    says('Pong.'),
  ] })
  const { events, result } = await run({ model, system: 'Help.', tools: { ping }, maxSteps: 3 })
  assert.deepEqual(events, [
    { type: 'text-delta', text: 'Let me check.' },
    { type: 'tool-call', toolCallId: 'call-0', toolName: 'ping', input: {} },
    { type: 'tool-result', toolCallId: 'call-0', toolName: 'ping', output: 'pong' },
    { type: 'text-delta', text: 'Pong.' },
  ])
  assert.deepEqual(result, { outcome: 'answered', text: 'Pong.', usage: { inputTokens: 6, outputTokens: 4 } })
  assert.ok(JSON.stringify(model.doStreamCalls[0].prompt).includes('Help.'))
})

test('a tool that throws is a tool-error event; the model gets the error and goes on', async () => {
  const broken = tool({ description: 'Breaks.', inputSchema: jsonSchema({ type: 'object' }), execute: (): Promise<string> => Promise.reject(new Error('no cat here')) })
  const model = new MockLanguageModelV4({ doStream: [calls('broken'), says('Sorry.')] })
  const { events, result } = await run({ model, tools: { broken }, maxSteps: 3 })
  assert.equal(events[1].type, 'tool-error')
  assert.match(String((events[1] as { error: unknown }).error), /no cat here/)
  assert.equal(result.outcome, 'answered')
})

test('after maxToolCalls the next step must answer without tools, with the final instruction', async () => {
  const answering: number[] = []
  const model = new MockLanguageModelV4({ doStream: [calls('ping', 'ping'), says('Done.')] })
  const { result } = await run({ model, tools: { ping }, maxSteps: 5, maxToolCalls: 2, onAnswerStep: () => answering.push(model.doStreamCalls.length) })
  assert.equal(result.outcome, 'answered')
  assert.equal(model.doStreamCalls[0].toolChoice?.type, 'auto')
  assert.equal(model.doStreamCalls[1].toolChoice?.type, 'none')
  assert.ok(JSON.stringify(model.doStreamCalls[1].prompt).includes(FINAL_STEP_INSTRUCTION))
  assert.deepEqual(answering, [1])
})

test('a model that stops without a word is asked once more, without tools', async () => {
  const model = new MockLanguageModelV4({ doStream: [says('  '), says('Here it is.')] })
  const { result } = await run({ model, tools: { ping }, maxSteps: 3 })
  assert.equal(model.doStreamCalls.length, 2)
  assert.equal(model.doStreamCalls[1].toolChoice?.type, 'none')
  assert.deepEqual(result, { outcome: 'answered', text: '  Here it is.', usage: { inputTokens: 6, outputTokens: 4 } })

  const silent = new MockLanguageModelV4({ doStream: [says(''), says(' ')] })
  assert.equal((await run({ model: silent, maxSteps: 1 })).result.outcome, 'empty')

  // Without tools, no step is told it can't call any: the retry asks the same question again.
  const plain = new MockLanguageModelV4({ doStream: [says(''), says('Hi.')] })
  assert.equal((await run({ model: plain, system: 'Be brief.', maxSteps: 1 })).result.text, 'Hi.')
  assert.deepEqual(plain.doStreamCalls[1].prompt, plain.doStreamCalls[0].prompt)
  assert.ok(!JSON.stringify(plain.doStreamCalls).includes(FINAL_STEP_INSTRUCTION))
})

test('how it ends short: steps when the step limit ends the loop, length when cut off', async () => {
  const looping = new MockLanguageModelV4({ doStream: [calls('ping'), calls('ping')] })
  assert.equal((await run({ model: looping, tools: { ping }, maxSteps: 2 })).result.outcome, 'steps')
  const long = new MockLanguageModelV4({ doStream: stream([{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'Once upon' }, { type: 'text-end', id: 't' }, finish('length')]) })
  const { result } = await run({ model: long, maxSteps: 1, maxOutputTokens: 5 })
  assert.deepEqual(result, { outcome: 'length', text: 'Once upon', usage: { inputTokens: 3, outputTokens: 2 } })
  assert.equal(long.doStreamCalls[0].maxOutputTokens, 5)
})

test('with output, the result has the structured value, and an empty text is not retried', async () => {
  const model = new MockLanguageModelV4({ doStream: says('{"pose":"wave"}') })
  const schema = jsonSchema<{ pose: string }>({ type: 'object', properties: { pose: { type: 'string' } }, required: ['pose'] })
  const { result } = await run({ model, maxSteps: 1, output: Output.object({ schema }) })
  assert.equal(result.outcome, 'answered')
  assert.deepEqual(result.output, { pose: 'wave' })
  assert.equal(model.doStreamCalls.length, 1)
})

test('a provider failure throws, and agentProblem says why without the secret', async () => {
  const failing = (error: Error) => new MockLanguageModelV4({ doStream: () => Promise.reject(error) })
  const provider = { id: 'test', name: 'Test', description: '', defaultValues: {}, createModel: () => failing(new Error()) }
  const values = { apiKey: 'sk-secret-123456' }
  const thrown = async (error: Error) => {
    try { await run({ model: failing(error), maxSteps: 1 }) } catch (caught) { return caught }
    assert.fail('the loop should throw')
  }
  assert.deepEqual(agentProblem(await thrown(new TypeError('Failed to fetch')), { provider, values }), { reason: 'connectionLost' })
  const refused = await thrown(new APICallError({
    message: 'Bad key sk-secret-123456', url: 'https://provider.example/v1', requestBodyValues: {}, statusCode: 401,
    responseBody: JSON.stringify({ error: { type: 'authentication_error', message: 'Bad key sk-secret-123456' } }),
  }))
  const problem = agentProblem(refused, { provider, values, mcp: true })
  assert.equal(problem.reason, 'failed')
  assert.equal((problem as { status?: number }).status, 401)
  assert.equal((problem as { mcp?: boolean }).mcp, true)
  assert.ok(!JSON.stringify(problem).includes('sk-secret-123456'))
})

test('aborting stops the loop with a throw', async () => {
  const controller = new AbortController()
  const slow = tool({ description: 'Slow.', inputSchema: jsonSchema({ type: 'object' }), execute: () => { controller.abort(); return Promise.resolve('late') } })
  const model = new MockLanguageModelV4({ doStream: [calls('slow'), says('late answer')] })
  await assert.rejects(run({ model, tools: { slow }, maxSteps: 3, abortSignal: controller.signal }))
  assert.equal(model.doStreamCalls.length, 1)
})

test('connectMcpServers lists each server\'s tools under their names, leaves out an optional one out of reach, and closes', async () => {
  const app = await createApp()
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href: url } } })
  try {
    const given: unknown[] = []
    const values = { apiKey: 'sk-user' }
    const mcp = await connectMcpServers([
      { id: 'docs', name: 'Docs', url: url + '/api/mcp' },
      { id: 'gateway', name: 'Gateway', url: '/api/mcp', prefixTools: false, headers: v => { given.push(v); return {} } },
      { id: 'down', name: 'Down', url: 'http://127.0.0.1:1/mcp', optional: true },
    ], { values, abortSignal: new AbortController().signal })
    assert.ok('docs__get_current_time' in mcp.tools)
    assert.ok('get_current_time' in mcp.tools, 'relative URLs resolve against the page; own names kept')
    assert.deepEqual(given, [values])
    assert.ok(!Object.keys(mcp.tools).some(name => name.startsWith('down')))
    const result = await mcp.tools.get_current_time.execute!({ timezone: 'UTC' }, { toolCallId: 't', messages: [], context: {} })
    assert.match(JSON.stringify(result), /\d{1,2}:\d{2}/)
    // Called directly, by its name in tools, outside a run.
    const direct = await mcp.call('docs__get_current_time', { timezone: 'UTC' })
    assert.equal(direct.isError ?? false, false)
    assert.match(JSON.stringify(direct.content), /\d{1,2}:\d{2}/)
    await assert.rejects(mcp.call('docs__nothing', {}), /No MCP tool named "docs__nothing"/)
    await mcp.close()

    await assert.rejects(connectMcpServers([{ id: 'down', name: 'Down', url: 'http://127.0.0.1:1/mcp' }], { values, abortSignal: new AbortController().signal }))
    await assert.rejects(connectMcpServers([{ id: 'bad id', name: 'Bad', url: url + '/api/mcp' }], { values, abortSignal: new AbortController().signal }), /MCP IDs/)
  } finally { await app.close() }
})
