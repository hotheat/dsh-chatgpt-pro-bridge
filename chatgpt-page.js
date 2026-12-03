/** ChatGPT page operations and reply completion. */
export const CHATGPT_ORIGIN = 'https://chatgpt.com'
export const isConversationUrl = (url) => /^https:\/\/chatgpt\.com\/(?:g\/[^/]+\/)?c\//.test(url)

const USER = '[data-message-author-role="user"]'
const ASSISTANT_ROLE = '[data-message-author-role="assistant"]'
const ASSISTANT_PROSE = '[data-markdown-text-style="assistant-message"]'
const PROMPT_TEXTAREA = '#prompt-textarea'
const PAGE_READ_TIMEOUT_MS = 15000
const SEND_CONFIRM_TIMEOUT_MS = 10000
const SEND_CONFIRM_POLL_MS = 250

export const SELECTORS = Object.freeze({
  composer: `${PROMPT_TEXTAREA}, div[contenteditable="true"]`,
  send: '[data-testid="send-button"], button[aria-label="Send prompt"]',
  assistant: `${ASSISTANT_PROSE}, ${ASSISTANT_ROLE}`,
  stop: '[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label*="停止"]',
  user: USER,
  actions: '[data-testid="copy-turn-action-button"], [data-testid="good-response-turn-action-button"], button[aria-label="Copy"], button[aria-label="复制"]',
  stream: '.result-streaming, [data-is-streaming="true"]',
  status: '[role="alert"], [role="status"], [aria-live="polite"], [aria-live="assertive"]',
  prose: `${USER}, ${ASSISTANT_PROSE}, .markdown, pre, code`,
  loginButton: '[data-testid="login-button"]',
  assistantRole: ASSISTANT_ROLE,
  assistantProse: ASSISTANT_PROSE,
  messageRole: '[data-message-author-role]',
  account: '[data-testid="profile-button"]',
  mainTurn: '[data-testid^="conversation-turn"]',
  testId: '[data-testid]',
  promptTextarea: PROMPT_TEXTAREA,
})

export function cancellationError(signal) {
  const error = new Error(typeof signal.reason === 'string' ? signal.reason : '已取消')
  error.name = 'AbortError'
  error.cancelled = true
  return error
}

export async function waitForReply({
  sample, wait, now = Date.now, timeoutMs, signal,
  stableMs = 2500, unconfirmedStableMs = 15000,
  lastActivityAt, activityGraceMs = 0, maxTimeoutMs = timeoutMs,
}) {
  checkAborted(signal)
  const started = now()
  const baseDeadline = started + timeoutMs
  const hardDeadline = started + Math.max(timeoutMs, maxTimeoutMs)
  let deadline = baseDeadline
  let lastProgressAt = started
  let maxTextLength = 0
  let text = ''
  let streaming = false
  let statusHint = ''
  let stableSince = started
  const result = (complete) => ({ text, complete, streaming, ...(statusHint ? { statusHint } : {}) })
  while (now() < deadline) {
    checkAborted(signal)
    await wait(Math.min(1200, deadline - now()))
    checkAborted(signal)
    const current = await sample()
    checkAborted(signal)
    const sampledAt = now()
    streaming = current.streaming
    statusHint = current.statusHint
    if (current.text !== text) {
      text = current.text || text
      stableSince = sampledAt
    }
    if (current.text.length > maxTextLength) {
      maxTextLength = current.text.length
      lastProgressAt = sampledAt
    }
    const externalActivity = typeof lastActivityAt === 'function' ? Number(lastActivityAt()) || 0 : 0
    lastProgressAt = Math.max(lastProgressAt, externalActivity)
    deadline = activityGraceMs > 0 && lastProgressAt > started
      ? Math.min(hardDeadline, Math.max(baseDeadline, lastProgressAt + activityGraceMs))
      : baseDeadline
    const confirmed = current.hasActions !== false
    const stability = confirmed ? stableMs : unconfirmedStableMs
    const recentActivity = externalActivity > 0 && sampledAt - externalActivity < unconfirmedStableMs
    if (current.text && !streaming && sampledAt - stableSince > stability && (confirmed || !recentActivity)) {
      return result(true)
    }
  }
  checkAborted(signal)
  return result(false)
}

export function checkAborted(signal) {
  if (signal?.aborted) throw cancellationError(signal)
}

