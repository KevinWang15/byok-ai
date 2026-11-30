import { test, expect, type Page } from '@playwright/test'

// The demo's saved data, written before the page loads (once per tab, so reloads keep what the
// test did). `conversations` is the main assistant's `byok-ai:conversations` record.
type Seed = { conversations?: unknown[]; activeConversationId?: string; connected?: boolean; keys?: Record<string, unknown> }
const CONNECTION = { providerId: 'compatible', values: { apiKey: 'test-key', model: 'test', baseURL: 'https://model.example/v1' } }
async function seed(page: Page, { conversations, activeConversationId, connected = true, keys = {} }: Seed) {
  const items: Record<string, unknown> = { ...keys }
  if (conversations) items['byok-ai:conversations'] = { conversations, activeConversationId }
  if (connected) items['byok-ai:conversations:connection'] = CONNECTION
  await page.addInitScript(items => {
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', 'true')
    for (const [key, value] of Object.entries(items)) localStorage.setItem(key, JSON.stringify(value))
  }, items)
}
const at = new Date().toISOString()
const message = (id: string, role: 'user' | 'assistant', content: unknown[], createdAt = at) => ({
  id, role, createdAt, content, attachments: [], metadata: { custom: {} },
  ...(role === 'assistant' ? { status: { type: 'complete', reason: 'stop' } } : {}),
})
const text = (id: string, role: 'user' | 'assistant', value: string, createdAt?: string) => message(id, role, [{ type: 'text', text: value }], createdAt)
// A conversation of one branch: each message follows the one before it.
const conversation = (id: string, title: string, messages: { id: string }[], { updatedAt = Date.now(), draft = '' } = {}) => ({
  id, title, updatedAt, draft,
  messages: messages.map((message, index) => ({ message, parentId: index ? messages[index - 1]!.id : null })),
  headId: messages.at(-1)?.id ?? null,
})

// An OpenAI-compatible streaming response.
const chunk = (delta: unknown, finish: string | null = null) => ({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason: finish }] })
const stream = (...chunks: unknown[]) => ({ contentType: 'text/event-stream', body: chunks.map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n' })
const answer = (value: string) => stream(chunk({ role: 'assistant', content: value }), chunk({}, 'stop'))
const searchDocs = stream(
  chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'docs__search_docs', arguments: '{"query":"providers"}' } }] }),
  chunk({}, 'tool_calls'),
)
const MODEL = 'https://model.example/v1/chat/completions'
const openChat = (page: Page) => page.getByRole('button', { name: 'Open Ask AI', exact: true }).click()
const messageBox = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true })

test('connect, chat, switch conversations, and find it all after a reload', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route(MODEL, route => {
    expect(route.request().headers().authorization).toBe('Bearer test-key-private')
    return route.fulfill(answer('Hello from your browser.'))
  })
  await page.goto('/')
  await expect(page.getByRole('dialog')).toBeHidden()
  await openChat(page)
  await page.getByRole('button', { name: /OpenAI compatible/ }).click()
  await page.getByLabel('API base URL').fill('https://model.example/v1')
  await page.getByLabel('API key', { exact: true }).fill('test-key-private')
  await page.getByLabel('Model', { exact: true }).fill('test')
  await page.getByRole('button', { name: 'Connect provider' }).click()
  await messageBox(page).fill('Hello there')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Hello from your browser.', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'New chat', exact: true }).click()
  await expect(page.getByText('Hello from your browser.', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await page.getByRole('button', { name: /Hello there/ }).first().click()
  await expect(page.getByText('Hello from your browser.', { exact: true })).toBeVisible()
  await messageBox(page).fill('A saved draft')

  await page.reload()
  await openChat(page)
  await expect(page.getByText('Hello from your browser.', { exact: true })).toBeVisible()
  await expect(messageBox(page)).toHaveValue('A saved draft')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Hello from your browser.', { exact: true })).toHaveCount(2)
  await page.getByRole('button', { name: 'Close assistant' }).click()
  await expect(page.getByRole('button', { name: 'Open Ask AI' })).toBeFocused()
  expect(errors).toEqual([])
})

test('an answer can be copied and regenerated, and the regenerated one is kept', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await seed(page, {})
  const prompts: unknown[] = []
  await page.route(MODEL, route => {
    prompts.push(route.request().postDataJSON().messages)
    return route.fulfill(answer(prompts.length === 1 ? 'First answer.' : 'Second answer.'))
  })
  await page.goto('/')
  await openChat(page)
  await messageBox(page).fill('Question')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('First answer.', { exact: true })).toBeVisible()

  const actions = page.locator('[data-byok="message-actions"]')
  await actions.getByRole('button', { name: 'Copy' }).click()
  await expect(actions.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('First answer.')

  await actions.getByRole('button', { name: 'Regenerate' }).click()
  await expect(page.getByText('Second answer.', { exact: true })).toBeVisible()
  await expect(page.getByText('First answer.', { exact: true })).toHaveCount(0)
  // The model is asked the same question again.
  expect(prompts[1]).toEqual(prompts[0])

  await page.reload()
  await openChat(page)
  await expect(page.getByText('Second answer.', { exact: true })).toBeVisible()
  await expect(page.getByText('Question', { exact: true })).toHaveCount(1)
})

test('the latest answer always shows its actions; earlier ones while hovered or focused, in the same place', async ({ page }) => {
  await seed(page, { activeConversationId: 'c', conversations: [conversation('c', 'First question', [
    text('u1', 'user', 'First question'), text('a1', 'assistant', 'First answer. '.repeat(30)),
    text('u2', 'user', 'Second question'), text('a2', 'assistant', 'Second answer.'),
  ])] })
  await page.goto('/')
  await openChat(page)
  const answers = page.locator('[data-byok="message"][data-role="assistant"]')
  const earlier = answers.first()
  const actions = earlier.locator('[data-byok="message-actions"]')
  await expect(answers.last().locator('[data-byok="message-actions"]')).not.toHaveAttribute('data-hidden')
  // Out of sight: transparent, and not taking the pointer.
  await expect(actions).toHaveAttribute('data-hidden')
  await expect(actions).toHaveCSS('opacity', '0')
  await expect(actions).toHaveCSS('pointer-events', 'none')
  // Where the message sits in the scrolled list, and the list's size.
  const layout = () => earlier.evaluate(el => {
    const list = el.closest('[data-byok="messages"]')!
    const box = el.getBoundingClientRect()
    return { top: box.top - list.getBoundingClientRect().top + list.scrollTop, width: box.width, height: box.height, listWidth: list.clientWidth, listHeight: list.scrollHeight }
  })
  const before = await layout()
  await earlier.hover()
  await expect(actions).not.toHaveAttribute('data-hidden')
  expect(await layout()).toEqual(before)
  await page.mouse.move(2, 2)
  await expect(actions).toHaveAttribute('data-hidden')
  expect(await layout()).toEqual(before)
  // A keyboard reaches them, and they show while they have focus.
  await actions.getByRole('button', { name: 'Copy' }).focus()
  await expect(actions).not.toHaveAttribute('data-hidden')
  await page.keyboard.press('Shift+Tab')
  await expect(actions).toHaveAttribute('data-hidden')
})

test('Headless UI manages dialog focus, Escape, and outside-click dismissal', async ({ page }) => {
  await page.goto('/')
  const trigger = page.getByRole('button', { name: 'Open Ask AI' })
  await trigger.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveAttribute('aria-modal', 'true')
  await page.keyboard.press('Tab')
  expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await page.mouse.click(5, 5)
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
})

test('a custom interface uses the headless provider, and disconnecting removes its key', async ({ page }) => {
  await page.goto('/')
  const custom = page.getByRole('region', { name: 'Custom headless example' })
  expect(await custom.evaluate(el => el.parentElement?.tagName)).toBe('MAIN')
  await custom.getByLabel('OpenAI API key').fill('test-persisted-key')
  await custom.getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(custom.getByText(/Connected to OpenAI/)).toBeVisible()
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.reload()
  await expect(custom.getByText(/Connected to OpenAI/)).toBeVisible()
  await custom.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(custom.getByLabel('OpenAI API key')).toHaveValue('')
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('test-persisted-key')
})

test('assistants sharing a connection key connect and disconnect together, in this tab and others', async ({ page, context }) => {
  await page.goto('/')
  const shared = page.getByRole('region', { name: 'Shared connection example' })
  const first = shared.getByRole('article', { name: 'First assistant' })
  const second = shared.getByRole('article', { name: 'Second assistant' })
  await first.getByLabel('Shared OpenAI key').fill('shared-test-key')
  await first.getByRole('button', { name: 'Connect' }).click()
  await expect(second.getByText(/Connected to OpenAI/)).toBeVisible()
  const other = await context.newPage()
  await other.goto('/')
  const otherSecond = other.getByRole('region', { name: 'Shared connection example' }).getByRole('article', { name: 'Second assistant' })
  await expect(otherSecond.getByText(/Connected to OpenAI/)).toBeVisible()
  await otherSecond.getByRole('button', { name: 'Disconnect' }).click()
  await expect(first.getByLabel('Shared OpenAI key')).toBeVisible()
  await expect(second.getByLabel('Shared OpenAI key')).toBeVisible()
})

