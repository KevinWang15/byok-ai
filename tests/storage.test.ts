import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { conversationBranch, isEmptyConversation, loadConversations, memoryConversationStore, newConversation, normalizeStoredConversations, readConversation, saveConversations, type StoredConversations } from '../frontend/byok/storage'
import { loadConnection, sameConnection, saveConnection, subscribeConnection } from '../frontend/byok/connection'

let items: Map<string, string>
const windowListeners = new Map<string, Set<(event: { key: string | null }) => void>>()
Object.defineProperty(globalThis, 'window', { configurable: true, value: {
  addEventListener: (type: string, listener: (event: { key: string | null }) => void) => windowListeners.set(type, (windowListeners.get(type) ?? new Set()).add(listener)),
  removeEventListener: (type: string, listener: (event: { key: string | null }) => void) => windowListeners.get(type)?.delete(listener),
} })
beforeEach(() => {
  items = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  } })
})
const at = new Date(Date.UTC(2026, 9, 30)).toISOString()
const userMessage = { id: 'u', role: 'user', createdAt: at, content: [{ type: 'text', text: 'Question' }], attachments: [] }

const answer = (id: string, text: string, status?: unknown) => ({ id, role: 'assistant', createdAt: at, content: [{ type: 'text', text }], ...(status ? { status } : {}) })
const question = (id: string, text: string) => ({ ...userMessage, id, content: [{ type: 'text', text }] })
const tree = (messages: [unknown, string | null][], headId: string | null) =>
  ({ messages: messages.map(([message, parentId]) => ({ message, parentId })), headId })

test('conversations and the open one round-trip through their key', () => {
  const data = { conversations: [{ id: 'c', title: 'Question', updatedAt: 1, draft: 'Unsent', ...tree([[userMessage, null]], 'u') }], activeConversationId: 'c' }
  assert.equal(saveConversations('app', data as unknown as StoredConversations), true)
  const loaded = loadConversations('app')
  assert.equal(loaded.error, false)
  assert.equal(loaded.data.activeConversationId, 'c')
  assert.equal(loaded.data.conversations[0].draft, 'Unsent')
  assert.ok(loaded.data.conversations[0].messages[0].message.createdAt instanceof Date)
  assert.deepEqual(loadConversations('other'), { data: { conversations: [] }, error: false })
})
test('every branch is saved, and the one shown is the path to its last message', () => {
  // A question answered twice (regenerated), then edited and answered: three branches.
  const saved = tree([
    [userMessage, null], [answer('a1', 'First'), 'u'], [answer('a2', 'Second'), 'u'],
    [question('u2', 'Edited'), null], [answer('a3', 'Third'), 'u2'],
  ], 'a2')
  items.set('app', JSON.stringify({ conversations: [{ id: 'c', title: 'Question', updatedAt: 1, draft: '', ...saved }] }))
  const [conversation] = loadConversations('app').data.conversations
  assert.equal(conversation.messages.length, 5)
  assert.equal(conversation.headId, 'a2')
  assert.deepEqual(conversationBranch(conversation).map(m => m.id), ['u', 'a2'])
  assert.deepEqual(conversationBranch({ ...conversation, headId: 'a3' }).map(m => m.id), ['u2', 'a3'])
  assert.deepEqual(conversationBranch(newConversation()), [])
})
test('a response still running when the page closed comes back cancelled', () => {
  items.set('app', JSON.stringify({ conversations: [{ id: 'c', title: 'Question', updatedAt: 1, draft: '',
    ...tree([[userMessage, null], [answer('a', 'Partial', { type: 'running' }), 'u']], 'a') }] }))
  const { message } = loadConversations('app').data.conversations[0].messages[1]
  assert.equal(message.role, 'assistant')
  if (message.role === 'assistant') assert.deepEqual(message.status, { type: 'incomplete', reason: 'cancelled' })
})
test('records without the saved shape are skipped and the rest load', () => {
  const ok = tree([[userMessage, null]], 'u')
  items.set('app', JSON.stringify({ conversations: [
    { id: 'kept', title: 'Question', updatedAt: 1, draft: '', ...ok },
    { id: 'no-date', title: 'Question', draft: '', ...ok },
    { id: 'bad-message', title: 'Question', updatedAt: 1, draft: '', ...tree([[null, null]], 'u') },
    { id: 'bad-created', title: 'Question', updatedAt: 1, draft: '', ...tree([[{ ...userMessage, createdAt: 'later' }, null]], 'u') },
    { id: 'parent-later', title: 'Question', updatedAt: 1, draft: '', ...tree([[answer('a', 'Answer'), 'u'], [userMessage, null]], 'a') },
    { id: 'no-parent', title: 'Question', updatedAt: 1, draft: '', ...tree([[answer('a', 'Answer'), 'gone']], 'a') },
    { id: 'twice', title: 'Question', updatedAt: 1, draft: '', ...tree([[userMessage, null], [userMessage, null]], 'u') },
    { id: 'head-gone', title: 'Question', updatedAt: 1, draft: '', ...tree([[userMessage, null]], 'gone') },
    { id: 'no-head', title: 'Question', updatedAt: 1, draft: '', ...tree([[userMessage, null]], null) },
    { id: 'a-list', title: 'Question', updatedAt: 1, draft: '', messages: [userMessage] },
  ] }))
  assert.deepEqual(loadConversations('app').data.conversations.map(c => c.id), ['kept'])
})
test('unreadable storage is reported, never thrown', () => {
  items.set('app', '{')
  assert.equal(loadConversations('app').error, true)
  items.set('app', JSON.stringify([]))
  assert.equal(loadConversations('app').error, true)
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('Denied') } })
  assert.equal(loadConversations('app').error, true)
  assert.equal(saveConversations('app', { conversations: [] }), false)
  assert.equal(saveConnection('app:connection', undefined), false)
})
test('a connection is saved under its own key and removed on disconnect', () => {
  const connection = { providerId: 'company', values: { apiKey: 'secret', baseURL: 'https://example.test/v1', organization: 'team' } }
  assert.equal(saveConnection('app:connection', connection), true)
  assert.deepEqual(loadConnection('app:connection'), connection)
  assert.equal(loadConnection('other:connection'), undefined)
  saveConnection('app:connection', undefined)
  assert.equal(items.has('app:connection'), false)
  items.set('app:connection', JSON.stringify({ providerId: 'x', values: { apiKey: 42 } }))
  assert.equal(loadConnection('app:connection'), undefined)
})
test('assistants sharing a connection key hear its changes, from this tab and from others', () => {
  let heard = 0
  const stop = subscribeConnection('shared', () => heard++)
  saveConnection('shared', { providerId: 'x', values: { apiKey: 'k' } })
  assert.equal(heard, 1)
  for (const listener of windowListeners.get('storage') ?? []) listener({ key: 'shared' })
  for (const listener of windowListeners.get('storage') ?? []) listener({ key: 'other' })
  assert.equal(heard, 2, 'only writes to this key count')
  stop()
  saveConnection('shared', undefined)
  assert.equal(heard, 2)
  assert.equal(windowListeners.get('storage')?.size, 0)
})
test('connections are the same when provider and every value match', () => {
  const a = { providerId: 'x', values: { apiKey: 'k' } }
  assert.equal(sameConnection(a, { providerId: 'x', values: { apiKey: 'k' } }), true)
  assert.equal(sameConnection(a, { providerId: 'x', values: { apiKey: 'j' } }), false)
  assert.equal(sameConnection(a, { providerId: 'y', values: { apiKey: 'k' } }), false)
  assert.equal(sameConnection(a, { providerId: 'x', values: { apiKey: 'k', model: 'm' } }), false)
  assert.equal(sameConnection(undefined, undefined), true)
  assert.equal(sameConnection(a, undefined), false)
})
test('a conversation counts once it has a message or a non-blank draft', () => {
  assert.equal(isEmptyConversation(newConversation()), true)
  assert.equal(isEmptyConversation({ messages: [], draft: '  ' }), true)
  assert.equal(isEmptyConversation({ messages: [], draft: 'x' }), false)
  assert.equal(isEmptyConversation({ messages: [{ message: userMessage as never, parentId: null }], draft: '' }), false)
})
test('conversation ids are 32 hex digits, made without crypto.randomUUID', () => {
  const original = crypto.randomUUID
  Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: undefined })
  try {
    const ids = new Set(Array.from({ length: 100 }, () => newConversation().id))
    assert.equal(ids.size, 100)
    for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/)
  } finally { Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: original }) }
})

