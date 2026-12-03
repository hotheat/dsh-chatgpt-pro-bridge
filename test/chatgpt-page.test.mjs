import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

import { createDriver } from '../driver.js'
import { inspectPage, readReply, runHandoff, runRead, samplePageState, SELECTORS, stopGeneration, waitForComposer, waitForReply } from '../chatgpt-page.js'

// Execute the same page.evaluate callback as the browser against a small DOM fixture.
function node(tag, attrs = {}, { text = '', hidden = false, children = [] } = {}) {
  const element = {
    id: attrs.id || '',
    parentElement: null,
    children,
    get innerText() { return [text, ...children.map((child) => child.innerText)].filter(Boolean).join(' ') },
    getAttribute: (name) => attrs[name] ?? null,
    getClientRects: () => hidden ? [] : [{}],
    matches: (selectors) => selectors.split(',').some((selector) => {
      if (selector.trim().startsWith('#')) return attrs.id === selector.trim().slice(1)
      const [type, attribute, operator, value] = selector.trim().match(/^([\w*.\-]*)(?:\[([\w-]+)(?:([=*^]+)"([^"]+)")?\])?$/).slice(1)
      if (type.startsWith('.')) return (attrs.class || '').split(' ').includes(type.slice(1))
      if (type && type !== '*' && type !== tag) return false
      if (!attribute) return true
      if (!operator) return Object.hasOwn(attrs, attribute)
      if (operator === '=') return attrs[attribute] === value
      if (operator === '^=') return attrs[attribute]?.startsWith(value)
      return attrs[attribute]?.includes(value)
    }),
    closest(selectors) {
      return this.matches(selectors) ? this : this.parentElement?.closest(selectors) || null
    },
    querySelectorAll(selectors) {
      return children.flatMap((child) => [...(child.matches(selectors) ? [child] : []), ...child.querySelectorAll(selectors)])
    },
    querySelector(selectors) { return this.querySelectorAll(selectors)[0] || null },
  }
  for (const child of children) child.parentElement = element
  return element
}

const user = (id) => node('div', { 'data-message-author-role': 'user', 'data-message-id': id }, { text: 'question' })
const markdown = (text) => node('div', { 'data-markdown-text-style': 'assistant-message' }, { text })
const message = (id, children) => node('div', { 'data-message-author-role': 'assistant', 'data-message-id': id }, { children })
const article = (...children) => node('article', {}, { children })
const button = (label, hidden = false) => node('button', { 'aria-label': label }, { hidden })

function domEvaluate(callback, arg, ...children) {
  const document = node('main', {}, { children })
  document.body = { innerText: 'GPT-5.2', innerHTML: '<main></main>' }
  document.title = 'ChatGPT'
  const location = { href: 'https://chatgpt.com/c/probe' }
  const globals = { arg, document, location, getComputedStyle: () => ({ visibility: 'visible' }) }
  // Playwright serializes objects into the caller's realm.
  return JSON.parse(JSON.stringify(runInNewContext('(' + callback.toString() + ')(arg)', globals)))
}

function browserPage(t, {
  startUrl = 'https://chatgpt.com/', turns = () => [], evaluate, onPoll, clickError, canFocus = true,
} = {}) {
  let time = 0
  let url = startUrl
  let sent = false
  const events = []
  t.mock.method(Date, 'now', () => time)
  const page = {
    events,
    now: () => time,
    url: () => url,
    isClosed: () => false,
    async goto(target, options) {
      assert.deepEqual(options, { waitUntil: 'domcontentloaded' })
      events.push(['navigate', target])
      url = target
    },
    locator(selector) {
      const composer = selector.includes('prompt-textarea')
      assert.ok(composer || selector.includes('login-button'), 'read-only polling must not look up a stop control')
      return { filter: () => ({ first: () => ({
        isVisible: async () => composer,
        async click() {
          events.push('click composer')
          if (clickError) throw clickError
        },
        ...(canFocus ? { async focus() { events.push('focus composer') } } : {}),
      }) }) }
    },
    async $$(selector) { throw new Error('Unexpected fallback query: ' + selector) },
    async $(selector) {
      assert.ok(selector.includes('send-button'))
      return { async click() { sent = true; events.push(['send', time]) } }
    },
    keyboard: {
      async press(key) { events.push(key) },
      async insertText(text) { events.push(['insert', text, time]) },
    },
    async waitForTimeout(ms) { time += ms; onPoll?.() },
    evaluate: evaluate || (async (callback, arg) => domEvaluate(callback, arg, ...turns({ time, sent }))),
  }
  return page
}

for (const label of ['停止生成', 'Stop streaming', 'Stop generating']) {
  test('DOM sampling detects visible ' + label + ' and deduplicates conversation turns', async () => {
    const latest = message('a2', [markdown('answer')])
    const old = article(message('a1', [markdown('before')]))
    const latestTurn = article(latest, button('复制'))
    const page = { evaluate: async (callback, arg) => domEvaluate(callback, arg,
      article(user('u1')), old, article(user('u2')), latestTurn, button(label)) }
    assert.deepEqual(await samplePageState(page), {
      kind: 'dom', userCount: 2, assistantCount: 2, lastUserId: 'u2', lastAssistantId: 'a2',
      lastAssistantText: 'answer', lastAssistantHasActions: true, lastAssistantStreaming: true,
      assistantAfterLastUser: { id: 'a2', text: 'answer', hasActions: true, streaming: true }, statusHint: '',
    })
  })
}

test('DOM sampling distinguishes hidden controls, inline streaming, and a user turn without a reply', async () => {
  const stopped = () => button('停止生成', true)
  const copy = () => button('Copy', true)
  const reply = (streamingAttrs) => article(message('a', [node('span', streamingAttrs, { text: 'answer' })]), copy())
  const sample = (...children) => samplePageState({ evaluate: async (callback, arg) => domEvaluate(callback, arg, ...children) })
  const unconfirmed = await sample(article(user('u')), reply({}), stopped())
  assert.deepEqual(unconfirmed.assistantAfterLastUser, { id: 'a', text: 'answer', hasActions: false, streaming: false })
  for (const marker of [{ class: 'result-streaming' }, { 'data-is-streaming': 'true' }]) {
    assert.equal((await sample(article(user('u')), reply(marker))).assistantAfterLastUser.streaming, true)
  }
  assert.equal((await sample(reply({}), article(user('new')))).assistantAfterLastUser, null)
  const action = node('button', { 'data-testid': 'good-response-turn-action-button' })
  assert.equal((await sample(article(user('u')), article(message('a', [markdown('answer')]), action))).lastAssistantHasActions, true)
})

test('DOM status hints ignore answer prose and hidden alerts, and normalize and truncate status text', async () => {
  const prose = article(message('a', [
    markdown('Something went wrong with rate limit handling in this example'),
    node('span', {}, { text: 'network error example' }),
  ]))
  const hidden = node('div', { role: 'alert' }, { text: 'network error', hidden: true })
  const run = (...regions) => samplePageState({ evaluate: async (callback, arg) => domEvaluate(callback, arg, prose, hidden, ...regions) })
  assert.equal((await run()).statusHint, '')
  const alert = node('div', { role: 'alert' }, { text: '  Too many requests\n  ' + 'x'.repeat(200) })
  assert.equal((await run(alert)).statusHint, ('Too many requests ' + 'x'.repeat(200)).slice(0, 160))
  assert.equal((await run(article(user('u'), node('div', {}, { text: '自动审核   等待所有结果' })))).statusHint, '自动审核 等待所有结果')
})

test('DOM sampling rejects non-plain evaluate values and falls back to message handles', async () => {
  for (const value of [undefined, 'GPT-5.2', Object.assign([], { kind: 'dom' }), { kind: 'other' }]) {
    const messages = [{}]
    const result = await samplePageState({
      ...(value === undefined ? {} : { evaluate: async () => value }),
      $$: async () => messages,
      $: async (selector) => selector.includes('stop-button') ? {} : null,
    })
    assert.deepEqual(result, { kind: 'fallback', messages, streaming: true })
  }
})

const existingUrl = 'https://chatgpt.com/g/test/c/existing'
const answered = (id, text) => article(message(id, [markdown(text)]), button('Copy'))

test('handoff times out a wedged evaluate, clears the timer, and never falls back', { timeout: 1000 }, async (t) => {
  let rejectRead
  const pendingRead = new Promise((resolve, reject) => { rejectRead = reject })
  const page = browserPage(t, { startUrl: existingUrl, evaluate: async () => pendingRead })
  const evaluate = t.mock.method(page, 'evaluate')
  const fallback = t.mock.method(page, '$$')
  const schedule = t.mock.method(globalThis, 'setTimeout')
  const clear = t.mock.method(globalThis, 'clearTimeout')
  const controller = new AbortController()

  await assert.rejects(runHandoff(page, {
    brief: 'task', conversationUrl: existingUrl, pageReadTimeoutMs: 50, signal: controller.signal,
  }), { message: 'page read timed out after 50ms: evaluate', url: existingUrl })

  assert.equal(evaluate.mock.callCount(), 1)
  assert.equal(fallback.mock.callCount(), 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  const timer = schedule.mock.calls.find(({ arguments: args }) => args[1] === 50)
  assert.ok(timer)
  assert.ok(clear.mock.calls.some(({ arguments: args }) => args[0] === timer.result))
  // A result arriving after the deadline must still have a rejection handler.
  rejectRead(new Error('renderer disconnected late'))
  await new Promise(setImmediate)
})

test('handoff rejects a busy page before inserting text', async (t) => {
  const page = browserPage(t, { startUrl: existingUrl, turns: () => [button('Stop generating')] })
  page.waitForTimeout = async () => assert.fail('a busy page must fail without polling')
  await assert.rejects(runHandoff(page, { brief: 'task', conversationUrl: existingUrl }), {
    message: /chatgpt_bridge_read/,
    url: existingUrl,
  })
  assert.ok(!page.events.some(([event]) => event === 'insert' || event === 'send'))
})

test('handoff fails within the confirmation window when Enter does not register', async (t) => {
  const page = browserPage(t, {
    startUrl: existingUrl, turns: () => [article(user('u1')), answered('a1', 'old answer')],
  })
  const evaluate = t.mock.method(page, 'evaluate')
  page.$ = async () => null
  await assert.rejects(runHandoff(page, {
    brief: 'task', conversationUrl: existingUrl, sendConfirmTimeoutMs: 550, timeoutMs: 5000,
  }), { message: /send did not register/, url: existingUrl })
  assert.equal(page.events.filter((event) => event === 'Enter').length, 1)
  assert.equal(evaluate.mock.callCount(), 4)
  assert.equal(page.now(), 1050)
})

test('handoff accepts a new user turn from the final confirmation sample after the deadline', async (t) => {
  const page = browserPage(t, { startUrl: existingUrl, turns: ({ sent, time }) => [
    article(user('u1')), answered('a1', 'old answer'),
    ...(sent && time >= 801 ? [article(user('u2')), answered('a2', 'new answer')] : []),
  ] })
  const evaluate = page.evaluate
  page.evaluate = async (callback, arg) => {
    // The second confirmation sample starts at 750ms and finishes at 801ms, past the 800ms deadline.
    if (page.now() === 750) await page.waitForTimeout(51)
    return evaluate(callback, arg)
  }

  const result = await runHandoff(page, {
    brief: 'task', conversationUrl: existingUrl, sendConfirmTimeoutMs: 300, timeoutMs: 5000,
  })
  assert.equal(result.complete, true)
  assert.equal(result.answer, 'new answer')
})

test('handoff reports send confirmation expiry after a healthy slow sample', { timeout: 1000 }, async (t) => {
  const page = browserPage(t, { turns: () => [article(user('u1')), answered('a1', 'old answer')] })
  const evaluate = page.evaluate
  const wait = page.waitForTimeout
  // Start a final sample with 10ms left on the confirmation clock.
  page.waitForTimeout = (ms) => wait(ms === 500 ? ms : ms - 10)
  page.evaluate = async (callback, arg) => {
    if (page.events.some(([event]) => event === 'send')) {
      await wait(30)
    }
    return evaluate(callback, arg)
  }
  await assert.rejects(runHandoff(page, {
    brief: 'task', sendConfirmTimeoutMs: 120, pageReadTimeoutMs: 200,
  }), { message: 'send did not register (composer may be busy)' })
  assert.equal(page.now(), 640)
})

test('handoff reports the full read timeout for a wedged confirmation sample', { timeout: 1000 }, async (t) => {
  const page = browserPage(t)
  const evaluate = page.evaluate
  page.evaluate = (callback, arg) => page.events.some(([event]) => event === 'send')
    ? new Promise(() => {})
    : evaluate(callback, arg)

  await assert.rejects(runHandoff(page, {
    brief: 'task', sendConfirmTimeoutMs: 20, pageReadTimeoutMs: 50,
  }), { message: 'page read timed out after 50ms: evaluate' })
})

test('handoff times out a wedged send button click', { timeout: 1000 }, async (t) => {
  const page = browserPage(t)
  page.$ = async () => ({ click: () => new Promise(() => {}) })
  await assert.rejects(runHandoff(page, {
    brief: 'task', pageReadTimeoutMs: 50,
  }), { message: 'page read timed out after 50ms: click (send)' })
})

test('handoff waits for existing turns to hydrate and never returns their reply', async (t) => {
  const page = browserPage(t, { turns: ({ time, sent }) => [
    ...(time >= 250 ? [article(user('u1'))] : []), ...(time >= 750 ? [answered('a1', 'old answer')] : []),
    ...(sent ? [article(user('u2'))] : []),
  ] })
  const result = await runHandoff(page, { brief: 'task', conversationUrl: existingUrl, timeoutMs: 5000 })
  assert.deepEqual(page.events[0], ['navigate', existingUrl])
  assert.deepEqual(page.events.find(([name]) => name === 'insert'), ['insert', 'task', 1250])
  assert.equal(result.complete, false)
  assert.equal(result.answer, '')
})

test('handoff bounds the hydration wait and skips it when only fallback handles are available', async (t) => {
  const pending = browserPage(t, { turns: ({ sent }) => sent ? [article(user('u'))] : [] })
  await runHandoff(pending, { brief: 'task', conversationUrl: existingUrl, composerTimeoutMs: 300, timeoutMs: 1 })
  assert.deepEqual(pending.events.find(([name]) => name === 'insert'), ['insert', 'task', 300])
  t.mock.reset()
  const fallback = browserPage(t, { evaluate: async () => 'GPT-5.2' })
  fallback.$$ = async () => fallback.events.some(([event]) => event === 'send') ? [{ innerText: async () => 'answer' }] : []
  const lookup = fallback.$
  fallback.$ = async (selector) => selector.includes('stop-button') ? null : lookup(selector)
  await runHandoff(fallback, { brief: 'task', conversationUrl: existingUrl, timeoutMs: 1 })
  assert.deepEqual(fallback.events.find(([name]) => name === 'insert'), ['insert', 'task', 0])
})

test('handoff collects a reply after an increased user count or a changed last user id', async (t) => {
  for (const replace of [false, true]) {
    const page = browserPage(t, { startUrl: existingUrl, turns: ({ sent, time }) => {
      const registered = sent && (!replace || time >= 750)
      return [
        ...(!registered || !replace ? [article(user('u1')), answered('a1', 'old answer')] : []),
        ...(registered ? [article(user('u2')), answered('a2', 'new answer')] : []),
      ]
    } })
    const result = await runHandoff(page, { brief: 'task', conversationUrl: existingUrl, timeoutMs: 5000 })
    assert.equal(result.complete, true)
    assert.equal(result.answer, 'new answer')
    assert.equal(page.now(), replace ? 5550 : 5300)
    t.mock.reset()
  }
})

test('handoff does not confirm sending from assistant turns alone in a DOM sample', async (t) => {
  const page = browserPage(t, { startUrl: existingUrl, turns: ({ sent }) => [
    answered('a1', 'old answer'), ...(sent ? [answered('a2', 'new answer')] : []),
  ] })
  await assert.rejects(runHandoff(page, {
    brief: 'task', conversationUrl: existingUrl, sendConfirmTimeoutMs: 75,
  }), /send did not register/)
})

test('handoff does not confirm sending when an existing user turn gains an id', async (t) => {
  const page = browserPage(t, { turns: ({ sent }) => [
    article(user(sent ? 'u1' : undefined)), answered('a1', 'old answer'),
  ] })
  await assert.rejects(runHandoff(page, {
    brief: 'task', sendConfirmTimeoutMs: 120, timeoutMs: 100,
  }), /send did not register/)
})

for (const operation of ['handoff', 'read']) {
  test(`${operation} preserves a collected reply when model detection times out`, { timeout: 1000 }, async (t) => {
    const turns = [article(user('u1')), answered('a1', 'answer')]
    const page = browserPage(t, { turns: ({ sent }) => sent || operation === 'read' ? turns : [] })
    const evaluate = page.evaluate
    page.evaluate = (callback, arg) => arg ? evaluate(callback, arg) : new Promise(() => {})
    const run = operation === 'handoff' ? runHandoff : runRead
    const reply = await run(page, { brief: 'task', timeoutMs: 5000, pageReadTimeoutMs: 50 })
    assert.equal(reply.complete, true)
    assert.equal(reply.text, 'answer')
    assert.equal(reply.model, '')
  })
}

test('readReply without user markers requires both an increased assistant count and a new assistant id', async (t) => {
  for (const sameId of [true, false]) {
    const page = browserPage(t, { startUrl: existingUrl, turns: () => [
      answered('a1', 'old answer'), answered(sameId ? 'a1' : 'a2', 'new answer'),
    ] })
    const result = await readReply(page, { kind: 'dom', userCount: 0, assistantCount: 1, lastAssistantId: 'a1' }, 5000)
    assert.equal(result.complete, !sameId)
    assert.equal(result.text, sameId ? '' : 'new answer')
    t.mock.reset()
  }
})

test('handoff focuses the composer when clicking fails during reflow', async (t) => {
  const clickError = new Error('composer is not stable')
  const page = browserPage(t, { clickError, turns: ({ sent }) => sent ? [article(user('u')), answered('a', 'answer')] : [] })
  const result = await runHandoff(page, { brief: 'task', timeoutMs: 5000 })
  assert.equal(result.answer, 'answer')
  assert.deepEqual(page.events.slice(0, 2), ['click composer', 'focus composer'])
  t.mock.reset()
  const unableToFocus = browserPage(t, { clickError, canFocus: false })
  await assert.rejects(runHandoff(unableToFocus, { brief: 'task' }), clickError)
  assert.deepEqual(unableToFocus.events, ['click composer'])
})

test('driver.read navigates only when requested and reads the latest assistant directly', async (t) => {
  const page = browserPage(t, { turns: () => [article(user('first')), answered('a1', 'old answer'), answered('a2', 'latest')] })
  const driver = createDriver({
    profileDir: '/test/profile',
    fetchImpl: async () => ({ ok: true }),
    spawnImpl: () => assert.fail('must use the mock browser'),
    connectOverCDPImpl: async () => ({ isConnected: () => true, contexts: () => [{ pages: () => [page] }] }),
  })
  const result = await driver.read({ conversationUrl: existingUrl, timeoutMs: 5000 })
  assert.deepEqual(result, { text: 'latest', answer: 'latest', complete: true, streaming: false, url: existingUrl, characters: 6, model: 'GPT-5.2' })
  for (const conversationUrl of [undefined, existingUrl]) {
    assert.deepEqual(await driver.read({ conversationUrl, timeoutMs: 5000 }), result)
  }
  assert.deepEqual(page.events, [['navigate', existingUrl]])
})

test('runRead reports missing conversations and checks login after navigation', async (t) => {
  const page = browserPage(t, { startUrl: 'about:blank' })
  await assert.rejects(runRead(page), /当前没有可读取的 ChatGPT 对话/)
  await assert.rejects(runRead(page, { conversationUrl: 'https://chatgpt.com/auth/login' }), /还没登录 ChatGPT/)
})

test('runRead reports timeouts from both fallback queries with the conversation URL', { timeout: 1000 }, async (t) => {
  const pending = new Promise(() => {})
  const page = browserPage(t, { startUrl: existingUrl, evaluate: async () => 'GPT-5.2' })
  page.$$ = () => pending
  page.$ = () => assert.fail('stop lookup must not run after the assistant lookup times out')

  await assert.rejects(runRead(page, { pageReadTimeoutMs: 50 }), {
    message: 'page read timed out after 50ms: $$ (assistant)', url: existingUrl,
  })

  page.$$ = async () => []
  page.$ = () => pending
  await assert.rejects(runRead(page, { pageReadTimeoutMs: 50 }), {
    message: 'page read timed out after 50ms: $ (stop)', url: existingUrl,
  })
})

test('aborting read-only polling leaves chat generation running', async (t) => {
  const controller = new AbortController()
  const page = browserPage(t, { startUrl: existingUrl, onPoll: () => controller.abort('cancel read') })
  await assert.rejects(runRead(page, { signal: controller.signal }), {
    name: 'AbortError', message: 'cancel read', cancelled: true, url: existingUrl,
  })
  assert.deepEqual(page.events, [])
})

test('runRead keeps polling through recent activity until its hard timeout', async (t) => {
  const page = browserPage(t, { startUrl: existingUrl, turns: () => [answered('a', 'partial'), button('停止生成')] })
  const result = await runRead(page, {
    timeoutMs: 5000, activityGraceMs: 3500, maxTimeoutMs: 8000, lastActivityAt: page.now,
  })
  assert.equal(page.now(), 8000)
  assert.equal(result.complete, false)
  assert.equal(result.answer, 'partial')
  assert.deepEqual(page.events, [])
})

test('readReply can return DOM status for a pending user turn without returning an older reply', async (t) => {
  const page = browserPage(t, { turns: () => [answered('a1', 'history'), article(user('new')), button('停止生成'),
    node('div', { role: 'status' }, { text: 'Pro thinking' })] })
  const anchor = { kind: 'dom', userCount: 0, assistantCount: 1, lastAssistantId: 'a1' }
  const result = await readReply(page, anchor, 5000)
  assert.deepEqual(result, { text: '', complete: false, streaming: true, statusHint: 'Pro thinking' })
})

function replyPage(stateAt) {
  let time = 0
  return {
    now: () => time,
    async waitForTimeout(ms) { time += ms },
    async $$() {
      const state = stateAt(time)
      return state.text === undefined ? [] : [{ innerText: async () => state.text }]
    },
    async $() { return stateAt(time).streaming ? {} : null },
  }
}

test('reply completes only after text is stable and streaming has stopped', async () => {
  const page = replyPage((time) => ({ text: time < 3600 ? 'part' : 'done', streaming: time < 4800 }))
  const reply = await readReply(page, 0, 20000, page.now)
  assert.deepEqual(reply, { text: 'done', complete: true, streaming: false })
  assert.equal(page.now(), 7200)
})

test('12 seconds of stable text while streaming cannot complete a delegation', async () => {
  const page = replyPage((time) => ({ text: 'partial', streaming: time < 18000 }))
  const reply = await readReply(page, 0, 24000, page.now)
  assert.equal(page.now(), 18000)
  assert.deepEqual(reply, { text: 'partial', complete: true, streaming: false })
})

test('total timeout preserves partial reply text', async () => {
  const page = replyPage(() => ({ text: 'partial', streaming: true }))
  const reply = await readReply(page, 0, 20000, page.now)
  assert.equal(page.now(), 20000)
  assert.deepEqual(reply, { text: 'partial', complete: false, streaming: true })
})

test('timeout without a new assistant message cannot reuse an older answer', async () => {
  const page = replyPage(() => ({ text: 'old answer', streaming: false }))
  const reply = await readReply(page, 1, 2500, page.now)
  assert.deepEqual(reply, { text: '', complete: false, streaming: false })
})

async function simulateReply(sample, options = {}) {
  let time = 0
  const reply = await waitForReply({
    timeoutMs: 24000,
    now: () => time,
    wait: async (ms) => { time += ms },
    sample: async () => sample(time),
    ...options,
  })
  return { time, ...reply }
}

test('turn actions confirm completion, while unconfirmed text needs 15 seconds of stability', async () => {
  for (const [hasActions, time] of [[true, 4800], [undefined, 4800], [false, 16800]]) {
    const result = await simulateReply(() => ({ text: 'answer', streaming: false, hasActions }))
    assert.deepEqual(result, { time, text: 'answer', complete: true, streaming: false })
  }
})

test('recent MCP activity blocks unconfirmed completion but confirmed actions can finish', async () => {
  for (const [actionsAt, expected] of [[Infinity, 22800], [18000, 18000]]) {
    let activity = 0
    const result = await simulateReply((time) => {
      if (time === 7200) activity = time
      return { text: 'answer', streaming: false, hasActions: time >= actionsAt }
    }, { lastActivityAt: () => activity })
    assert.equal(result.complete, true)
    assert.equal(result.time, expected)
  }
})

test('streaming blocks even confirmed completion and timeout carries the current status', async () => {
  const result = await simulateReply(() => ({
    text: 'partial', streaming: true, hasActions: true, statusHint: '等待所有结果',
  }), { timeoutMs: 19000 })
  assert.deepEqual(result, { time: 19000, text: 'partial', complete: false, streaming: true, statusHint: '等待所有结果' })
})

test('idle and repeated text time out, while growth and MCP activity extend up to the hard cap', async () => {
  for (const [scenario, expected] of [['idle', 5000], ['repeat', 5000], ['growth', 8300], ['mcp', 7100], ['cap', 9000]]) {
    let activity = 0
    const result = await simulateReply((time) => {
      if (scenario === 'mcp' && time === 3600) activity = time
      if (scenario === 'cap') activity = time
      const text = scenario === 'idle' || scenario === 'mcp' ? ''
        : scenario === 'growth' && time >= 4800 ? 'partial answer'
          : scenario === 'growth' && time >= 3600 ? 'partial' : 'part'
      return { text, streaming: true, statusHint: 'Thinking' }
    }, { timeoutMs: 5000, activityGraceMs: 3500, maxTimeoutMs: 9000, lastActivityAt: () => activity })
    assert.equal(result.time, expected, scenario)
    assert.equal(result.complete, false)
    assert.equal(result.statusHint, 'Thinking')
  }
})

test('without both timeout extension options, activity preserves the baseline timeout', async () => {
  for (const options of [{}, { activityGraceMs: 15000 }, { maxTimeoutMs: 20000 }]) {
    const result = await simulateReply((time) => ({ text: String(time), streaming: true }), {
      timeoutMs: 5100, lastActivityAt: () => 4000, ...options,
    })
    assert.deepEqual(result, { time: 5100, text: '5100', complete: false, streaming: true })
  }
})

function fakePage({ stopVisible = true, clickError = false, onComposer, onKey, onSendLookup, onSend } = {}) {
  const events = []
  const timers = new Set()
  let beginPolling
  const polling = new Promise((resolve) => { beginPolling = resolve })
  const page = {
    events,
    polling,
    cleanup() { for (const timer of timers) clearTimeout(timer) },
    url: () => 'https://chatgpt.com/c/existing',
    async goto() { events.push('navigate') },
    locator(selector) {
      const stop = selector.includes('stop-button')
      const composer = selector.includes('prompt-textarea')
      const locator = {
        filter(options) {
          assert.deepEqual(options, { visible: true })
          return locator
        },
        first: () => locator,
        async isVisible() {
          if (composer) onComposer?.()
          return stop ? (typeof stopVisible === 'function' ? stopVisible() : stopVisible) : composer
        },
        async click() {
          events.push(stop ? 'stop' : 'composer')
          if (stop && clickError) throw new Error('button disappeared')
        },
      }
      return locator
    },
    keyboard: {
      async press(key) { events.push(key); onKey?.(key) },
      async insertText(text) { events.push(['insert', text]) },
    },
    async $$() { return events.includes('send') ? [{ innerText: async () => '回复' }] : [] },
    async $(selector) {
      if (selector.includes('send-button')) {
        onSendLookup?.()
        return { async click() { events.push('send'); onSend?.() } }
      }
      return null
    },
    async waitForTimeout(ms) {
      if (ms === 500) return
      beginPolling()
      await new Promise((resolve) => {
        const timer = setTimeout(() => { timers.delete(timer); resolve() }, ms)
        timers.add(timer)
      })
    },
  }
  return page
}

const cancelled = (message = '已取消') => (error) => {
  assert.equal(error.name, 'AbortError')
  assert.equal(error.cancelled, true)
  assert.equal(error.message, message)
  return true
}

test('stopGeneration clicks a visible stop button', async () => {
  const page = fakePage()
  assert.equal(await stopGeneration(page), true)
  assert.deepEqual(page.events, ['stop'])
})

test('stopGeneration returns false when no stop button is visible', async () => {
  const page = fakePage({ stopVisible: false })
  assert.equal(await stopGeneration(page), false)
  assert.deepEqual(page.events, [])
})

test('stopGeneration swallows click errors', async () => {
  assert.equal(await stopGeneration(fakePage({ clickError: true })), false)
})

test('stopGeneration returns false promptly when stop visibility hangs', { timeout: 1000 }, async () => {
  const page = fakePage({ stopVisible: () => new Promise(() => {}) })
  const started = performance.now()
  assert.equal(await stopGeneration(page, { waitMs: 5000, pageReadTimeoutMs: 50 }), false)
  assert.ok(performance.now() - started < 500, 'stop visibility must be bounded by the page read timeout')
})

test('stopGeneration returns false when the stop click hangs', { timeout: 1000 }, async () => {
  const page = fakePage()
  const locator = page.locator
  page.locator = (selector) => Object.assign(locator(selector), { click: () => new Promise(() => {}) })
  assert.equal(await stopGeneration(page, { pageReadTimeoutMs: 50 }), false)
})

test('stopGeneration waits for a stop button that appears after several polls', async (t) => {
  let polls = 0
  const page = fakePage({ stopVisible: () => polls >= 3 })
  t.after(() => page.cleanup())
  const wait = page.waitForTimeout
  page.waitForTimeout = async (ms) => { await wait(ms); polls += 1 }
  assert.equal(await stopGeneration(page, { waitMs: 100, intervalMs: 2 }), true)
  assert.equal(polls, 3)
  assert.deepEqual(page.events, ['stop'])
})

test('stopGeneration returns false after waitMs when the button never appears', async (t) => {
  const page = fakePage({ stopVisible: false })
  t.after(() => page.cleanup())
  const started = performance.now()
  assert.equal(await stopGeneration(page, { waitMs: 20, intervalMs: 5 }), false)
  const elapsed = performance.now() - started
  assert.ok(elapsed >= 18 && elapsed < 220, `expected roughly 20ms, got ${elapsed}ms`)
  assert.deepEqual(page.events, [])
})

test('waitForComposer aborts promptly during a pending visibility read', { timeout: 1000 }, async () => {
  const controller = new AbortController()
  const page = fakePage()
  const locator = page.locator
  let beginRead
  const reading = new Promise((resolve) => { beginRead = resolve })
  page.locator = (selector) => Object.assign(locator(selector), {
    isVisible() {
      assert.equal(selector, SELECTORS.composer)
      beginRead()
      return new Promise(() => {})
    },
  })
  const rejected = assert.rejects(waitForComposer(page, {
    signal: controller.signal, pageReadTimeoutMs: 5000,
  }), cancelled())
  await reading
  const started = performance.now()
  controller.abort()
  await rejected
  assert.ok(performance.now() - started < 500, 'abort must interrupt the pending visibility read')
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

for (const [run, stalledSelector, label] of [
  [runHandoff, SELECTORS.composer, 'composer'],
  [runRead, SELECTORS.loginButton, 'login button'],
]) {
  test(`${run.name} reports a wedged ${label} visibility read`, { timeout: 1000 }, async () => {
    const page = fakePage()
    const locator = page.locator
    page.locator = (selector) => Object.assign(locator(selector), {
      isVisible: () => selector === stalledSelector ? new Promise(() => {}) : false,
    })
    await assert.rejects(run(page, {
      brief: 'task', conversationUrl: page.url(), pageReadTimeoutMs: 50,
    }), { message: `page read timed out after 50ms: isVisible (${label})` })
  })
}

test('handoff confirms a fallback send from streaming before an assistant turn appears', async (t) => {
  let time = 0
  t.mock.method(Date, 'now', () => time)
  const page = fakePage()
  const lookup = page.$
  page.$ = (selector) => selector === SELECTORS.stop
    ? Promise.resolve(page.events.includes('send') ? {} : null)
    : lookup(selector)
  page.$$ = async () => []
  page.waitForTimeout = async (ms) => { time += ms }

  const result = await runHandoff(page, { brief: 'task', sendConfirmTimeoutMs: 120, timeoutMs: 100 })
  assert.equal(result.streaming, true)
  assert.equal(result.text, '')
  assert.equal(time, 600)
})

test('cancelling immediately after send waits for a late stop button', async () => {
  const controller = new AbortController()
  let polls = 0
  const page = fakePage({ stopVisible: () => polls >= 3, onSend: () => controller.abort() })
  page.waitForTimeout = async (ms) => {
    if (ms === 500) return
    assert.equal(ms, 250)
    await new Promise((resolve) => setTimeout(resolve, 2))
    polls += 1
  }
  await assert.rejects(runHandoff(page, { brief: '任务', signal: controller.signal }), cancelled())
  assert.equal(polls, 3)
  assert.ok(page.events.indexOf('stop') > page.events.indexOf('send'))
})

test('aborting the reply wait wakes promptly and stops generation', async (t) => {
  const controller = new AbortController()
  const page = fakePage()
  t.after(() => page.cleanup())
  const result = runHandoff(page, { brief: '任务', signal: controller.signal, timeoutMs: 100 })
  const rejected = assert.rejects(result, cancelled('已取消：测试停止'))
  await page.polling
  const started = performance.now()
  controller.abort('已取消：测试停止')
  await rejected
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  assert.ok(performance.now() - started < 700, 'abort must wake the 1200ms poll sleep')
  assert.ok(page.events.indexOf('stop') > page.events.indexOf('send'))
})

for (const stage of ['before navigation', 'after composer', 'before inserting']) {
  test(`aborting ${stage} never inserts or sends text`, async (t) => {
    const controller = new AbortController()
    const page = fakePage({
      onComposer: () => { if (stage === 'after composer') controller.abort() },
      onKey: (key) => { if (stage === 'before inserting' && key === 'Backspace') controller.abort() },
    })
    t.after(() => page.cleanup())
    if (stage === 'before navigation') controller.abort()
    await assert.rejects(runHandoff(page, { brief: '任务', signal: controller.signal, timeoutMs: 100 }), cancelled())
    assert.ok(!page.events.some((event) => Array.isArray(event)))
    assert.ok(!page.events.includes('send'))
    assert.ok(!page.events.includes('stop'))
    if (stage === 'before navigation') assert.deepEqual(page.events, [])
  })
}

test('aborting just before send does not click send', async (t) => {
  const controller = new AbortController()
  const page = fakePage({ onSendLookup: () => controller.abort('已取消：发送前停止') })
  t.after(() => page.cleanup())
  await assert.rejects(runHandoff(page, { brief: '任务', signal: controller.signal, timeoutMs: 100 }), cancelled('已取消：发送前停止'))
  assert.ok(!page.events.includes('send'))
  assert.ok(!page.events.includes('stop'))
})

for (const complete of [true, false]) {
  test(`runHandoff preserves main's reply result with complete=${complete}`, async (t) => {
    let time = 0
    t.mock.method(Date, 'now', () => time)
    const page = fakePage()
    page.waitForTimeout = async (ms) => { time += ms }
    const lookup = page.$
    page.$ = async (selector) => selector.includes('stop-button')
      ? (!complete && page.events.includes('send') ? {} : null) : lookup(selector)
    page.evaluate = async () => 'GPT-5.2'
    // Exercise the signal-aware wait even when this handoff is not cancelled.
    const controller = new AbortController()
    const result = await runHandoff(page, { brief: '任务', timeoutMs: 16000, signal: controller.signal })
    assert.equal(result.complete, complete)
    assert.equal(result.streaming, !complete)
    assert.equal(result.answer, '回复')
    assert.equal(result.text, '回复')
    assert.equal(result.characters, 2)
    assert.equal(result.model, 'GPT-5.2')
    assert.equal(result.url, page.url())
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    assert.equal(page.events.filter((event) => event === 'send').length, 1)
    assert.ok(!page.events.includes('stop'))
    if (!complete) assert.equal(time, 16500, 'streaming must wait for the full reply timeout')
  })
}

test('aborting a wedged reply sample stops generation and removes its abort listener', { timeout: 1000 }, async (t) => {
  const controller = new AbortController()
  const page = fakePage()
  const lookup = page.$$
  let reads = 0
  let beginRead
  const reading = new Promise((resolve) => { beginRead = resolve })
  page.waitForTimeout = async () => {}
  page.$$ = async () => {
    if (++reads <= 2) return lookup()
    beginRead()
    return new Promise(() => {})
  }
  t.after(() => page.cleanup())
  const rejected = assert.rejects(
    runHandoff(page, { brief: '任务', signal: controller.signal }),
    cancelled('已取消：读取时停止'),
  )
  await reading
  controller.abort('已取消：读取时停止')
  await rejected
  assert.ok(page.events.indexOf('stop') > page.events.indexOf('send'))
  assert.equal(page.events.filter((event) => event === 'stop').length, 1)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('inspectPage uses the shared selectors and reports conversation status with the legacy probe fields', async () => {
  const page = {
    async evaluate(callback, arg) {
      assert.equal(arg.selectors, SELECTORS)
      return domEvaluate(callback, arg,
        node('div', { id: 'prompt-textarea', contenteditable: 'true' }),
        node('button', { 'data-testid': 'send-button' }),
        node('button', { 'data-testid': 'profile-button' }),
        node('article', { 'data-testid': 'conversation-turn-1' }, { children: [user('u1')] }),
        article(message('a1', [markdown('answer')]), button('Copy')),
        button('Stop generating'),
        node('div', { role: 'alert' }, { text: '等待所有结果' }),
        node('iframe'),
      )
    },
  }
  assert.deepEqual(await inspectPage(page), {
    url: 'https://chatgpt.com/c/probe',
    title: 'ChatGPT',
    composer: true,
    sendButton: true,
    accountButton: true,
    loginText: false,
    messages: 3,
    roles: ['user', 'assistant'],
    articles: 2,
    lastTurns: ['question', 'answer'],
    iframes: 1,
    mainTurns: 1,
    testIds: ['send-button', 'profile-button', 'conversation-turn-1'],
    textLength: 'GPT-5.2'.length,
    textTail: 'GPT-5.2',
    htmlSample: '<main></main>',
    stopVisible: true,
    lastAssistantHasActions: true,
    statusHint: '等待所有结果',
  })
})