test('provider settings save or discard changes, keep the key hidden, and disconnect', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await seed(page, { keys: { 'byok-ai:demo-panel': { maximized: true } } })
  await page.goto('/')
  await openChat(page)
  await page.getByRole('button', { name: 'Provider settings', exact: true }).click()
  const key = page.getByLabel('API key', { exact: true })
  const model = page.getByLabel('Model', { exact: true })
  await expect(key).toHaveValue('test-key')
  await expect(key).toHaveAttribute('type', 'password')
  await page.getByRole('button', { name: 'Show API key', exact: true }).click()
  await expect(key).toHaveAttribute('type', 'text')
  await page.getByRole('button', { name: 'Hide API key', exact: true }).click()
  await expect(key).toHaveAttribute('type', 'password')
  await model.fill('discard-this-model')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('button', { name: 'Provider settings', exact: true }).click()
  await expect(model).toHaveValue('test')
  await model.fill('updated-model')
  await page.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(page.locator('.chat-title')).toContainText('updated-model')

  await page.reload()
  await openChat(page)
  await page.getByRole('button', { name: 'Provider settings', exact: true }).click()
  await expect(model).toHaveValue('updated-model')
  // Another provider's form is a draft: the connection stays until it is saved.
  await page.getByRole('button', { name: 'Change provider', exact: true }).click()
  await page.getByRole('button', { name: /Google Gemini/ }).click()
  await expect(key).toHaveValue('')
  await expect(page.locator('.chat-title')).toContainText('updated-model')
  await page.getByRole('button', { name: 'Change provider', exact: true }).click()
  await page.getByRole('button', { name: /OpenAI compatible/ }).click()
  await expect(key).toHaveValue('test-key')
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await page.getByRole('button', { name: 'Disconnect provider' }).click()
  await page.getByRole('button', { name: /OpenAI compatible/ }).click()
  await expect(key).toHaveValue('')
  await page.reload()
  await openChat(page)
  await expect(page.getByText('Choose an AI provider')).toBeVisible()
})

test('Markdown renders safely, in the default renderer and a custom one', async ({ page }) => {
  const markdown = [
    '## Markdown works', '', '**Strong text** and *emphasis* with ~~removed~~.', '', '- First item', '- Second item', '',
    '- [x] Task done', '', '| Name | Value |', '| --- | --- |', '| Example | 42 |', '',
    '[Documentation](https://example.com/docs)', '', '`inline code`', '', '```ts', 'const answer = 42;', '```', '',
    '<script>window.__markdownExecuted = true</script>', '', '[Unsafe](javascript:alert(1))', '', '[Plain web](http://example.com/plain)',
  ].join('\n')
  const saved = { conversations: [conversation('markdown', 'Markdown test', [text('answer', 'assistant', markdown)])], activeConversationId: 'markdown' }
  await seed(page, { keys: {
    'byok-ai:conversations': saved, 'byok-ai:headless-demo': saved,
    'byok-ai:headless-demo:connection': { providerId: 'openai', values: { apiKey: 'test-key', model: 'test' } },
  } })
  await page.route('https://example.com/**', route => route.fulfill({ status: 200, body: 'docs' }))
  await page.goto('/')
  // The custom renderer's links open a new tab, leaving the conversation where it is. Its
  // resolveLink keeps https links only: the http one is text, with no address to open.
  const custom = page.getByRole('region', { name: 'Custom headless example' })
  await expect(custom.getByRole('heading', { name: 'Markdown works', level: 2 })).toBeVisible()
  await expect(custom.getByText('Plain web')).toBeVisible()
  await expect(custom.getByRole('link', { name: 'Plain web' })).toHaveCount(0)
  await expect(custom.getByRole('link', { name: 'Documentation' })).toHaveAttribute('href', 'https://example.com/docs')
  const popup = page.waitForEvent('popup')
  await custom.getByRole('link', { name: 'Documentation' }).click()
  expect((await popup).url()).toBe('https://example.com/docs')
  expect(new URL(page.url()).pathname).toBe('/')
  await openChat(page)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Markdown works', level: 2 })).toBeVisible()
  await expect(dialog.locator('strong').filter({ hasText: 'Strong text' })).toBeVisible()
  await expect(dialog.locator('em')).toHaveText('emphasis')
  await expect(dialog.locator(':is(del, s)')).toHaveText('removed')
  await expect(dialog.getByRole('cell', { name: '42', exact: true })).toBeVisible()
  await expect(dialog.getByText('Task done')).toBeVisible()
  await expect(dialog.locator('pre').filter({ hasText: 'const answer = 42;' })).toHaveCount(1)
  await expect(dialog.getByRole('link', { name: 'Documentation' })).toHaveAttribute('href', 'https://example.com/docs')
  await expect(dialog.getByRole('link', { name: 'Plain web' })).toHaveAttribute('href', 'http://example.com/plain')
  await expect(dialog.locator('script')).toHaveCount(0)
  await expect(dialog.locator('a[href^="javascript:"]')).toHaveCount(0)
  expect(await page.evaluate(() => '__markdownExecuted' in window)).toBe(false)
})