test('readConversation and normalizeStoredConversations hydrate JSON and Date records newest first', () => {
  const fromIso = readConversation({ id: 'a', title: 'Older', updatedAt: 10, draft: '', ...tree([[userMessage, null]], 'u') })
  const fromDate = readConversation({ id: 'b', title: 'Newer', updatedAt: 20, draft: '', ...tree([[{ ...userMessage, createdAt: new Date(at) }, null]], 'u') })
  assert.ok(fromIso && fromIso.messages[0].message.createdAt instanceof Date)
  assert.ok(fromDate && fromDate.messages[0].message.createdAt instanceof Date)

  const normalized = normalizeStoredConversations({
    conversations: [fromIso, fromDate, { id: 'invalid' }],
    activeConversationId: 'b',
  })
  assert.equal(normalized.error, false)
  assert.deepEqual(normalized.data.conversations.map(c => c.id), ['b', 'a'])
  assert.equal(normalized.data.activeConversationId, 'b')
  assert.equal(normalizeStoredConversations(null).error, true)
})

test('memoryConversationStore saves, loads newest first, tracks active, and deletes', async () => {
  const store = memoryConversationStore()
  const c1 = readConversation({ id: 'c1', title: 'First', updatedAt: 100, draft: '', ...tree([[userMessage, null]], 'u') })!
  const c2 = readConversation({ id: 'c2', title: 'Second', updatedAt: 200, draft: '', ...tree([[userMessage, null]], 'u') })!
  await store.save(c1)
  await store.save(c2)
  await store.setActive?.('c2')
  const loaded = await store.load()
  assert.deepEqual(loaded.conversations.map(c => c.id), ['c2', 'c1'])
  assert.equal(loaded.activeConversationId, 'c2')
  await store.delete('c2')
  const afterDelete = await store.load()
  assert.deepEqual(afterDelete.conversations.map(c => c.id), ['c1'])
  assert.equal(afterDelete.activeConversationId, undefined)
})