export async function stopGeneration(page, { waitMs = 0, intervalMs = 250, pageReadTimeoutMs } = {}) {
  try {
    const button = page.locator(SELECTORS.stop).filter({ visible: true }).first()
    const started = Date.now()
    while (true) {
      if (await withPageReadTimeout(() => button.isVisible(), 'isVisible (stop)', pageReadTimeoutMs)) {
        await withPageReadTimeout(() => button.click(), 'click (stop)', pageReadTimeoutMs)
        return true
      }
      const remaining = waitMs - (Date.now() - started)
      if (remaining <= 0) return false
      await page.waitForTimeout(Math.min(intervalMs, remaining))
    }
  } catch {
    return false
  }
}

async function waitForReplyPoll(page, ms, signal) {
  checkAborted(signal)
  if (!signal) return page.waitForTimeout(ms)
  let onAbort
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => reject(cancellationError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([page.waitForTimeout(ms), aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export async function waitForComposer(page, { timeoutMs = 20000, intervalMs = 250, pageReadTimeoutMs, signal } = {}) {
  const composer = page.locator(SELECTORS.composer).filter({ visible: true }).first()
  const loginButton = page.locator(SELECTORS.loginButton).filter({ visible: true }).first()
  const started = Date.now()
  while (true) {
    checkAborted(signal)
    const url = new URL(page.url())
    if (url.hostname === 'auth.openai.com' || (url.hostname === 'chatgpt.com' && /\/auth\/login|\/auth\/0/.test(url.pathname))) {
      throw new Error('还没登录 ChatGPT：先执行 chatgpt_bridge_browser(action="login") 在弹出的窗口里登录一次')
    }
    if (await withPageReadTimeout(() => composer.isVisible(), 'isVisible (composer)', pageReadTimeoutMs, signal)) return composer
    if (await withPageReadTimeout(() => loginButton.isVisible(), 'isVisible (login button)', pageReadTimeoutMs, signal)) {
      throw new Error('还没登录 ChatGPT：先执行 chatgpt_bridge_browser(action="login") 在弹出的窗口里登录一次')
    }
    const remaining = timeoutMs - (Date.now() - started)
    if (remaining <= 0) {
      throw new Error(`页面没加载出输入框（等了 ${timeoutMs / 1000} 秒）：${page.url()}。可以先 chatgpt_bridge_browser(action="probe") 看看页面状态`)
    }
    await waitForReplyPoll(page, Math.min(intervalMs, remaining), signal)
  }
}

async function withPageReadTimeout(read, operation, timeoutMs = PAGE_READ_TIMEOUT_MS, signal) {
  checkAborted(signal)
  let timer
  let onAbort
  const interrupted = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`page read timed out after ${timeoutMs}ms: ${operation}`)), timeoutMs)
    onAbort = () => reject(cancellationError(signal))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([interrupted, Promise.resolve().then(read)])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export const detectModel = async (page, { pageReadTimeoutMs, signal } = {}) => {
  if (typeof page.evaluate !== 'function') return ''
  const text = await withPageReadTimeout(
    () => page.evaluate(() => document.body.innerText.slice(0, 6000)).catch(() => ''),
    'evaluate (model)', pageReadTimeoutMs, signal,
  )
  if (typeof text !== 'string') return ''
  const match = text.match(/GPT-[\w.\s-]{2,18}|o\d[\w.-]{0,8}/)
  return match ? match[0].trim() : ''
}

function inspectConversation({ selectors, view }) {
  const { assistant, stop, user, actions, stream, status, prose, mainTurn, assistantRole } = selectors
  const has = (selector) => Boolean(document.querySelector(selector))
  const pageFacts = (text) => ({
    title: document.title,
    composer: has(selectors.composer),
    loginText: /log in|sign in|登录/i.test(text.slice(0, 800)),
  })
  if (view === 'status') return pageFacts(document.body.innerText || '')

  const turn = `${user}, ${assistant}`
  const indicator = /自动审核|等待所有结果|正在思考|\b(?:Thinking|Searching)\b|Something went wrong|出错|network error|rate limit|Too many requests|超时/i
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'
  const container = (el) => el.closest(`${mainTurn}, article`) || el.parentElement
  const id = (el) => el?.getAttribute('data-message-id') || el?.id || ''
  const stopVisible = [...document.querySelectorAll(stop)].some(visible)
  const turns = [...document.querySelectorAll(turn)].filter((el) => !el.parentElement?.closest(turn))
  const users = turns.filter((el) => el.matches(user))
  const assistants = turns.filter((el) => el.matches(assistant))
  const lastUser = users.at(-1)
  const lastAssistant = assistants.at(-1)
  const reply = lastAssistant ? {
    id: id(lastAssistant),
    text: lastAssistant.innerText.trim(),
    hasActions: [...(container(lastAssistant)?.querySelectorAll(actions) || [])].some(visible),
    streaming: stopVisible || lastAssistant.matches(stream) || Boolean(lastAssistant.querySelector(stream)),
  } : null
  const latest = turns.at(-1)
  const latestContainer = latest && container(latest)
  const inlineStatus = [...(latestContainer?.querySelectorAll('*') || [])]
    .filter((el) => el.children.length === 0 && !el.closest(`${assistantRole}, p`))
  const candidates = [...document.querySelectorAll(status), ...inlineStatus]
  let statusHint = ''
  for (const candidate of candidates) {
    if (candidate.closest(prose) || !visible(candidate)) continue
    const text = (candidate.innerText || '').trim().replace(/\s+/g, ' ')
    if (indicator.test(text)) {
      statusHint = text.slice(0, 160)
      break
    }
  }
  if (view === 'probe') {
    const text = document.body.innerText || ''
    const { title, composer, loginText } = pageFacts(text)
    return {
      url: location.href,
      title,
      composer,
      sendButton: has(selectors.send),
      accountButton: has(selectors.account),
      loginText,
      messages: document.querySelectorAll(`${selectors.assistantProse}, ${selectors.messageRole}`).length,
      roles: [...document.querySelectorAll(selectors.messageRole)].map((el) => el.getAttribute('data-message-author-role')),
      articles: document.querySelectorAll('article').length,
      lastTurns: [...document.querySelectorAll(selectors.messageRole)].slice(-2).map((el) => (el.innerText || '').slice(0, 160)),
      iframes: document.querySelectorAll('iframe').length,
      mainTurns: document.querySelectorAll(mainTurn).length,
      testIds: [...document.querySelectorAll(selectors.testId)].slice(0, 25).map((el) => el.getAttribute('data-testid')),
      textLength: text.length,
      textTail: text.slice(-400),
      htmlSample: document.body.innerHTML.slice(0, 400),
      stopVisible,
      lastAssistantHasActions: reply?.hasActions ?? false,
      statusHint,
    }
  }
  return {
    kind: 'dom',
    userCount: users.length,
    assistantCount: assistants.length,
    lastUserId: id(lastUser),
    lastAssistantId: reply?.id || '',
    lastAssistantText: reply?.text || '',
    lastAssistantHasActions: reply?.hasActions ?? false,
    lastAssistantStreaming: reply?.streaming ?? stopVisible,
    assistantAfterLastUser: lastUser && lastAssistant && turns.indexOf(lastAssistant) > turns.indexOf(lastUser) ? reply : null,
    statusHint,
  }
}

export async function samplePageState(page, { pageReadTimeoutMs = PAGE_READ_TIMEOUT_MS, signal } = {}) {
  const read = (operation, fn) => withPageReadTimeout(fn, operation, pageReadTimeoutMs, signal)
  if (typeof page.evaluate === 'function') {
    const state = await read('evaluate', () => page.evaluate(inspectConversation, { selectors: SELECTORS }))
    if (state?.kind === 'dom' && (Object.getPrototypeOf(state) === Object.prototype || Object.getPrototypeOf(state) === null)) {
      return state
    }
  }
  const messages = await read('$$ (assistant)', () => page.$$(SELECTORS.assistant))
  const streaming = Boolean(await read('$ (stop)', () => page.$(SELECTORS.stop).catch(() => null)))
  return { kind: 'fallback', messages, streaming }
}

async function waitForHydratedTurns(page, timeoutMs, { pageReadTimeoutMs, signal }) {
  const deadline = Date.now() + timeoutMs
  let previous
  let stableSince
  while (Date.now() < deadline) {
    const state = await samplePageState(page, { pageReadTimeoutMs, signal })
    if (state.kind !== 'dom' || state.lastAssistantStreaming) return
    const sampledAt = Date.now()
    if (state.userCount !== previous?.userCount || state.assistantCount !== previous?.assistantCount) stableSince = sampledAt
    if (state.userCount + state.assistantCount > 0 && sampledAt - stableSince >= 500) return
    previous = state
    if (sampledAt < deadline) await waitForReplyPoll(page, Math.min(250, deadline - sampledAt), signal)
  }
}

function hasNewUser(current, anchor) {
  return current.userCount > anchor.userCount ||
    Boolean(anchor.lastUserId && current.lastUserId && current.lastUserId !== anchor.lastUserId)
}

async function waitForSendConfirmation(page, anchor, timeoutMs, { pageReadTimeoutMs, signal }) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const current = await samplePageState(page, { pageReadTimeoutMs, signal })
    if (anchor.kind === 'fallback') {
      const count = current.kind === 'fallback' ? current.messages.length : current.assistantCount
      if (count > anchor.previousCount || (current.kind === 'fallback' && current.streaming === true)) return
    } else if (current.kind === 'dom' && hasNewUser(current, anchor)) {
      return
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await waitForReplyPoll(page, Math.min(SEND_CONFIRM_POLL_MS, remaining), signal)
  }
  throw new Error('send did not register (composer may be busy)')
}

function withConversationUrl(page, error) {
  const url = page.url()
  if (isConversationUrl(url)) error.url = url
  return error
}

export const runHandoff = async (page, {
  brief, conversationUrl, timeoutMs = 240000, composerTimeoutMs = 20000, signal,
  pageReadTimeoutMs, sendConfirmTimeoutMs = SEND_CONFIRM_TIMEOUT_MS,
  lastActivityAt, activityGraceMs, maxTimeoutMs,
}) => {
  checkAborted(signal)
  const target = conversationUrl || `${CHATGPT_ORIGIN}/`
  const currentUrl = page.url()
  const navigate = !currentUrl.startsWith(CHATGPT_ORIGIN) ||
    (conversationUrl ? currentUrl !== conversationUrl : isConversationUrl(currentUrl))
  if (navigate) {
    await page.goto(target, { waitUntil: 'domcontentloaded' })
  }
  const readOptions = { pageReadTimeoutMs, signal }
  const composer = await waitForComposer(page, { timeoutMs: composerTimeoutMs, ...readOptions })
  let submitted = false
  try {
    checkAborted(signal)
    if (navigate && isConversationUrl(target)) await waitForHydratedTurns(page, Math.min(5000, composerTimeoutMs), readOptions)
    const before = await samplePageState(page, readOptions)
    const { kind, userCount, assistantCount, lastUserId, lastAssistantId } = before
    if (kind === 'dom' ? before.lastAssistantStreaming : before.streaming) {
      throw new Error('ChatGPT 正在生成回复，请先用 chatgpt_bridge_read 读取当前回复')
    }
    const anchor = kind === 'dom'
      ? { kind, userCount, assistantCount, lastUserId, lastAssistantId }
      : { kind, previousCount: before.messages.length }

    checkAborted(signal)
    try {
      await composer.click()
    } catch (error) {
      if (typeof composer.focus !== 'function') throw error
      await composer.focus()
    }
    await page.keyboard.press('Meta+A').catch(() => {})
    await page.keyboard.press('Backspace').catch(() => {})
    checkAborted(signal)
    await page.keyboard.insertText(brief)
    await page.waitForTimeout(500)

    const sendButton = await withPageReadTimeout(() => page.$(SELECTORS.send), '$ (send)', pageReadTimeoutMs, signal)
    checkAborted(signal)
    // Let an in-flight click report success so cancellation can stop the submitted turn.
    if (sendButton) await withPageReadTimeout(() => sendButton.click(), 'click (send)', pageReadTimeoutMs)
    else await page.keyboard.press('Enter')
    submitted = true

    await waitForSendConfirmation(page, anchor, sendConfirmTimeoutMs, readOptions)
    const reply = await readReply(page, anchor, timeoutMs, Date.now, signal, { pageReadTimeoutMs, lastActivityAt, activityGraceMs, maxTimeoutMs })
    const model = await detectModel(page, readOptions).catch(() => '')
    checkAborted(signal)
    return {
      ...reply,
      answer: reply.text,
      url: page.url(),
      characters: reply.text.length,
      model,
    }
  } catch (error) {
    if (submitted && signal?.aborted) {
      await stopGeneration(page, { waitMs: 5000, pageReadTimeoutMs })
      throw withConversationUrl(page, cancellationError(signal))
    }
    throw withConversationUrl(page, error)
  }
}

export async function runRead(page, {
  conversationUrl, timeoutMs = 240000, composerTimeoutMs = 20000, signal,
  pageReadTimeoutMs,
  lastActivityAt, activityGraceMs, maxTimeoutMs,
} = {}) {
  checkAborted(signal)
  let reachedPage = false
  try {
    if (conversationUrl && page.url() !== conversationUrl) {
      await page.goto(conversationUrl, { waitUntil: 'domcontentloaded' })
    } else if (!page.url().startsWith(CHATGPT_ORIGIN)) {
      throw new Error('当前没有可读取的 ChatGPT 对话，请传入 conversationUrl 或先发起一次委托')
    }
    reachedPage = true
    await waitForComposer(page, { timeoutMs: composerTimeoutMs, pageReadTimeoutMs, signal })
    const reply = await readReply(page, 0, timeoutMs, Date.now, signal, { pageReadTimeoutMs, lastActivityAt, activityGraceMs, maxTimeoutMs })
    const model = await detectModel(page, { pageReadTimeoutMs, signal }).catch(() => '')
    checkAborted(signal)
    return { ...reply, answer: reply.text, url: page.url(), characters: reply.text.length, model }
  } catch (error) {
    const failure = signal?.aborted ? cancellationError(signal) : error
    throw reachedPage ? withConversationUrl(page, failure) : failure
  }
}

export function readReply(page, anchor, timeoutMs, now = Date.now, signal, options) {
  const previousCount = typeof anchor === 'number' ? anchor : anchor.previousCount
  const pageReadTimeoutMs = options?.pageReadTimeoutMs
  return waitForReply({
    ...options,
    timeoutMs,
    now,
    signal,
    wait: (ms) => waitForReplyPoll(page, ms, signal),
    sample: async () => {
      const current = await samplePageState(page, { pageReadTimeoutMs, signal })
      if (current.kind === 'fallback') {
        const { messages, streaming } = current
        const text = previousCount !== undefined && messages.length > previousCount
          ? (await withPageReadTimeout(
            () => messages.at(-1).innerText().catch(() => ''), 'innerText (assistant)', pageReadTimeoutMs, signal,
          )).trim()
          : ''
        return { text, streaming }
      }
      const { userCount, assistantCount, lastAssistantId, statusHint } = current
      const streaming = current.lastAssistantStreaming
      if (anchor.kind === 'dom') {
        const newUser = hasNewUser(current, anchor)
        if (newUser && current.assistantAfterLastUser) return { ...current.assistantAfterLastUser, statusHint }
        const newAssistant = assistantCount > anchor.assistantCount && (!anchor.lastAssistantId || lastAssistantId !== anchor.lastAssistantId)
        if (userCount > 0 || !newAssistant) return { text: '', streaming, statusHint }
      } else if (!(assistantCount > previousCount)) {
        return { text: '', streaming, statusHint }
      }
      return { text: current.lastAssistantText, streaming, hasActions: current.lastAssistantHasActions, statusHint }
    },
  })
}

export function inspectPage(page) {
  return page.evaluate(inspectConversation, { selectors: SELECTORS, view: 'probe' })
}

export async function statusPage(page) {
  const url = page.url()
  const facts = await page.evaluate(inspectConversation, { selectors: SELECTORS, view: 'status' })
  return {
    running: true,
    loggedIn: Boolean(facts.composer) && !facts.loginText,
    url,
    title: facts.title,
    composer: facts.composer,
  }
}

export function debugPage(page) {
  return page.evaluate((selectors) => {
    const nodes = [...document.querySelectorAll('*')].filter(
      (el) => el.children.length === 0 && /ChatGPT 说：/.test(el.textContent || ''),
    )
    const node = nodes[0]
    if (!node) return { found: false }
    const chain = []
    let current = node
    for (let depth = 0; depth < 8 && current; depth += 1) {
      chain.push({
        tag: current.tagName.toLowerCase(),
        cls: String(current.className || '').slice(0, 60),
        testid: current.getAttribute?.('data-testid') || '',
        role: current.getAttribute?.('data-message-author-role') || '',
      })
      current = current.parentElement
    }
    const editors = [...document.querySelectorAll('[contenteditable]')].map((el) => {
      const rect = el.getBoundingClientRect()
      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || '',
        cls: String(el.className || '').slice(0, 40),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        y: Math.round(rect.y),
      }
    })
    const turn = node.closest(`${selectors.testId}, article, ${selectors.messageRole}`)
    return {
      found: true,
      chain,
      editors,
      hasPromptTextarea: Boolean(document.querySelector(selectors.promptTextarea)),
      turnHtml: (turn?.outerHTML || node.parentElement?.parentElement?.outerHTML || '').slice(0, 1200),
    }
  }, SELECTORS)
}

export async function loginPage(page) {
  if (!page.url().startsWith(CHATGPT_ORIGIN)) await page.goto(`${CHATGPT_ORIGIN}/`, { waitUntil: 'domcontentloaded' })
  await page.bringToFront().catch(() => {})
}