test('an answer component renders where the model wrote it; the model is told how, and bad props fail safely', async ({ page }) => {
  const prompts: string[] = []
  const reply = 'The headline:\n\n```component:stat-card\n{"label":"Open issues","value":"12","note":"Down from 20"}\n```\n\n'
    + 'And a broken one:\n\n```component:stat-card\n{"label":"<img src=x onerror=alert(1)>"}\n```\n\nDone.'
  await page.route(MODEL, route => {
    prompts.push(JSON.stringify(route.request().postDataJSON().messages[0]))
    return route.fulfill(answer(reply))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await messageBox(page).fill('How many issues?')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  const figure = page.locator('[data-byok="markdown"] figure.demo-stat-card')
  await expect(figure).toHaveCount(1)
  await expect(figure.locator('strong')).toHaveText('12')
  await expect(figure.locator('figcaption')).toHaveText('Open issues')
  await expect(page.getByText('This part of the answer could not be drawn.')).toBeVisible()
  await expect(page.getByText('Done.')).toBeVisible()
  await expect(page.locator('[data-byok="markdown"] img[src]:not(.ProseMirror-separator)')).toHaveCount(0)
  expect(prompts[0]).toContain('component:stat-card')
  expect(prompts[0]).toContain('# Components in answers')
})

test('a custom layout separates speakers and groups adjacent tool calls', async ({ page }) => {
  const tools = ['search_docs', 'search_docs', 'get_current_time'].map((name, i) => ({
    type: 'tool-call', toolCallId: 't' + i, toolName: 'docs__' + name, args: { query: 'providers' }, argsText: '{"query":"providers"}',
    result: { content: [{ type: 'text', text: 'Workspace documentation retrieved.' }] },
  }))
  await seed(page, { activeConversationId: 'tools', conversations: [conversation('tools', 'Summarize the docs', [
    text('user', 'user', 'Summarize the docs.'),
    message('assistant', 'assistant', [{ type: 'text', text: 'I checked the documentation.' }, ...tools, { type: 'text', text: '### The docs, at a glance' }]),
  ])] })
  await page.goto('/')
  await openChat(page)
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('[data-role="user"]')).toHaveCount(1)
  await expect(dialog.locator('[data-role="assistant"]')).toHaveCount(1)
  const group = dialog.getByRole('button', { name: /Used connected tools/ })
  await expect(group).toHaveCount(1)
  await expect(group).toHaveAttribute('aria-expanded', 'false')
  await expect(dialog.getByRole('heading', { name: 'The docs, at a glance' })).toBeVisible()
  await group.click()
  await expect(dialog.locator('.chat-tool-row')).toHaveCount(3)
  await dialog.locator('.chat-tool-row').first().click()
  await expect(dialog.getByText('Workspace documentation retrieved.', { exact: false })).toBeVisible()
  await group.click()
  await expect(dialog.locator('.chat-tool-list')).toBeHidden()
  await page.setViewportSize({ width: 390, height: 844 })
  const shell = (await dialog.boundingBox())!
  const composer = (await dialog.locator('.chat-compose').boundingBox())!
  expect(composer.y + composer.height).toBeLessThan(shell.y + shell.height)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('the status follows the agent through thinking, tools and writing', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await seed(page, {})
  let releaseModel!: () => void
  let releaseTool!: () => void
  const modelGate = new Promise<void>(resolve => { releaseModel = resolve })
  const toolGate = new Promise<void>(resolve => { releaseTool = resolve })
  let requests = 0
  await page.route(MODEL, async route => {
    if (requests++ === 0) { await modelGate; return route.fulfill(searchDocs) }
    return route.fulfill(answer('Found the provider documentation.'))
  })
  await page.route('**/api/mcp', async route => {
    if (route.request().postDataJSON()?.method === 'tools/call') await toolGate
    await route.continue()
  })
  try {
    await page.goto('/')
    await openChat(page)
    const dialog = page.getByRole('dialog')
    const status = dialog.locator('.chat-title > span')
    await expect(status).toHaveText('test')
    await messageBox(page).fill('Find the provider docs')
    await page.getByRole('button', { name: 'Send message' }).click()
    await expect(status).toHaveText('Thinking')
    // Reduced motion stops the spinner.
    await expect(dialog.locator('.chat-header-mark .chat-spin')).toHaveCSS('animation-name', 'none')
    releaseModel()
    await expect(status).toHaveText('Searching connected tools')
    await expect(dialog.getByRole('button', { name: /Using connected tools/ })).toBeVisible()
    releaseTool()
    await expect(dialog.getByText('Found the provider documentation.', { exact: true })).toBeVisible()
    await expect(status).toHaveText('test')
    await expect(dialog.getByRole('button', { name: /Used connected tools/ })).toBeVisible()
    await expect(dialog.locator('.chat-working')).toHaveCount(0)
  } finally {
    releaseModel()
    releaseTool()
  }
})

test('stopping during a tool call keeps the answer so far and marks the call interrupted', async ({ page }) => {
  await seed(page, {})
  await page.route(MODEL, route => route.fulfill(searchDocs))
  // The tool call never finishes.
  await page.route('**/api/mcp', route => route.request().postDataJSON()?.method === 'tools/call' ? undefined : route.continue())
  await page.goto('/')
  await openChat(page)
  const dialog = page.getByRole('dialog')
  await messageBox(page).fill('Find the provider docs')
  await page.getByRole('button', { name: 'Send message' }).click()
  await expect(dialog.getByRole('button', { name: /Using connected tools/ })).toBeVisible()
  await page.getByRole('button', { name: 'Stop response' }).click()
  const group = dialog.getByRole('button', { name: /Tool activity needs attention/ })
  await expect(group).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible()
  await page.reload()
  await openChat(page)
  await group.click()
  await expect(dialog.locator('.chat-tool-row')).toContainText('Interrupted')
  await expect(dialog.getByText('Find the provider docs', { exact: true })).toBeVisible()
})

test('history lists conversations with a message or a draft, newest first, and confirms deletion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const now = Date.UTC(2026, 9, 30, 12)
  await page.clock.install({ time: new Date(now) })
  const saved = [
    { id: 'older', title: 'Provider integration', updatedAt: now - 3 * 86400_000 },
    { id: 'recent', title: 'Available tools', updatedAt: now - 225_000 },
    { id: 'yesterday', title: 'Markdown rendering', updatedAt: now - 86400_000 },
  ].map(c => conversation(c.id, c.title, [
    text(c.id + '-user', 'user', c.title, new Date(c.updatedAt).toISOString()),
    text(c.id + '-reply', 'assistant', 'Here is the documentation for ' + c.title + '.', new Date(c.updatedAt).toISOString()),
  ], { updatedAt: c.updatedAt }))
  await seed(page, { activeConversationId: 'recent', conversations: saved })
  await page.goto('/')
  await openChat(page)
  await page.getByRole('button', { name: 'Conversation history' }).click()
  const history = page.locator('[data-byok="history"]')
  const titles = history.locator('[data-byok="history-title"]')
  await expect(titles).toHaveText(['Available tools', 'Markdown rendering', 'Provider integration'])
  await expect(history.locator('time')).toHaveText(['3 minutes ago', '1 day ago', '3 days ago'])
  await expect(history.locator('time').first()).toHaveAttribute('datetime', new Date(now - 225_000).toISOString())
  await expect(history.locator('[aria-current="true"]')).toContainText('Available tools')
  await page.clock.fastForward(60_000)
  await expect(history.locator('time').first()).toHaveText('4 minutes ago')

  // Opening a conversation is not activity: its date and place stay.
  await history.getByRole('button', { name: /^Provider integration/ }).click()
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await expect(history.locator('time').last()).toHaveText('3 days ago')
  await expect(history.locator('[aria-current="true"]')).toContainText('Provider integration')

  const remove = page.getByRole('button', { name: 'Delete Provider integration', exact: true })
  const confirmation = page.getByRole('dialog', { name: 'Delete conversation?', exact: true })
  await remove.click()
  await expect(confirmation.getByRole('button', { name: 'Keep conversation' })).toBeFocused()
  await expect(confirmation).toContainText('Provider integration')
  await confirmation.getByRole('button', { name: 'Keep conversation' }).click()
  await expect(confirmation).toBeHidden()
  await expect(remove).toBeFocused()
  await remove.click()
  await page.keyboard.press('Escape')
  await expect(confirmation).toBeHidden()
  await expect(page.getByRole('dialog', { name: 'Ask AI', exact: true })).toBeVisible()
  await remove.click()
  await confirmation.getByRole('button', { name: 'Delete conversation', exact: true }).click()
  await expect(titles).toHaveText(['Available tools', 'Markdown rendering'])
  await expect(history.getByRole('heading', { name: 'Conversations' })).toBeFocused()

  // A new chat is listed once it holds a draft.
  await page.getByRole('button', { name: 'Back to chat' }).click()
  await page.getByRole('button', { name: 'New chat', exact: true }).click()
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await expect(titles).toHaveText(['Available tools', 'Markdown rendering'])
  await page.getByRole('button', { name: 'Back to chat' }).click()
  await messageBox(page).fill('Unsent question')
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await expect(titles).toHaveText(['New conversation', 'Available tools', 'Markdown rendering'])
  await expect(history.locator('[data-byok="history-preview"]').first()).toHaveText('Draft: Unsent question')

  await page.reload()
  await openChat(page)
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await expect(titles).toHaveText(['New conversation', 'Available tools', 'Markdown rendering'])
})

test('the chat window moves, resizes from every edge and corner, maximizes, and keeps its geometry and draft', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await seed(page, { activeConversationId: 'draft', conversations: [conversation('draft', 'New conversation', [], { draft: 'Keep this draft' })] })
  await page.goto('/')
  await openChat(page)
  const shell = page.locator('.demo-chat-shell')
  const box = async () => (await shell.boundingBox())!
  const handle = (side: string) => page.getByRole('button', { name: 'Resize chat from the ' + side, exact: true })
  const drag = async (from: { x: number; y: number }, dx: number, dy: number) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 6 })
    await page.mouse.up()
  }
  const center = async (side: string) => { const b = (await handle(side).boundingBox())!; return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }

  // In its default corner, the top-left corner resizes it toward the bottom-right, which stays put.
  let before = await box()
  await drag(await center('top left'), 40, 120)
  let after = await box()
  expect(after.x + after.width).toBeCloseTo(before.x + before.width, 0)
  expect(after.y + after.height).toBeCloseTo(before.y + before.height, 0)
  expect(after.width).toBeCloseTo(before.width - 40, 0)
  expect(after.height).toBeCloseTo(before.height - 120, 0)

  // The header moves it: by drag, and by arrow keys while focused.
  before = await box()
  await drag({ x: before.x + 200, y: before.y + 18 }, -500, -130)
  after = await box()
  expect(after.x).toBeCloseTo(before.x - 500, 0)
  expect(after.y).toBeCloseTo(before.y - 130, 0)
  expect(after.width).toBeCloseTo(before.width, 2)
  await page.locator('.chat-header').focus()
  await page.keyboard.press('ArrowLeft')
  expect((await box()).x).toBeCloseTo(after.x - 24, 0)

  // Each handle moves its own edges by the pointer's travel; the opposite ones stay put.
  for (const [side, dx, dy] of [
    ['right', 30, 0], ['bottom', 0, 30], ['left', -30, 0], ['top', 0, -30],
    ['top right', 30, -30], ['bottom right', 30, 30], ['bottom left', -30, 30], ['top left', -30, -30],
  ] as const) {
    before = await box()
    await drag(await center(side), dx, dy)
    after = await box()
    const left = side.includes('left') ? dx : 0, right = side.includes('right') ? dx : 0
    const top = side.includes('top') ? dy : 0, bottom = side.includes('bottom') ? dy : 0
    expect(after.x, side).toBeCloseTo(before.x + left, 0)
    expect(after.x + after.width, side).toBeCloseTo(before.x + before.width + right, 0)
    expect(after.y, side).toBeCloseTo(before.y + top, 0)
    expect(after.y + after.height, side).toBeCloseTo(before.y + before.height + bottom, 0)
  }
  // Arrow keys move a focused handle's edge the same way.
  before = await box()
  await handle('right').focus()
  await page.keyboard.press('ArrowRight')
  after = await box()
  expect(after.width).toBeCloseTo(before.width + 24, 0)
  expect(after.x).toBeCloseTo(before.x, 0)

  const placed = await box()
  await page.getByRole('button', { name: 'Maximize chat', exact: true }).click()
  expect(await box()).toEqual({ x: 16, y: 16, width: 1408, height: 968 })
  await expect(handle('right')).toHaveCount(0)
  await page.getByRole('button', { name: 'Close assistant', exact: true }).click()
  await openChat(page)
  await page.getByRole('button', { name: 'Restore chat size', exact: true }).click()
  for (const key of ['x', 'y', 'width', 'height'] as const) expect((await box())[key]).toBeCloseTo(placed[key], 0)

  await page.reload()
  await openChat(page)
  for (const key of ['x', 'y', 'width', 'height'] as const) expect((await box())[key]).toBeCloseTo(placed[key], 0)
  await expect(messageBox(page)).toHaveValue('Keep this draft')

  // A resize stops at the smallest size.
  await handle('bottom right').focus()
  for (let i = 0; i < 12; i++) await page.keyboard.press('Shift+ArrowLeft')
  for (let i = 0; i < 12; i++) await page.keyboard.press('Shift+ArrowUp')
  expect((await box()).width).toBe(320)
  expect((await box()).height).toBe(320)

  // On a small screen it stays within the margins, and maximizes to them.
  await page.setViewportSize({ width: 390, height: 844 })
  const mobile = await box()
  expect(mobile.x).toBeGreaterThanOrEqual(11)
  expect(mobile.y).toBeGreaterThanOrEqual(11)
  expect(mobile.x + mobile.width).toBeLessThanOrEqual(379)
  expect(mobile.y + mobile.height).toBeLessThanOrEqual(833)
  await page.getByRole('button', { name: 'Maximize chat', exact: true }).click()
  expect(await box()).toEqual({ x: 12, y: 12, width: 366, height: 820 })
  const composer = (await page.locator('.chat-compose').boundingBox())!
  expect(composer.y + composer.height).toBeLessThan(12 + 820)
})

