import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BrowserBusyError, createBridgeRuntime, delegationFailure } from '../bridge-runtime.js'
import { cancellationError } from '../chatgpt-page.js'

const epoch = Date.parse('2026-11-21T00:00:00Z')
const idleTimeoutMs = 600000
const sessionReason = '已取消：DSH 会话已停止'
const manualReason = '已取消：在借阅台手动停止'
const oldUrl = 'https://chatgpt.com/c/old'
const newUrl = 'https://chatgpt.com/g/project/c/new'
const done = { answer: 'done', complete: true }

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(t, { driver, savedState, ...options } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-runtime-')))
  const stateFile = join(dir, 'state.json')
  if (savedState) writeFileSync(stateFile, JSON.stringify(savedState(dir)))
  const runtime = createBridgeRuntime({
    driver: { connected: async () => false, handoff: async () => done, ...driver },
    stateFile, config: { project: 'one', roots: [{ alias: 'root', path: dir }] },
    idleTimeoutMs: 0, now: () => epoch, ...options,
  })
  t.after(() => {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir, runtime,
    saved: () => JSON.parse(readFileSync(stateFile, 'utf8')),
  }
}

function gatedDriver() {
  const calls = []
  function handoff(options) {
    const result = deferred()
    calls.push({ options, ...result })
    const onAbort = () => result.reject(cancellationError(options.signal))
    options.signal.addEventListener('abort', onAbort, { once: true })
    return result.promise.finally(() => options.signal.removeEventListener('abort', onAbort))
  }
  return { calls, handoff }
}

const tick = () => new Promise(setImmediate)
const run = (runtime, project = 'one', options) => runtime.delegate({ project, ...options })
const conversationOf = (runtime, project) => runtime.describeProjects().find(({ name }) => name === project)?.conversationUrl
const cancelled = (reason) => (error) => {
  assert.equal(error.name, 'AbortError')
  assert.deepEqual(delegationFailure(error), { ok: false, cancelled: true, error: reason })
  return true
}

test('creation, workspace, roots and switches validate and persist project transitions', (t) => {
  const { dir, runtime, saved } = fixture(t)
  assert.equal(runtime.configure({ createProject: ' two ', workspace: dir, seedRoot: true }).project, 'two')
  const roots = runtime.rootsOf('two')
  assert.deepEqual(roots, [{ alias: dir.split('/').at(-1), path: dir, readonly: true }])
  assert.deepEqual(saved().projects.two, { roots, workspace: dir, conversationUrl: null })
  assert.equal(runtime.configure({ setWorkspace: { project: 'two', workspace: null } }).project, 'two')
  assert.deepEqual(saved().projects.two, { roots, workspace: null, conversationUrl: null })
  assert.deepEqual(runtime.configure({ switchTo: 'one', roots: [] }), { project: 'one', roots: [] })
  assert.equal(saved().version, 2)
  assert.deepEqual(saved().projects.one.roots, [])
  for (const request of [
    { createProject: 'one' }, { createProject: ' ' }, { createProject: 'x'.repeat(61) },
    { createProject: 'three', workspace: join(dir, 'missing') },
    { setWorkspace: { project: 'two', workspace: 'relative' } }, { resetConversation: 'unknown' },
  ]) assert.ok(runtime.configure(request).error)
})

test('rename and delete update project references and retain the last project', async (t) => {
  const { dir, runtime, saved } = fixture(t, { driver: { handoff: async () => ({ ...done, url: oldUrl }) } })
  runtime.configure({ createProject: 'two' })
  runtime.configure({ switchTo: 'one', setWorkspace: { project: 'one', workspace: dir } })
  runtime.bindSession('session', 'one')
  runtime.bindSession('other', 'two')
  await run(runtime)
  const original = saved().projects.one
  assert.equal(runtime.configure({ renameProject: { from: 'one', to: 'renamed' } }).project, 'renamed')
  assert.deepEqual(saved().projects.renamed, original)
  assert.equal(saved().projects.one, undefined)
  assert.equal(runtime.exposedProject(), 'renamed')
  assert.equal(runtime.bindings().session, 'renamed')
  assert.equal(runtime.configure({ deleteProject: 'renamed' }).project, 'two')
  assert.equal(saved().lastDelegatedProject, null)
  assert.deepEqual(runtime.bindings(), { other: 'two' })
  assert.match(runtime.configure({ deleteProject: 'two' }).error, /至少保留一个项目/)
})

test('bindings validate, bind and unbind, with longest cwd match as fallback', (t) => {
  const { dir, runtime, saved } = fixture(t)
  const nested = join(dir, 'nested')
  mkdirSync(nested)
  runtime.configure({ createProject: 'two', workspace: nested })
  runtime.configure({ switchTo: 'one' })
  assert.equal(runtime.projectForSession('new', nested), 'two')
  assert.equal(runtime.projectForSession('new', join(dir, 'nested-other')), 'one')
  assert.deepEqual(runtime.bindSession('new', 'one'), { session: 'new', project: 'one' })
  assert.equal(runtime.projectForSession('new', nested), 'one')
  assert.deepEqual(saved().bindings, { new: 'one' })
  for (const [session, project] of [['', 'one'], ['new', 'unknown'], ['new', 'toString']]) {
    assert.ok(runtime.bindSession(session, project).error)
  }
  assert.deepEqual(runtime.bindSession('new', null), { session: 'new', project: null })
  assert.equal(runtime.projectForSession('new', nested), 'two')
})

test('roots can be added or removed by project and invalid config requests are atomic', async (t) => {
  const { dir, runtime, saved } = fixture(t, { driver: { handoff: async () => ({ ...done, url: oldUrl }) } })
  await run(runtime)
  runtime.configure({ createProject: 'two' })
  runtime.configure({ switchTo: 'one' })
  assert.equal(runtime.updateRoots({ project: 'two', alias: 'extra', path: dir }).roots[0].alias, 'extra')
  assert.deepEqual(runtime.updateRoots({ project: 'two', remove: 'extra' }), { project: 'two', roots: [] })
  assert.match(runtime.updateRoots({ project: 'missing', alias: 'extra', path: dir }).error, /未知项目/)
  assert.match(runtime.updateRoots({ remove: 'missing' }).error, /未知文件夹/)
  const before = saved()
  for (const request of [
    { switchTo: 'two', resetConversation: 'one', renameProject: { from: 'one', to: 'two' } },
    { switchTo: 'two', roots: [{ alias: 'bad', path: join(dir, 'missing') }] },
  ]) {
    assert.ok(runtime.configure(request).error)
    assert.equal(runtime.activeProject(), 'one')
    assert.equal(conversationOf(runtime, 'one'), oldUrl)
    assert.deepEqual(saved(), before)
  }
})

test('queued and running projects own browser scope and block rename and deletion until release', async (t) => {
  const driver = gatedDriver()
  const { runtime } = fixture(t, { driver })
  runtime.configure({ createProject: 'two' })
  runtime.configure({ createProject: 'unrelated' })
  const first = run(runtime)
  const second = run(runtime, 'two')
  for (const [from, to] of [['one', 'renamed'], ['two', 'renamed']]) {
    assert.match(runtime.configure({ renameProject: { from, to } }).error, /委托/)
    assert.match(runtime.configure({ deleteProject: from }).error, /委托/)
  }
  assert.equal(runtime.configure({ renameProject: { from: 'unrelated', to: 'free' } }).project, 'free')
  assert.equal(runtime.configure({ resetConversation: 'two' }).project, 'free')
  await tick()
  assert.equal(driver.calls.length, 1)
  assert.equal(runtime.delegating(), 'one')
  assert.equal(runtime.exposedProject(), 'one')
  assert.equal(runtime.activeDelegation().project, 'one')
  driver.calls[0].resolve(done)
  await first
  await tick()
  assert.equal(runtime.delegating(), 'two')
  assert.equal(runtime.exposedProject(), 'two')
  assert.equal(runtime.configure({ renameProject: { from: 'one', to: 'renamed' } }).project, 'free')
  assert.match(runtime.configure({ deleteProject: 'two' }).error, /委托/)
  driver.calls[1].resolve(done)
  await second
  assert.equal(runtime.delegating(), null)
  assert.equal(runtime.activeDelegation(), null)
  assert.equal(runtime.exposedProject(), 'two')
  assert.equal(runtime.configure({ renameProject: { from: 'two', to: 'second' } }).project, 'free')
})

test('conversation CAS preserves reset from null or a saved URL and accepts unrelated changes', async (t) => {
  const driver = gatedDriver()
  const { dir, runtime, saved } = fixture(t, { driver })
  const first = run(runtime)
  const second = run(runtime)
  await tick()
  runtime.configure({ resetConversation: 'one' })
  driver.calls[0].resolve({ ...done, url: oldUrl })
  await first
  await tick()
  assert.equal(conversationOf(runtime, 'one'), null)
  assert.equal(driver.calls[1].options.conversationUrl, undefined)
  runtime.configure({ setWorkspace: { project: 'one', workspace: dir } })
  driver.calls[1].resolve({ ...done, url: newUrl })
  assert.equal((await second).ok, true)
  assert.deepEqual(Object.keys(saved().projects.one).sort(), ['conversationUrl', 'roots', 'workspace'])
  assert.equal(saved().projects.one.workspace, dir)
  assert.equal(saved().projects.one.conversationUrl, newUrl)

  const third = run(runtime)
  await tick()
  assert.equal(driver.calls[2].options.conversationUrl, newUrl)
  runtime.configure({ resetConversation: 'one' })
  driver.calls[2].resolve({ ...done, url: oldUrl })
  await third
  assert.equal(saved().projects.one.conversationUrl, null)
})

test('a throwing driver releases the task, persists failure, and lets the next delegation run', async (t) => {
  let calls = 0
  const { runtime, saved } = fixture(t, { driver: { async handoff() {
    if (++calls === 1) throw new Error('disconnected')
    return { answer: 'retry', complete: true }
  } } })
  const first = run(runtime)
  const second = run(runtime)
  await assert.rejects(first, /disconnected/)
  assert.equal((await second).answer, 'retry')
  assert.equal(runtime.delegating(), null)
  assert.equal(saved().delegations[1].ok, false)
  assert.equal(saved().delegations[1].error, 'disconnected')
  assert.equal(saved().delegations[1].finishedAt, new Date(epoch).toISOString())
})

test('timeout retains partial text and status, and only strict success saves a valid conversation URL', async (t) => {
  const responses = [
    { ...done, url: 'https://example.com/c/external' },
    { ...done, url: oldUrl },
    { answer: 'partial', complete: false, streaming: true, url: newUrl, statusHint: '自动审核' },
    { answer: '', complete: 'true', streaming: false, url: newUrl },
    { answer: '', streaming: false, url: newUrl },
  ]
  const { runtime, saved } = fixture(t, { driver: { handoff: async () => responses.shift() } })
  const success = await run(runtime)
  assert.equal(success.ok, true)
  assert.equal(success.characters, 4)
  assert.equal(conversationOf(runtime, 'one'), null)
  assert.equal((await run(runtime)).ok, true)
  const failure = await run(runtime)
  assert.equal(failure.ok, false)
  assert.equal(failure.characters, 7)
  assert.equal(failure.answer, 'partial')
  assert.match(failure.error, /超时.*仍在生成.*页面状态：自动审核/)
  assert.equal(saved().delegations[0].statusHint, '自动审核')
  for (let attempt = 0; attempt < 2; attempt++) {
    const empty = await run(runtime)
    assert.equal(empty.ok, false)
    assert.equal(empty.characters, 0)
    assert.match(empty.error, /超时.*未确认回复完成/)
  }
  assert.equal(conversationOf(runtime, 'one'), oldUrl)
  assert.equal(saved().lastDelegatedProject, 'one')
})

test('read uses an explicit or saved URL before the most recent valid same-project history', async (t) => {
  const urls = []
  const responses = [oldUrl, newUrl, 'https://example.com/c/invalid']
  const { runtime, saved } = fixture(t, { driver: {
    handoff: async () => ({ answer: 'partial', complete: false, url: responses.shift() }),
    read: async ({ conversationUrl }) => {
      urls.push(conversationUrl)
      return { ...done, url: conversationUrl }
    },
  } })
  for (let attempt = 0; attempt < 3; attempt++) assert.ok((await run(runtime)).warning)
  const result = await run(runtime, 'one', { mode: 'read' })
  assert.equal(result.url, newUrl)
  assert.equal(result.mcpCalls, 0)
  assert.equal(result.warning, undefined)
  assert.equal(saved().delegations[0].warning, undefined)
  await run(runtime, 'one', { mode: 'read', conversationUrl: oldUrl })
  await run(runtime, 'one', { mode: 'read' })
  runtime.configure({ createProject: 'two' })
  await run(runtime, 'two', { mode: 'read' })
  assert.deepEqual(urls, [newUrl, oldUrl, oldUrl, undefined])
})

test('an already aborted handoff rejects without waiting for the active queue', async (t) => {
  const driver = gatedDriver()
  let preflights = 0
  const { runtime, saved } = fixture(t, { driver, getTunnelPublicUrl: () => { preflights++; return '' } })
  const running = run(runtime)
  await tick()
  assert.equal(driver.calls.length, 1)
  await assert.rejects(run(runtime, 'one', { signal: AbortSignal.abort('upstream reason') }), cancelled(sessionReason))
  assert.equal(saved().delegations.length, 1)
  assert.equal(driver.calls.length, 1)
  assert.equal(preflights, 1)
  const rejected = assert.rejects(running, cancelled(manualReason))
  await runtime.stop()
  await rejected
})

test('an aborted queued turn creates no record and touches neither the tunnel nor the driver', async (t) => {
  const driver = gatedDriver()
  let preflights = 0
  const { runtime, saved } = fixture(t, { driver, getTunnelPublicUrl: () => { preflights++; return '' } })
  const running = run(runtime)
  const controller = new AbortController()
  const queued = assert.rejects(run(runtime, 'one', { signal: controller.signal }), cancelled(sessionReason))
  await tick()
  controller.abort()
  driver.calls[0].resolve(done)
  assert.equal((await running).ok, true)
  await queued
  assert.equal(driver.calls.length, 1)
  assert.equal(preflights, 1)
  assert.equal(saved().delegations.length, 1)
  assert.equal(saved().nextDelegation, 2)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('DSH cancellation finishes the record, removes its listener and releases the queue', async (t) => {
  const driver = gatedDriver()
  const { runtime, saved } = fixture(t, { driver })
  const controller = new AbortController()
  const running = assert.rejects(run(runtime, 'one', { signal: controller.signal }), cancelled(sessionReason))
  await tick()
  const queued = run(runtime)
  controller.abort(new Error('host abort'))
  await running
  await tick()
  assert.equal(driver.calls.length, 2)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  const record = saved().delegations.find((entry) => entry.id === 1)
  assert.equal(record.ok, false)
  assert.equal(record.cancelled, true)
  assert.equal(record.error, sessionReason)
  assert.ok(record.finishedAt)
  assert.equal(saved().lastDelegatedProject, 'one')
  driver.calls[1].resolve(done)
  assert.equal((await queued).ok, true)
  const status = await runtime.statusData()
  assert.equal(status.delegating, null)
  assert.equal(status.delegation, null)
})

test('manual stop aborts the active delegation and uses the browser lock while idle', async (t) => {
  const driver = gatedDriver()
  let stopCalls = 0
  let stopError
  const { runtime, saved } = fixture(t, { driver: { ...driver, async stop() {
    stopCalls++
    if (stopError) throw stopError
    return true
  } } })
  const running = assert.rejects(run(runtime), cancelled(manualReason))
  await tick()
  assert.deepEqual(await runtime.stop(), { ok: true, cancelled: 1 })
  await running
  assert.equal(driver.calls[0].options.signal.reason, manualReason)
  assert.equal(stopCalls, 0)
  assert.equal(saved().delegations[0].cancelled, true)
  assert.deepEqual(await runtime.stop(), { ok: true, cancelled: null, stopped: true })
  assert.equal(stopCalls, 1)
  stopError = new Error('停止失败')
  await assert.rejects(runtime.stop(), stopError)
})

test('cancellation wins when the driver completes after stop and keeps the URL only in the record', async (t) => {
  const reply = deferred()
  const { runtime, saved } = fixture(t, { driver: { handoff: () => reply.promise } })
  const running = run(runtime)
  const failure = assert.rejects(running, (error) => {
    assert.deepEqual(delegationFailure(error), { ok: false, error: manualReason, cancelled: true, url: newUrl })
    return true
  })
  await tick()
  await runtime.stop()
  reply.resolve({ ...done, url: newUrl })
  await failure
  assert.equal(saved().delegations[0].url, newUrl)
  assert.equal(saved().delegations[0].cancelled, true)
  assert.equal(saved().projects.one.conversationUrl, null)
})

test('MCP calls advance activity while active and persist the capped ledger with counters', async (t) => {
  const driver = gatedDriver()
  let time = epoch
  const { runtime, saved } = fixture(t, { driver, now: () => time })
  const call = (path) => runtime.recordMcpCall({
    tool: 'read_file', startedAt: time - 9, project: 'one', args: { path },
    value: { error: 'sensitive', code: 'DENIED_SENSITIVE' },
  })
  call('before')
  const first = run(runtime, 'one', { timeoutMs: 800000, title: 'first\nignored', session: 'session' })
  await tick()
  const { options } = driver.calls[0]
  assert.equal(options.activityGraceMs, 180000)
  assert.equal(options.maxTimeoutMs, 1400000)
  assert.equal(options.lastActivityAt(), 0)
  time += 500
  for (let index = 0; index < 201; index++) call(String(index))
  assert.equal(options.lastActivityAt(), time)
  assert.deepEqual(saved().counters, { total: 202, tools: { read_file: 202 } })
  assert.equal(saved().calls.length, 200)
  assert.deepEqual(saved().calls[0], {
    tool: 'read_file', project: 'one', at: new Date(time).toISOString(), ms: 9,
    delegation: 1, target: 'root/200', note: 'sensitive', refused: true,
  })
  driver.calls[0].resolve(done)
  const result = await first
  assert.equal(result.mcpCalls, 200)
  assert.equal(result.warning, undefined)
  assert.equal(saved().delegations[0].title, 'first')
  assert.equal(saved().delegations[0].session, 'session')
  time += 500
  call('after')
  assert.equal(options.lastActivityAt(), time - 500)
  assert.equal(saved().calls[0].delegation, null)
  const next = run(runtime)
  await tick()
  assert.equal(driver.calls[1].options.lastActivityAt(), 0)
  driver.calls[1].resolve(done)
  await next
})

test('startup recovers unfinished records and preserves version 2 project keys', async (t) => {
  const { runtime, saved } = fixture(t, { savedState: (dir) => ({
    version: 2, activeProject: 'one', projects: { one: { roots: [{ alias: 'root', path: dir }] } },
    bindings: {}, lastDelegatedProject: 'missing', counters: { total: 0, tools: {} }, calls: [],
    delegations: [{ id: 1, finishedAt: null }, { id: 2, finishedAt: new Date(epoch - 1000).toISOString(), ok: true }],
    nextDelegation: 3,
  }) })
  const status = await runtime.statusData()
  assert.equal(status.delegating, null)
  assert.equal(status.exposedProject, 'one')
  assert.deepEqual(saved().delegations[0], {
    id: 1, finishedAt: new Date(epoch).toISOString(), ok: false,
    error: '已中断：委托进行中 DSH 退出或重启', interrupted: true,
  })
  assert.equal(saved().delegations[1].ok, true)
  assert.equal(saved().nextDelegation, 3)
  assert.equal(saved().version, 2)
  assert.deepEqual(Object.keys(saved().projects.one).sort(), ['conversationUrl', 'roots', 'workspace'])
})

test('v1 migration normalizes roots and preserves counters and calls', (t) => {
  const { dir, runtime, saved } = fixture(t, { savedState: (dir) => {
    const link = join(dir, 'link')
    symlinkSync(dir, link, 'dir')
    return {
      version: 1, project: 'legacy', roots: [{ alias: 'root', path: link }],
      counters: { total: 1, tools: { search: 1 } }, calls: [{ tool: 'search' }],
    }
  } })
  assert.deepEqual(runtime.rootsOf('legacy'), [{ alias: 'root', path: dir }])
  assert.deepEqual(saved(), {
    version: 2, activeProject: 'legacy', projects: { legacy: { roots: runtime.rootsOf('legacy'), workspace: null, conversationUrl: null } },
    bindings: {}, lastDelegatedProject: null, counters: { total: 1, tools: { search: 1 } },
    calls: [{ tool: 'search' }], delegations: [], nextDelegation: 1,
  })
})

test('tunnel preflight happens after the earlier browser operation and failure does not poison the queue', async (t) => {
  const gate = deferred()
  const invoked = []
  let publicUrl = 'https://first.test/mcp'
  const { runtime, saved } = fixture(t, { getTunnelPublicUrl: () => publicUrl, driver: {
    async login() { invoked.push('login'); await gate.promise },
    async close() { invoked.push('close'); throw new Error('close failed') },
    async handoff() { invoked.push('handoff'); return done },
  } })
  assert.deepEqual(runtime.tunnelStatus(), { publicUrl, changed: false })
  assert.equal(saved().ackedPublicUrl, publicUrl)
  const login = runtime.browser('login')
  await assert.rejects(runtime.browser('close'), BrowserBusyError)
  const blocked = assert.rejects(run(runtime), /连接器地址已失效.*second.test/)
  await tick()
  assert.deepEqual(invoked, ['login'])
  publicUrl = 'https://second.test/mcp'
  gate.resolve()
  await login
  await blocked
  assert.deepEqual(invoked, ['login'])
  assert.equal(saved().delegations.length, 0)
  assert.equal(runtime.delegating(), null)
  await assert.rejects(runtime.browser('close'), /close failed/)
  assert.deepEqual(runtime.ackTunnel(), { publicUrl, changed: false })
  assert.equal(saved().ackedPublicUrl, publicUrl)
  assert.equal((await run(runtime)).ok, true)
})

test('browser operations are rejected during queued or running delegation, while connected can be read', async (t) => {
  const gate = deferred()
  const invoked = []
  const driver = { handoff: () => gate.promise, connected: async () => true }
  const actions = ['close', 'login', 'probe', 'debug', 'status', 'stop']
  for (const action of actions) driver[action] = async () => { invoked.push(action); return { ok: true } }
  const { runtime } = fixture(t, { driver })
  const result = run(runtime)
  await assert.rejects(runtime.browser('close'), BrowserBusyError)
  await tick()
  for (const action of actions) await assert.rejects(runtime.browser(action), /占用/)
  assert.equal(await runtime.connected(), true)
  assert.deepEqual(invoked, [])
  gate.resolve(done)
  await result
  assert.deepEqual(await runtime.browser('close'), { ok: true })
  assert.deepEqual(invoked, ['close'])
})

function idleFixture(t, driver) {
  const timers = new Set()
  const { runtime } = fixture(t, {
    driver: { connected: async () => true, ...driver },
    idleTimeoutMs,
    setTimer(callback, delay) {
      const timer = { callback, delay }
      timers.add(timer)
      return timer
    },
    clearTimer: (timer) => timers.delete(timer),
  })
  return {
    runtime,
    timers,
    expire() {
      assert.equal(timers.size, 1)
      const [timer] = timers
      timers.delete(timer)
      return timer.callback()
    },
  }
}

for (const [operation, start] of [['enqueue', (runtime) => run(runtime, 'one')], ['login', (runtime) => runtime.browser('login')]]) {
  test(`idle close is armed after ${operation} and closes a connected browser at expiry`, async (t) => {
    let closes = 0
    const { runtime, timers, expire } = idleFixture(t, {
      handoff: async () => ({ answer: 'done', complete: true }),
      login: async () => ({ running: true }),
      connected: async () => true,
      close: async () => { closes++ },
    })
    assert.equal((await runtime.browserStatus()).idleTimeoutMs, idleTimeoutMs)
    assert.equal((await runtime.browserStatus()).idleCloseAt, null)

    await start(runtime)
    assert.equal((await runtime.browserStatus()).idleCloseAt, new Date(epoch + idleTimeoutMs).toISOString())
    assert.deepEqual([...timers].map((timer) => timer.delay), [idleTimeoutMs])
    assert.equal(closes, 0)

    await expire()
    assert.equal(closes, 1)
    assert.equal((await runtime.browserStatus()).idleCloseAt, null)
    assert.equal(timers.size, 0)
  })
}

test('enqueue cancels the pending idle close and rearms it after the delegation finishes', async (t) => {
  const started = deferred()
  const reply = deferred()
  const { runtime, timers } = idleFixture(t, {
    login: async () => ({ running: true }),
    handoff: () => {
      started.resolve()
      return reply.promise
    },
  })
  await runtime.browser('login')
  const [previous] = timers
  assert.ok(previous)

  const result = run(runtime, 'one')
  assert.equal(timers.size, 0)
  assert.equal((await runtime.browserStatus()).idleCloseAt, null)
  await started.promise
  assert.equal(runtime.delegating(), 'one')
  assert.equal(timers.size, 0)

  reply.resolve({ answer: 'done', complete: true })
  await result
  assert.equal(timers.size, 1)
  assert.equal(timers.has(previous), false)
})

test('starting a browser operation cancels the pending idle close before it completes', async (t) => {
  const status = deferred()
  const { runtime, timers } = idleFixture(t, {
    login: async () => ({ running: true }),
    status: () => status.promise,
  })
  await runtime.browser('login')
  const [previous] = timers
  assert.ok(previous)

  const result = runtime.browser('status')
  assert.equal(timers.size, 0)
  assert.equal((await runtime.browserStatus()).idleCloseAt, null)

  status.resolve({ running: true })
  await result
  assert.equal(timers.size, 1)
  assert.equal(timers.has(previous), false)
})

test('idle expiry skips close if a delegation starts during the connection check', async (t) => {
  const connection = deferred()
  const started = deferred()
  const reply = deferred()
  let closes = 0
  const { runtime, expire } = idleFixture(t, {
    login: async () => ({ running: true }),
    connected: () => connection.promise,
    close: async () => { closes++ },
    handoff: () => {
      started.resolve()
      return reply.promise
    },
  })
  await runtime.browser('login')
  const closing = expire()
  const result = run(runtime, 'one')
  await started.promise
  assert.equal(runtime.delegating(), 'one')

  connection.resolve(true)
  reply.resolve({ answer: 'done', complete: true })
  await result
  await closing
  assert.equal(closes, 0)
})

test('idle expiry skips close when the browser is disconnected', async (t) => {
  let closes = 0
  const { runtime, timers, expire } = idleFixture(t, {
    login: async () => ({ running: true }),
    connected: async () => false,
    close: async () => { closes++ },
  })
  await runtime.browser('login')
  await expire()
  assert.equal(closes, 0)
  assert.equal((await runtime.browserStatus()).idleCloseAt, null)
  assert.equal(timers.size, 0)
})

test('status for a stopped browser leaves an unarmed idle timer unset', async (t) => {
  const { runtime, timers } = idleFixture(t, { status: async () => ({ running: false }) })
  assert.deepEqual(await runtime.browser('status'), { running: false })
  assert.equal((await runtime.browserStatus()).idleCloseAt, null)
  assert.equal(timers.size, 0)
})

test('manual close and disposal each cancel the idle timer', async (t) => {
  let closes = 0
  const { runtime, timers } = idleFixture(t, {
    login: async () => ({ running: true }),
    close: async () => { closes++ },
  })
  await runtime.browser('login')
  assert.equal(timers.size, 1)
  await runtime.browser('close')
  assert.equal(closes, 1)
  assert.equal((await runtime.browserStatus()).idleCloseAt, null)
  assert.equal(timers.size, 0)

  await runtime.browser('login')
  assert.equal(timers.size, 1)
  runtime.dispose()
  assert.equal(closes, 1)
  assert.equal((await runtime.browserStatus()).idleCloseAt, null)
  assert.equal(timers.size, 0)
})