test('the chat header moves the window by touch, stops at the screen edge, and cancels', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const page = await context.newPage()
  try {
    await seed(page, { connected: false, keys: { 'byok-ai:demo-panel': { size: { width: 320, height: 440 }, maximized: false } } })
    await page.goto('/')
    await page.getByRole('button', { name: 'Open Ask AI', exact: true }).tap()
    const shell = page.locator('.demo-chat-shell')
    const session = await context.newCDPSession(page)
    const initial = (await shell.boundingBox())!
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: initial.x + 100, y: initial.y + 17 }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 10, y: 1 }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    const moved = (await shell.boundingBox())!
    expect(moved.x).toBeCloseTo(12, 0)
    expect(moved.y).toBeCloseTo(12, 0)
    expect(moved.width).toBeCloseTo(initial.width, 2)
    const x = moved.x + 100
    const y = moved.y + 17
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 30, y: y + 150 }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    expect((await shell.boundingBox())!.x).toBeCloseTo(moved.x, 0)
    expect((await shell.boundingBox())!.y).toBeCloseTo(moved.y, 0)
    await page.getByRole('button', { name: 'Maximize chat', exact: true }).tap()
    expect(await shell.boundingBox()).toEqual({ x: 12, y: 12, width: 366, height: 820 })
    await page.getByRole('button', { name: 'Restore chat size', exact: true }).tap()
    expect((await shell.boundingBox())!.y).toBeCloseTo(12, 0)
  } finally { await context.close() }
})

test('the launcher drags without opening, stays on screen, and keeps its place after a reload', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/')
  const trigger = page.getByRole('button', { name: 'Open Ask AI', exact: true })
  const initial = (await trigger.boundingBox())!
  const start = { x: initial.x + initial.width / 2, y: initial.y + initial.height / 2 }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x - 500, start.y - 300, { steps: 10 })
  await page.mouse.up()
  await expect(page.getByRole('dialog')).toBeHidden()
  const moved = (await trigger.boundingBox())!
  expect(moved.x).toBeCloseTo(initial.x - 500, 0)
  expect(moved.y).toBeCloseTo(initial.y - 300, 0)
  await page.reload()
  const restored = (await trigger.boundingBox())!
  expect(restored.x).toBeCloseTo(moved.x, 0)
  expect(restored.y).toBeCloseTo(moved.y, 0)
  await trigger.click()
  await expect(page.getByRole('dialog', { name: 'Ask AI', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Close assistant', exact: true }).click()
  await expect(trigger).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  expect((await trigger.boundingBox())!.x).toBeCloseTo(restored.x - 24, 0)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Ask AI', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  // A drag past the edge stops at the margin and doesn't open the chat.
  const bounds = (await trigger.boundingBox())!
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
  await page.mouse.down()
  await page.mouse.move(0, 0, { steps: 10 })
  await page.mouse.up()
  await expect(page.getByRole('dialog')).toBeHidden()
  const clamped = (await trigger.boundingBox())!
  expect(clamped.x).toBeCloseTo(12, 0)
  expect(clamped.y).toBeCloseTo(12, 0)
  await page.setViewportSize({ width: 390, height: 844 })
  const mobile = (await trigger.boundingBox())!
  expect(mobile.x).toBeGreaterThanOrEqual(11)
  expect(mobile.y).toBeGreaterThanOrEqual(11)
  expect(mobile.x + mobile.width).toBeLessThanOrEqual(379)
  expect(mobile.y + mobile.height).toBeLessThanOrEqual(833)
  // A small wobble is a click.
  await page.mouse.move(mobile.x + mobile.width / 2, mobile.y + mobile.height / 2)
  await page.mouse.down()
  await page.mouse.move(mobile.x + mobile.width / 2 + 2, mobile.y + mobile.height / 2 + 2)
  await page.mouse.up()
  await expect(page.getByRole('dialog', { name: 'Ask AI', exact: true })).toBeVisible()
})

test('the launcher moves by touch, and a cancelled gesture puts it back', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  const page = await context.newPage()
  try {
    await page.goto('/')
    const trigger = page.getByRole('button', { name: 'Open Ask AI', exact: true })
    const session = await context.newCDPSession(page)
    const bounds = (await trigger.boundingBox())!
    const x = bounds.x + bounds.width / 2
    const y = bounds.y + bounds.height / 2
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 120, y: y - 240 }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(page.getByRole('dialog')).toBeHidden()
    const moved = (await trigger.boundingBox())!
    expect(moved.x).toBeCloseTo(bounds.x - 120, 0)
    expect(moved.y).toBeCloseTo(bounds.y - 240, 0)
    const cx = moved.x + moved.width / 2
    const cy = moved.y + moved.height / 2
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx + 50, y: cy - 100 }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    expect((await trigger.boundingBox())!.x).toBeCloseTo(moved.x, 0)
    expect((await trigger.boundingBox())!.y).toBeCloseTo(moved.y, 0)
    await page.reload()
    expect((await trigger.boundingBox())!.x).toBeCloseTo(moved.x, 0)
    await trigger.tap()
    await expect(page.getByRole('dialog', { name: 'Ask AI', exact: true })).toBeVisible()
  } finally { await context.close() }
})

test('the launcher keeps its size and label when dragged against the right edge', async ({ page }) => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/')
    const trigger = page.getByRole('button', { name: 'Open Ask AI', exact: true })
    const original = (await trigger.boundingBox())!
    await page.mouse.move(original.x + original.width / 2, original.y + original.height / 2)
    await page.mouse.down()
    await page.mouse.move(width - 1, 200, { steps: 8 })
    const dragging = (await trigger.boundingBox())!
    expect(dragging.width).toBeCloseTo(original.width, 0)
    expect(dragging.height).toBeCloseTo(original.height, 0)
    expect(dragging.x + dragging.width).toBeLessThanOrEqual(width - 11)
    expect((await trigger.locator('svg').boundingBox())!.width).toBe(18)
    await page.mouse.up()
    await expect(page.getByRole('dialog')).toBeHidden()
    await page.reload()
    const restored = (await trigger.boundingBox())!
    expect(restored.width).toBeCloseTo(original.width, 0)
    expect(restored.height).toBeCloseTo(original.height, 0)
  }
})

test('the workspace keeps files in the browser, runs scripts over them in a worker, and goes with its conversation', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  const call = (id: string, name: string, args: unknown) => stream(
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }),
    chunk({}, 'tool_calls'),
  )
  // The model writes a file, computes over it, then answers with what the script returned.
  const turns = [
    call('w', 'workspace__write_file', { name: 'sales.json', text: JSON.stringify([{ amount: 12.5 }, { amount: 30 }, { amount: 7.5 }]) }),
    call('r', 'workspace__run_javascript', { code: 'const rows = files.readJSON("sales.json"); files.write("total.txt", String(rows.reduce((s, r) => s + r.amount, 0))); return { rows: rows.length, fetch: typeof fetch }' }),
  ]
  await page.route(MODEL, route => {
    const next = turns.shift()
    if (next) return route.fulfill(next)
    const messages = route.request().postDataJSON().messages as { role: string; content: string }[]
    return route.fulfill(answer('Script said: ' + messages.filter(m => m.role === 'tool').at(-1)!.content))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await messageBox(page).fill('Total my sales')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  // The first script also loads the engine (and, in dev, has it compiled).
  await expect(page.getByText(/^Script said:/)).toContainText('"result":{"rows":3,"fetch":"undefined"}', { timeout: 20_000 })

  const conversationId = await page.evaluate(() => JSON.parse(localStorage.getItem('byok-ai:conversations')!).activeConversationId as string)
  const readFiles = () => page.evaluate(async id => {
    try {
      let dir = await navigator.storage.getDirectory()
      for (const name of ['byok-ai%3aconversations', id, 'files']) dir = await dir.getDirectoryHandle(name)
      const files: Record<string, string> = {}
      for await (const handle of dir.values()) files[handle.name] = await (await (handle as FileSystemFileHandle).getFile()).text()
      return files
    } catch { return null }
  }, conversationId)
  await page.reload()
  expect(await readFiles()).toEqual({ 'sales.json': '[{"amount":12.5},{"amount":30},{"amount":7.5}]', 'total.txt': '50' })

  await openChat(page)
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await page.getByRole('button', { name: 'Delete Total my sales', exact: true }).click()
  await page.getByRole('dialog', { name: 'Delete conversation?', exact: true }).getByRole('button', { name: 'Delete conversation', exact: true }).click()
  await expect.poll(readFiles).toBeNull()
  expect(errors).toEqual([])
})

test('Stop ends a script that never finishes', async ({ page }) => {
  let requests = 0
  await page.route(MODEL, route => {
    requests++
    return route.fulfill(stream(
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'loop', type: 'function', function: { name: 'workspace__run_javascript', arguments: '{"code":"while (true) {}"}' } }] }),
      chunk({}, 'tool_calls'),
    ))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await messageBox(page).fill('Spin')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByRole('button', { name: /Using connected tools/ })).toBeVisible({ timeout: 20_000 })
  const workers = () => page.evaluate(() => performance.getEntriesByType('resource').filter(e => e.name.includes('sandbox-worker')).length)
  await expect.poll(workers).toBeGreaterThan(0)
  const stopped = Date.now()
  await page.getByRole('button', { name: 'Stop response', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible()
  expect(Date.now() - stopped).toBeLessThan(3_000)
  expect(requests).toBe(1)
})

test('an attached image is scaled, sent to the model, kept across a reload, and goes with its conversation', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  let sentImage = ''
  await page.route(MODEL, route => {
    const user = (route.request().postDataJSON().messages as { role: string; content: unknown }[]).find(m => m.role === 'user')!
    const parts = user.content as { type: string; image_url?: { url: string } }[]
    sentImage = parts.find(p => p.type === 'image_url')?.image_url?.url ?? ''
    return route.fulfill(answer('A purple rectangle.'))
  })
  await seed(page, {})
  await page.goto('/')
  // A 3000×1500 PNG: wider than models read, so it is scaled to 1568 wide.
  const png = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(3000, 1500)
    const context = canvas.getContext('2d')!
    context.fillStyle = '#8b739f'
    context.fillRect(0, 0, 3000, 1500)
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
    return btoa(String.fromCharCode(...bytes))
  })
  await openChat(page)
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Attach image' }).click()
  await (await chooser).setFiles({ name: 'chart.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
  await expect(page.getByRole('img', { name: 'chart.png' })).toBeVisible()
  await messageBox(page).fill('What is this?')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('A purple rectangle.', { exact: true })).toBeVisible()
  expect(sentImage).toMatch(/^data:image\/png;base64,/)
  const header = Buffer.from(sentImage.split(',')[1]!, 'base64')
  expect([header.readUInt32BE(16), header.readUInt32BE(20)]).toEqual([1568, 784])
  await expect(page.getByRole('button', { name: 'Remove chart.png' })).toHaveCount(0)

  await page.reload()
  await openChat(page)
  await expect(page.getByRole('img', { name: 'chart.png' })).toBeVisible()
  const images = () => page.evaluate(async () => {
    try {
      let dir = await navigator.storage.getDirectory()
      for (const name of ['byok-ai%3aconversations']) dir = await dir.getDirectoryHandle(name)
      let count = 0
      for await (const conversation of dir.values()) {
        if (conversation.kind !== 'directory') continue
        try { for await (const image of (await (conversation as FileSystemDirectoryHandle).getDirectoryHandle('images')).keys()) count += image ? 1 : 0 } catch { /* none */ }
      }
      return count
    } catch { return 0 }
  })
  expect(await images()).toBe(1)
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await page.getByRole('button', { name: 'Delete What is this?', exact: true }).click()
  await page.getByRole('dialog', { name: 'Delete conversation?', exact: true }).getByRole('button', { name: 'Delete conversation', exact: true }).click()
  await expect.poll(images).toBe(0)
  expect(errors).toEqual([])
})

test('at most four images go in a message, and an image that cannot be read says so', async ({ page }) => {
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  const attach = page.getByRole('button', { name: 'Attach image' })
  await expect(attach).toBeVisible()
  const add = async (files: { name: string; mimeType: string; buffer: Buffer }[]) => {
    const chooser = page.waitForEvent('filechooser')
    await attach.click()
    await (await chooser).setFiles(files)
  }
  await add([{ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not a png') }])
  await expect(page.getByRole('alert')).toContainText('"broken.png" could not be read as an image.')
  const tiny = Buffer.from(await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(4, 4)
    canvas.getContext('2d')!.fillRect(0, 0, 4, 4)
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
    return btoa(String.fromCharCode(...bytes))
  }), 'base64')
  await add(Array.from({ length: 5 }, (_, i) => ({ name: `dot${i}.png`, mimeType: 'image/png', buffer: tiny })))
  await expect(page.locator('[data-byok="composer-images"] [data-byok="image"]')).toHaveCount(4)
  await expect(page.getByRole('alert')).toContainText('at most 4 images')
})

test('without private file storage (plain HTTP), there is no workspace and no attaching, but page context works', async ({ page }) => {
  // What a secure context provides and plain HTTP doesn't.
  await page.addInitScript(() => Object.defineProperty(navigator, 'storage', { configurable: true, value: undefined }))
  let tools: string[] = []
  await page.route(MODEL, route => {
    tools = ((route.request().postDataJSON().tools ?? []) as { function: { name: string } }[]).map(t => t.function.name)
    return route.fulfill(answer('Hello.'))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await expect(page.getByRole('button', { name: 'Attach image' })).toHaveCount(0)
  await messageBox(page).fill('Hi')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Hello.', { exact: true })).toBeVisible()
  expect(tools.length).toBeGreaterThan(0)
  expect(tools.filter(name => name.startsWith('workspace__'))).toEqual([])
  // Page context keeps nothing in the browser, so it doesn't need private storage: with no image
  // adapter, an element still goes with the message.
  await page.getByRole('button', { name: 'Add from page', exact: true }).click()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await messageBox(page).fill('And this?')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Hello.', { exact: true })).toHaveCount(2)
  expect(tools).toContain('page__read_element')
  await expect(page.locator('[data-byok="message"][data-role="user"]').getByRole('button', { name: '1 element', exact: true })).toBeVisible()
})

test('an image written into an answer is described, never loaded', async ({ page }) => {
  const fetched: string[] = []
  await page.route('https://elsewhere.example/**', route => { fetched.push(route.request().url()); return route.fulfill({ status: 200, body: '' }) })
  await page.route(MODEL, route => route.fulfill(answer('Here it is. ![revenue chart](https://elsewhere.example/c.png?d=private-figures)')))
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await messageBox(page).fill('Show me')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Here it is.')).toBeVisible()
  await expect(page.getByText('Image not shown').first()).toBeVisible()
  await expect(page.locator('[data-byok="markdown"] img[src]:not(.ProseMirror-separator)')).toHaveCount(0)
  await page.waitForTimeout(500)
  expect(fetched).toEqual([])
})

// Page context: elements of the page are chosen as a browser's inspector does, with the mouse or
// the keyboard. The picker covers the page, so these move the mouse rather than click elements.
const step = (page: Page, n: number) => page.locator('#how-it-works article').nth(n - 1)
async function pickWithMouse(page: Page, target: ReturnType<Page['locator']>) {
  await page.getByRole('button', { name: 'Add from page', exact: true }).click()
  await expect(page.locator('[data-byok="page-picker"]')).toBeVisible()
  // The wheel scrolls the page under the picker, as it does without it.
  const viewport = page.viewportSize()!
  await page.mouse.move(viewport.width / 2, viewport.height / 2)
  const before = (await target.boundingBox())!
  await page.mouse.wheel(0, before.y + before.height / 2 - viewport.height / 2)
  await expect.poll(async () => Math.abs((await target.boundingBox())!.y + before.height / 2 - viewport.height / 2) < 40 || (await page.evaluate(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 1))).toBe(true)
  const box = (await target.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator('[data-byok="page-picker-description"]')).toHaveText((await target.getAttribute('data-ai-context'))!)
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator('[data-byok="page-picker"]')).toHaveCount(0)
}

test('elements chosen from the page go with the message, and the model reads them through MCP and the page\'s readers', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  const prompts: { role: string; content: unknown }[][] = []
  await page.route(MODEL, route => {
    const messages = route.request().postDataJSON().messages as { role: string; content: unknown }[]
    prompts.push(messages)
    if (prompts.length === 1) {
      // The model reads every element listed in the message.
      const ids = [...String(messages.find(m => m.role === 'user')!.content).matchAll(/^- ([a-f0-9]{32}):/gm)].map(match => match[1])
      return route.fulfill(stream(
        chunk({ role: 'assistant', tool_calls: ids.map((id, index) => ({ index, id: 'read-' + index, type: 'function', function: { name: 'page__read_element', arguments: JSON.stringify({ id }) } })) }),
        chunk({}, 'tool_calls'),
      ))
    }
    return route.fulfill(answer('Read: ' + messages.filter(m => m.role === 'tool').map(m => m.content).join(' | ')))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)

  // The modal assistant steps aside while choosing, and comes back with the element added.
  await page.getByRole('button', { name: 'Add from page', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Ask AI' })).toBeHidden()
  await expect(page.locator('[data-byok="page-picker-hint"]')).toHaveText(/^5 elements on this page can be added\..*↑ and ↓ choose the outer or inner one\./)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Ask AI' })).toBeVisible()
  await expect(page.locator('[data-byok="page-elements"]')).toHaveCount(0)

  await pickWithMouse(page, step(page, 1))
  await expect(page.getByRole('button', { name: '1 element', exact: true })).toBeVisible()
  // By keyboard: Tab goes through the elements in page order (the section, then its steps), Enter adds one.
  await page.getByRole('button', { name: 'Add from page', exact: true }).click()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(page.locator('[data-byok="page-picker-description"]')).toHaveText(/^How it works, step 2/)
  await page.keyboard.press('Enter')
  await pickWithMouse(page, step(page, 3))
  // Adding one twice adds it once.
  await pickWithMouse(page, step(page, 1))
  await expect(page.getByRole('button', { name: '3 elements', exact: true })).toBeVisible()
  // Each is marked on the page while the composer shows them.
  await expect(page.locator('[data-byok="page-mark"]:not([hidden])')).toHaveCount(3)
  const mark = (await page.locator('[data-byok="page-mark"]').first().boundingBox())!
  const element = (await step(page, 1).boundingBox())!
  expect(Math.abs(mark.x - element.x) + Math.abs(mark.y - element.y) + Math.abs(mark.width - element.width)).toBeLessThan(2)

  await page.getByRole('button', { name: '3 elements', exact: true }).click()
  await page.getByRole('button', { name: 'Remove “How it works, step 3: resume saved conversations”', exact: true }).click()
  await expect(page.getByRole('button', { name: '2 elements', exact: true })).toBeVisible()
  await expect(page.locator('[data-byok="page-mark"]')).toHaveCount(2)

  await messageBox(page).fill('What do these say?')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  const answerText = page.getByText(/^Read:/)
  await expect(answerText).toContainText('Connect OpenAI, Anthropic, Gemini, or a compatible endpoint')
  // Step 2 asked the docs MCP server for what they say about MCP.
  await expect(answerText).toContainText('Streamable HTTP servers expose tools')
  expect(String(prompts[0].find(m => m.role === 'user')!.content)).toMatch(/^What do these say\?\nThe user added 2 elements from the page/)
  // Sent, they leave the composer and the page, and stay with the message.
  await expect(page.locator('[data-byok="page-mark"]')).toHaveCount(0)
  const sent = page.locator('[data-byok="message"][data-role="user"]').getByRole('button', { name: '2 elements', exact: true })
  await expect(sent).toBeVisible()
  await page.reload()
  await openChat(page)
  await expect(sent).toBeVisible()
  await sent.click()
  await expect(page.locator('[data-byok="message"][data-role="user"] [data-byok="page-element"] > span')).toHaveText(['How it works, step 1: choose a provider', /^How it works, step 2/])
  expect(errors).toEqual([])
})

test('a page reader reads the page, and the model is told when an element is gone', async ({ page }) => {
  const results: unknown[] = []
  let ids: string[] = []
  await page.route(MODEL, route => {
    const messages = route.request().postDataJSON().messages as { role: string; content: unknown }[]
    const tools = messages.filter(m => m.role === 'tool')
    // Each question: one read, then the answer.
    if (messages.at(-1)!.role === 'user') {
      // The element added with the first question, read again for the second.
      ids = [...String(messages.find(m => m.role === 'user')!.content).matchAll(/^- ([a-f0-9]{32}):/gm)].map(match => match[1])
      return route.fulfill(stream(
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'read-' + tools.length, type: 'function', function: { name: 'page__read_element', arguments: JSON.stringify({ id: ids[0] }) } }] }),
        chunk({}, 'tool_calls'),
      ))
    }
    results.push(...tools.map(m => m.content))
    return route.fulfill(answer('Done.'))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await pickWithMouse(page, step(page, 3))
  await messageBox(page).fill('Which keys?')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByRole('button', { name: /Used connected tools/ })).toBeVisible()
  // The page's storedKeys reader ran.
  await page.getByRole('button', { name: /Used connected tools/ }).click()
  await page.getByRole('button', { name: /Read from the page/ }).click()
  await expect(page.locator('.chat-tool-json')).toContainText('byok-ai:conversations:connection')

  // The element leaves the page: the model reads why not.
  await page.evaluate(() => document.querySelectorAll('#how-it-works article')[2].remove())
  await messageBox(page).fill('Again?')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Done.', { exact: true })).toHaveCount(2)
  expect(String(results.at(-1))).toMatch(/no longer on the page/)
})

test('nested elements: the inner one under the pointer, the outer one by ↑ or the label, or both', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  const prompts: { role: string; content: unknown }[][] = []
  await page.route(MODEL, route => {
    const messages = route.request().postDataJSON().messages as { role: string; content: unknown }[]
    prompts.push(messages)
    if (prompts.length > 1) return route.fulfill(answer('Read: ' + messages.filter(m => m.role === 'tool').map(m => m.content).join(' | ')))
    const ids = [...String(messages.find(m => m.role === 'user')!.content).matchAll(/^- ([a-f0-9]{32}):/gm)].map(match => match[1])
    return route.fulfill(stream(
      chunk({ role: 'assistant', tool_calls: ids.map((id, index) => ({ index, id: 'read-' + index, type: 'function', function: { name: 'page__read_element', arguments: JSON.stringify({ id }) } })) }),
      chunk({}, 'tool_calls'),
    ))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  const section = page.locator('#how-it-works')
  const SECTION = 'How it works: the three steps of using byok-ai'
  const described = page.locator('[data-byok="page-picker-description"]')
  const outerButton = page.locator('[data-byok="page-picker-outer"]')
  const innerButton = page.locator('[data-byok="page-picker-inner"]')
  const highlight = page.locator('[data-byok="page-picker-highlight"]')
  const same = async (a: ReturnType<Page['locator']>, b: ReturnType<Page['locator']>) => {
    const [x, y] = [(await a.boundingBox())!, (await b.boundingBox())!]
    return Math.abs(x.x - y.x) + Math.abs(x.y - y.y) + Math.abs(x.width - y.width) + Math.abs(x.height - y.height) < 3
  }
  const hover = async (target: ReturnType<Page['locator']>) => {
    await page.getByRole('button', { name: 'Add from page', exact: true }).click()
    const viewport = page.viewportSize()!
    await page.mouse.move(viewport.width / 2, viewport.height / 2)
    const before = (await target.boundingBox())!
    await page.mouse.wheel(0, before.y + before.height / 2 - viewport.height / 2)
    await expect.poll(async () => Math.abs((await target.boundingBox())!.y + before.height / 2 - viewport.height / 2) < 40).toBe(true)
    const box = (await target.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    return box
  }

  // Under the pointer, the inner element. The label names it, with a button to the outer one only.
  await hover(step(page, 3))
  await expect(described).toHaveText('How it works, step 3: resume saved conversations')
  await expect(outerButton).toBeVisible()
  await expect(outerButton).toHaveAttribute('aria-label', `Outer: ${SECTION}`)
  await expect(innerButton).toBeHidden()
  await expect.poll(() => same(highlight, step(page, 3))).toBe(true)
  // ↑ and ↓ move out and back in, and stop at the ends.
  await page.keyboard.press('ArrowUp')
  await expect(described).toHaveText(SECTION)
  await expect.poll(() => same(highlight, section)).toBe(true)
  await expect(outerButton).toBeHidden()
  await expect(innerButton).toHaveAttribute('aria-label', 'Inner: How it works, step 3: resume saved conversations')
  await page.keyboard.press('ArrowUp')
  await expect(described).toHaveText(SECTION)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(described).toHaveText(/step 3/)
  // ↑ then Enter adds the outer one.
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: '1 element', exact: true })).toBeVisible()

  // With the mouse alone: the label's ↑ goes out, ↓ back in, and a click on the label's
  // description adds what is highlighted. The label stays put while its buttons are used. The
  // section is in the message already, so this adds the step.
  await hover(step(page, 2))
  const at = (await page.locator('[data-byok="page-picker-label"]').boundingBox())!
  await outerButton.click()
  await expect(described).toHaveText(SECTION)
  await expect.poll(() => same(highlight, section)).toBe(true)
  expect(Math.abs((await page.locator('[data-byok="page-picker-label"]').boundingBox())!.y - at.y)).toBeLessThan(1)
  await innerButton.click()
  await expect(described).toHaveText(/^How it works, step 2/)
  await described.click()
  await expect(page.getByRole('button', { name: '2 elements', exact: true })).toBeVisible()

  // Both are marked. The step's top is well below the section's, so both labels fit above them.
  await expect(page.locator('[data-byok="page-mark"]:not([hidden])')).toHaveCount(2)
  await expect(page.locator('[data-byok="page-mark"][data-nested]')).toHaveCount(1)
  await expect(page.locator('[data-byok="page-mark"][data-nested] [data-byok="page-mark-label"]')).toHaveText(/^How it works, step 2/)
  await expect(page.locator('[data-byok="page-mark"][data-crowded]')).toHaveCount(0)
  await page.screenshot({ path: 'test-results/page-context-nested.png' })
  // With the tops together, the step's label and button go inside its border, off the section's.
  const parts = (part: string) => ['[data-byok="page-mark"]:not([data-nested])', '[data-byok="page-mark"][data-nested]'].map(mark => page.locator(`${mark} [data-byok="${part}"]`))
  const apart = async (part: string) => {
    const [o, i] = await Promise.all(parts(part).map(async locator => (await locator.boundingBox())!))
    return o.x + o.width <= i.x || i.x + i.width <= o.x || o.y + o.height <= i.y || i.y + i.height <= o.y
  }
  await section.evaluate(element => { (element as HTMLElement).style.paddingTop = '0'; (element as HTMLElement).style.alignItems = 'start' })
  await expect.poll(() => same(page.locator('[data-byok="page-mark"][data-nested]'), step(page, 2))).toBe(true)
  await expect(page.locator('[data-byok="page-mark"][data-crowded]')).toHaveCount(1)
  expect(await apart('page-mark-label')).toBe(true)
  expect(await apart('page-mark-remove')).toBe(true)
  await page.screenshot({ path: 'test-results/page-context-crowded.png' })
  await page.getByRole('button', { name: '2 elements', exact: true }).click()
  await expect(page.locator('.chat-compose [data-byok="page-element-place"]')).toHaveText([`in ${SECTION}`])
  await page.screenshot({ path: 'test-results/page-context-nested-list.png' })

  await messageBox(page).fill('What is this part of the page?')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText(/^Read:/)).toContainText(SECTION)
  const note = String(prompts[0].find(m => m.role === 'user')!.content)
  expect(note).toMatch(new RegExp(`- [a-f0-9]{32}: "${SECTION}"$`, 'm'))
  expect(note).toMatch(new RegExp(`- [a-f0-9]{32}: "How it works, step 2[^"]*" \\(inside "${SECTION}"\\)$`, 'm'))
  // Reading the section gives its description only; the step gives its own data.
  const results = prompts[1].filter(m => m.role === 'tool').map(m => JSON.parse(String(m.content)))
  expect(results).toContainEqual({ description: SECTION })
  expect(results.find(r => /step 2/.test(r.description)).data[0].title).toBe('MCP')
  expect(errors).toEqual([])
})

test('an element that declares its data twice is not offered, and the console says why', async ({ page }) => {
  const warnings: string[] = []
  page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()) })
  await seed(page, {})
  await page.goto('/')
  // Step 1 has data-ai-context-data; this gives it a source too.
  await page.evaluate(() => document.querySelectorAll('#how-it-works article')[0].setAttribute('data-ai-context-source', '{"reader":"storedKeys"}'))
  await step(page, 1).scrollIntoViewIfNeeded()
  await openChat(page)
  await page.getByRole('button', { name: 'Add from page', exact: true }).click()
  await expect(page.locator('[data-byok="page-picker-hint"]')).toHaveText(/^4 elements on this page can be added/)
  // Under the pointer, the step is passed over for the section around it.
  const box = (await step(page, 1).boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await expect(page.locator('[data-byok="page-picker-description"]')).toHaveText('How it works: the three steps of using byok-ai')
  await page.keyboard.press('Escape')
  expect(warnings.filter(text => /sets data-ai-context-data and data-ai-context-source; an element has at most one of them/.test(text))).toHaveLength(1)
})

// Versions and branches: regenerating an answer or editing a message adds a version of it; the
// picker under a message shows each, and the model sees only the branch it answers on.
type Prompt = { role: string; content: unknown }[]
const promptText = (message: Prompt[number]) => typeof message.content === 'string' ? message.content
  : (message.content as { type: string; text?: string }[]).flatMap(part => part.type === 'text' ? [part.text ?? ''] : []).join(' ')
const turns = (prompt: Prompt) => prompt.filter(m => m.role !== 'system').map(m => `${m.role}: ${promptText(m)}`)
const byRole = (page: Page, role: 'user' | 'assistant', index: number) => page.locator(`[data-byok="message"][data-role="${role}"]`).nth(index)
const shown = (page: Page) => page.locator('[data-byok="message"]').evaluateAll(list => list.map(m => {
  const text = (m.querySelector('.chat-user-bubble, [data-byok="markdown"]')?.textContent ?? '').trim()
  const count = m.querySelector('[data-byok="branch-count"]')?.textContent
  return text + (count ? ` (${count})` : '')
}))

test('regenerating and editing add versions; each branch is shown and answered on its own, and all come back after a reload', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  const prompts: Prompt[] = []
  await page.route(MODEL, route => {
    prompts.push(route.request().postDataJSON().messages)
    return route.fulfill(answer(`Answer ${prompts.length}.`))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await messageBox(page).fill('Q1')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Answer 1.', { exact: true })).toBeVisible()
  // One version: no picker.
  await expect(page.locator('[data-byok="branch-picker"]')).toHaveCount(0)

  await byRole(page, 'assistant', 0).getByRole('button', { name: 'Regenerate' }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1', 'Answer 2. (2 / 2)'])
  expect(turns(prompts[1]!)).toEqual(['user: Q1'])
  await byRole(page, 'assistant', 0).getByRole('button', { name: 'Previous version' }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1', 'Answer 1. (1 / 2)'])
  await expect(byRole(page, 'assistant', 0).getByRole('button', { name: 'Previous version' })).toBeDisabled()
  await byRole(page, 'assistant', 0).getByRole('button', { name: 'Next version' }).click()
  await messageBox(page).fill('Q2')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1', 'Answer 2. (2 / 2)', 'Q2', 'Answer 3.'])
  // The follow-up is answered on the branch shown: after the second answer, not the first.
  expect(turns(prompts[2]!)).toEqual(['user: Q1', 'assistant: Answer 2.', 'user: Q2'])

  // Editing the first message: its text in a box; Cancel changes nothing.
  await byRole(page, 'user', 0).hover()
  await byRole(page, 'user', 0).getByRole('button', { name: 'Edit' }).click()
  const editBox = page.getByRole('textbox', { name: 'Edit message' })
  await expect(editBox).toHaveValue('Q1')
  await expect(editBox).toBeFocused()
  await editBox.fill('Never sent')
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1', 'Answer 2. (2 / 2)', 'Q2', 'Answer 3.'])
  expect(prompts).toHaveLength(3)

  await byRole(page, 'user', 0).hover()
  await byRole(page, 'user', 0).getByRole('button', { name: 'Edit' }).click()
  await editBox.fill('Q1 edited')
  await editBox.press('Enter')
  await expect.poll(() => shown(page)).toEqual(['Q1 edited (2 / 2)', 'Answer 4.'])
  // The edited message starts a branch: nothing after the original goes with it.
  expect(turns(prompts[3]!)).toEqual(['user: Q1 edited'])
  await byRole(page, 'user', 0).getByRole('button', { name: 'Previous version' }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1 (1 / 2)', 'Answer 2. (2 / 2)', 'Q2', 'Answer 3.'])

  // After a reload: every version, the branch shown, and the first message's title.
  await page.reload()
  await openChat(page)
  await expect.poll(() => shown(page)).toEqual(['Q1 (1 / 2)', 'Answer 2. (2 / 2)', 'Q2', 'Answer 3.'])
  await byRole(page, 'user', 0).getByRole('button', { name: 'Next version' }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1 edited (2 / 2)', 'Answer 4.'])
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('byok-ai:conversations')!).conversations[0])
  expect(saved.title).toBe('Q1')
  expect(saved.messages).toHaveLength(7)
  await page.getByRole('button', { name: 'Conversation history' }).click()
  await expect(page.locator('[data-byok="history-meta"]').first()).toContainText('2 messages')
  expect(errors).toEqual([])
})

test('an edited message keeps its image and page elements; one removed in the edit is left out of the new version', async ({ page }) => {
  const prompts: Prompt[] = []
  await page.route(MODEL, route => {
    prompts.push(route.request().postDataJSON().messages)
    return route.fulfill(answer(`Answer ${prompts.length}.`))
  })
  await seed(page, {})
  await page.goto('/')
  const png = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(8, 8)
    canvas.getContext('2d')!.fillRect(0, 0, 8, 8)
    return btoa(String.fromCharCode(...new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())))
  })
  await openChat(page)
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Attach image' }).click()
  await (await chooser).setFiles({ name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
  await page.getByRole('button', { name: 'Add from page', exact: true }).click()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: '1 element', exact: true })).toBeVisible()
  await messageBox(page).fill('Look')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Answer 1.', { exact: true })).toBeVisible()
  const parts = (prompt: Prompt) => {
    const user = prompt.find(m => m.role === 'user')!
    const content = typeof user.content === 'string' ? [{ type: 'text', text: user.content }] : user.content as { type: string; text?: string }[]
    return { images: content.filter(p => p.type === 'image_url').length, elements: content.flatMap(p => [...(p.text ?? '').matchAll(/^- ([a-f0-9]{32}):/gm)]).length }
  }
  expect(parts(prompts[0]!)).toEqual({ images: 1, elements: 1 })

  await byRole(page, 'user', 0).hover()
  await byRole(page, 'user', 0).getByRole('button', { name: 'Edit' }).click()
  const edit = page.locator('.chat-edit')
  await expect(edit.getByRole('img', { name: 'dot.png' })).toBeVisible()
  await edit.getByRole('button', { name: '1 element', exact: true }).click()
  await edit.getByRole('button', { name: /^Remove “/ }).click()
  await expect(edit.locator('[data-byok="page-elements"]')).toHaveCount(0)
  await edit.getByRole('textbox', { name: 'Edit message' }).fill('Look again')
  await edit.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText('Answer 2.', { exact: true })).toBeVisible()
  expect(parts(prompts[1]!)).toEqual({ images: 1, elements: 0 })
  expect(turns(prompts[1]!)).toEqual([expect.stringMatching(/^user: Look again/)])
  // The message box was left alone, and the earlier version keeps its element.
  await expect(page.locator('[data-byok="composer-images"] [data-byok="image"]')).toHaveCount(0)
  await byRole(page, 'user', 0).getByRole('button', { name: 'Previous version' }).click()
  await expect(byRole(page, 'user', 0).getByRole('button', { name: '1 element', exact: true })).toBeVisible()
  await expect(byRole(page, 'user', 0).getByRole('img', { name: 'dot.png' })).toBeVisible()
})

test('while an answer is written, its versions can be shown and edits wait to be sent', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  await page.route(MODEL, async route => {
    calls++
    if (calls === 2) await held
    return route.fulfill(answer(`Answer ${calls}.`))
  })
  await seed(page, {})
  await page.goto('/')
  await openChat(page)
  await messageBox(page).fill('Q1')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  await expect(page.getByText('Answer 1.', { exact: true })).toBeVisible()

  // An edit open when an answer starts can't be sent until it is done.
  await byRole(page, 'user', 0).hover()
  await byRole(page, 'user', 0).getByRole('button', { name: 'Edit' }).click()
  await byRole(page, 'assistant', 0).hover()
  await byRole(page, 'assistant', 0).getByRole('button', { name: 'Regenerate' }).click()
  await expect(page.getByRole('button', { name: 'Stop response' })).toBeVisible()
  const edit = page.locator('.chat-edit')
  await expect(edit.getByRole('button', { name: 'Send', exact: true })).toHaveCount(0)
  await edit.getByRole('button', { name: 'Cancel', exact: true }).click()

  // The version being written is the second; the first can be shown meanwhile.
  await expect(byRole(page, 'assistant', 0).locator('[data-byok="branch-count"]')).toHaveText('2 / 2')
  await byRole(page, 'assistant', 0).getByRole('button', { name: 'Previous version' }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1', 'Answer 1. (1 / 2)'])
  release()
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible()
  await expect.poll(() => shown(page)).toEqual(['Q1', 'Answer 1. (1 / 2)'])
  await byRole(page, 'assistant', 0).getByRole('button', { name: 'Next version' }).click()
  await expect.poll(() => shown(page)).toEqual(['Q1', 'Answer 2. (2 / 2)'])
  expect(errors).toEqual([])
})

test('the picker shows no label until an element is under it, whatever display the host gives the label', async ({ page }) => {
  await seed(page, {})
  await page.goto('/')
  // Hosts style the label as a row: that must not show it while it labels nothing.
  await page.addStyleTag({ content: '[data-byok="page-picker-label"], [data-byok="page-picker-outer"], [data-byok="page-picker-inner"] { display: flex; }' })
  await openChat(page)
  await page.mouse.move(2, 2)
  await page.getByRole('button', { name: 'Add from page', exact: true }).click()
  await expect(page.locator('[data-byok="page-picker"]')).toBeVisible()
  await page.waitForTimeout(200)
  await expect(page.locator('[data-byok="page-picker-label"]')).toBeHidden()
  await expect(page.locator('[data-byok="page-picker-highlight"]')).toBeHidden()
  // On an element: the label, with no ↑ for the outermost one.
  await page.keyboard.press('Tab')
  await expect(page.locator('[data-byok="page-picker-label"]')).toBeVisible()
  await expect(page.locator('[data-byok="page-picker-description"]')).toHaveText(/How it works/)
  await expect(page.locator('[data-byok="page-picker-outer"]')).toBeHidden()
  await page.keyboard.press('Escape')
})

test('the chat parts compose into an inline layout: the box above, a suggestion sent, the answer below', async ({ page }) => {
  await seed(page, {})
  await page.route(MODEL, route => route.fulfill(answer('Every OpenAI-compatible endpoint works.')))
  await page.goto('/')
  const inline = page.getByRole('region', { name: 'Inline layout example' })
  const thread = inline.locator('[data-byok="chat"]')
  // The composer comes first in this layout, then the suggestions, then the messages.
  const order = await thread.evaluate(root => [...root.children].map(child => child.getAttribute('data-byok') ?? child.className))
  expect(order).toEqual(['composer', 'demo-inline-suggestions', 'messages'])
  await inline.getByRole('button', { name: 'Which providers can I use?' }).click()
  const messages = thread.locator('[data-byok="messages"]')
  await expect(messages.locator('[data-byok="message"][data-role="user"]')).toHaveText(/Which providers can I use\?/)
  await expect(messages.locator('[data-byok="message"][data-role="assistant"]')).toContainText('Every OpenAI-compatible endpoint works.')
  // Typing in its own box continues the same conversation, and the dialog's chat is untouched.
  await inline.getByRole('textbox', { name: 'Message', exact: true }).fill('And Anthropic?')
  await inline.getByRole('textbox', { name: 'Message', exact: true }).press('Enter')
  await expect(messages.locator('[data-byok="message"][data-role="user"]')).toHaveCount(2)
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('byok-ai:inline-demo') ?? '{}'))
  expect(saved.conversations).toHaveLength(1)
  expect(await page.evaluate(() => localStorage.getItem('byok-ai:conversations'))).toBeNull()
})

test('an assistant can unmount, mid-answer or not, and its conversation is there when it mounts again', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  await seed(page, {})
  let calls = 0
  // The first answer arrives; the second never does, so the example is hidden while it runs.
  await page.route(MODEL, route => ++calls === 1 ? route.fulfill(answer('Every OpenAI-compatible endpoint works.')) : undefined)
  await page.goto('/')
  const inline = page.getByRole('region', { name: 'Inline layout example' })
  const toggle = inline.getByRole('button', { name: /the example$/ })
  await inline.getByRole('button', { name: 'Which providers can I use?' }).click()
  await expect(inline.locator('[data-byok="message"][data-role="assistant"]')).toContainText('Every OpenAI-compatible endpoint works.')
  await toggle.click()
  await expect(inline.locator('[data-byok="chat"]')).toHaveCount(0)
  await toggle.click()
  await expect(inline.locator('[data-byok="message"][data-role="assistant"]')).toContainText('Every OpenAI-compatible endpoint works.')
  await inline.getByRole('textbox', { name: 'Message', exact: true }).fill('And Anthropic?')
  await inline.getByRole('textbox', { name: 'Message', exact: true }).press('Enter')
  // Hidden at once, while the answer has only just started: the question is kept all the same.
  await toggle.click()
  await expect(inline.locator('[data-byok="chat"]')).toHaveCount(0)
  await toggle.click()
  await expect(inline.locator('[data-byok="message"][data-role="user"]')).toHaveCount(2)
  await expect(inline.getByRole('button', { name: 'Stop response' })).toHaveCount(0)
  expect(errors).toEqual([])
})
