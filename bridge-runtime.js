/** State, project scope, and exclusive ownership of the bridge browser. */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import { cancellationError, isConversationUrl } from './chatgpt-page.js'
import * as files from './files.js'

const STATE_VERSION = 2
const SESSION_CANCEL_REASON = '已取消：DSH 会话已停止'
const MANUAL_CANCEL_REASON = '已取消：在借阅台手动停止'

// Runtime-only reset generation: JSON persistence ignores symbol keys.
const RESET = Symbol('conversationReset')

export function delegationFailure(error) {
  return {
    ok: false,
    error: error.message,
    ...(error.cancelled ? { cancelled: true } : {}),
    ...(isConversationUrl(error.url) ? { url: error.url } : {}),
  }
}

export function tunnelPreflightError({ publicUrl, changed }) {
  if (publicUrl && changed) return `连接器地址已失效。请将 ChatGPT 连接器更新为 ${publicUrl}，然后在借阅台页面点击「已更新连接器」后重试。`
}

export function delegationMcpResult(calls, id, { warnOnZero = true } = {}) {
  const mcpCalls = calls.filter((call) => call.delegation === id).length
  return {
    mcpCalls,
    ...(warnOnZero && mcpCalls === 0 ? { warning: '本次委托中 ChatGPT 未通过桥接读取任何文件（MCP 工具调用为 0）。如果回答提到 MCP 错误，连接器地址可能已失效，或当前对话未启用连接器。' } : {}),
  }
}

export class BrowserBusyError extends Error {}

function seedState(config) {
  const project = config?.project || 'default'
  const roots = Array.isArray(config?.roots) && config.roots.length
    ? config.roots
    : [{ alias: 'workspace', path: process.cwd() }]
  return {
    version: STATE_VERSION,
    activeProject: project,
    projects: {
      [project]: {
        workspace: null,
        conversationUrl: null,
        roots: files.normalizeRoots(roots.map((root, index) => ({
          alias: String(root.alias || `root${index + 1}`),
          path: String(root.path),
          readonly: true,
        }))),
      },
    },
    bindings: {},
    lastDelegatedProject: null,
    counters: { total: 0, tools: {} },
    calls: [],
    delegations: [],
    nextDelegation: 1,
  }
}

function loadState(stateFile, config) {
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (raw?.version === STATE_VERSION) {
      raw.projects = Object.fromEntries(Object.entries(raw.projects).map(([name, project]) => [name, {
        roots: files.normalizeRoots(project.roots),
        workspace: project.workspace ?? null,
        conversationUrl: project.conversationUrl ?? null,
      }]))
      raw.delegations ??= []
      raw.nextDelegation ??= 1
      return { state: raw, needsSave: false }
    }
    if (raw?.version === 1) {
      const migrated = {
        version: STATE_VERSION,
        activeProject: raw.project,
        projects: { [raw.project]: { roots: files.normalizeRoots(raw.roots), workspace: null, conversationUrl: null } },
        bindings: {},
        lastDelegatedProject: null,
        counters: raw.counters,
        calls: raw.calls,
        delegations: [],
        nextDelegation: 1,
      }
      return { state: migrated, needsSave: true }
    }
  } catch {
    // first run, or an unreadable state file: reseed below
  }
  return { state: seedState(config), needsSave: true }
}

const projectOf = (state, name = state.activeProject) => Object.hasOwn(state.projects, name) ? state.projects[name] : undefined

function projectBusyError(name, pending) {
  if ([...pending].some((identity) => identity.name === name)) return `项目 ${name} 有运行中或排队中的委托，暂时不能改名或删除`
}

function configureProjects(state, body, pending, { createdRoots = [], roots } = {}) {
  const next = { ...state, projects: { ...state.projects }, bindings: { ...state.bindings } }
  const set = (name, value) => { next.projects = { ...next.projects, [name]: value } }
  if (typeof body.switchTo === 'string') {
    if (!projectOf(next, body.switchTo)) return { error: `未知项目：${body.switchTo}` }
    next.activeProject = body.switchTo
  }
  if (typeof body.createProject === 'string') {
    const name = body.createProject.trim()
    const error = nameError(name)
    if (error) return { error }
    if (projectOf(next, name)) return { error: `项目已存在：${name}` }
    const workspace = body.workspace ?? null
    set(name, { roots: createdRoots, workspace, conversationUrl: null })
    next.activeProject = name
  }
  if (body.setWorkspace) {
    const { project, workspace } = body.setWorkspace
    if (typeof project !== 'string' || !projectOf(next, project)) return { error: `未知项目：${project}` }
    set(project, { ...projectOf(next, project), workspace })
  }
  if (typeof body.resetConversation === 'string') {
    const name = body.resetConversation
    const selected = projectOf(next, name)
    if (!selected) return { error: `未知项目：${name}` }
    set(name, { ...selected, conversationUrl: null, [RESET]: (selected[RESET] || 0) + 1 })
  }
  if (typeof body.deleteProject === 'string') {
    const name = body.deleteProject
    if (!projectOf(next, name)) return { error: `未知项目：${name}` }
    const error = projectBusyError(name, pending)
    if (error) return { error }
    if (Object.keys(next.projects).length <= 1) return { error: '至少保留一个项目' }
    delete next.projects[name]
    if (next.lastDelegatedProject === name) next.lastDelegatedProject = null
    for (const session of Object.keys(next.bindings)) {
      if (next.bindings[session] === name) delete next.bindings[session]
    }
    if (next.activeProject === name) next.activeProject = Object.keys(next.projects)[0]
  }
  if (body.renameProject || typeof body.project === 'string') {
    const from = body.renameProject?.from ?? next.activeProject
    const to = body.renameProject ? body.renameProject.to : body.project
    if (typeof from !== 'string' || !projectOf(next, from)) return { error: `未知项目：${from}` }
    if (typeof to !== 'string') return { error: '项目名必须是字符串' }
    const name = to.trim()
    const error = nameError(name) || projectBusyError(from, pending)
    if (error) return { error }
    if (name !== from) {
      if (projectOf(next, name)) return { error: `项目已存在：${name}` }
      set(name, projectOf(next, from))
      delete next.projects[from]
      if (next.activeProject === from) next.activeProject = name
      if (next.lastDelegatedProject === from) next.lastDelegatedProject = name
      for (const session of Object.keys(next.bindings)) {
        if (next.bindings[session] === from) next.bindings[session] = name
      }
    }
  }
  if (roots) set(next.activeProject, { ...projectOf(next), roots })
  return { state: next }
}

function nameError(name) {
  if (!name) return '项目名不能为空'
  if (name.length > 60) return '项目名不能超过 60 个字符'
}

function workspaceError(workspace) {
  if (workspace === null) return
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) return '工作区必须是绝对路径'
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) return `不是已存在的目录：${workspace}`
}

export function createBridgeRuntime({
  driver, stateFile, config, idleTimeoutMs = 10 * 60 * 1000,
  getTunnelPublicUrl = () => '', now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  const { state, needsSave } = loadState(stateFile, config)
  const save = () => {
    mkdirSync(dirname(stateFile), { recursive: true })
    writeFileSync(stateFile, JSON.stringify(state, null, 2))
  }

  // The queue is fresh at startup, so no handoff from this instance can be in flight.
  const unfinished = state.delegations.filter((record) => record.finishedAt == null)
  if (unfinished.length) {
    const finishedAt = new Date(now()).toISOString()
    for (const record of unfinished) {
      Object.assign(record, { ok: false, error: '已中断：委托进行中 DSH 退出或重启', finishedAt, interrupted: true })
    }
  }
  if (needsSave || unfinished.length) save()

  const idleMs = Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : 0
  const pending = new Set()
  let active = null
  let delegation = null
  let delegationController = null
  let lastMcpAt = 0
  let browserBusy = false
  let idleTimer = null
  let idleCloseAt = null
  let queue = Promise.resolve()
  const schedule = (task) => {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }
  const cancelIdleTimer = () => {
    if (idleTimer != null) clearTimer(idleTimer)
    idleTimer = null
    idleCloseAt = null
  }
  const runIdleClose = async () => {
    idleTimer = null
    idleCloseAt = null
    if (pending.size || browserBusy || typeof driver.close !== 'function') return
    if (typeof driver.connected === 'function' && !(await driver.connected().catch(() => false))) return
    if (pending.size || browserBusy || idleTimer != null) return
    browserBusy = true
    await schedule(async () => {
      try {
        if (pending.size === 0) await driver.close()
      } catch {} finally {
        browserBusy = false
      }
    })
  }
  const scheduleIdleClose = () => {
    cancelIdleTimer()
    if (idleMs > 0 && pending.size === 0 && !browserBusy) {
      idleCloseAt = now() + idleMs
      idleTimer = setTimer(runIdleClose, idleMs)
      idleTimer?.unref?.()
    }
  }
  const perform = async (options) => {
    const result = options.mode === 'read' ? await driver.read(options) : await driver.handoff(options)
    const ok = result.complete === true
    const status = result.statusHint ? `（页面状态：${result.statusHint}）` : ''
    return {
      ...result,
      ok,
      characters: result.characters ?? result.answer.length,
      ...(!ok ? { error: '等待回复超时' + (result.streaming ? '，页面仍在生成' : '，未确认回复完成') + status } : {}),
    }
  }

  function browser(action) {
    if (pending.size || browserBusy) return Promise.reject(new BrowserBusyError('浏览器正被委托或其他浏览器操作占用，请稍后重试'))
    const hadTimer = idleTimer != null
    cancelIdleTimer()
    browserBusy = true
    return schedule(async () => {
      let result
      try {
        result = await driver[action]()
        return result
      } finally {
        browserBusy = false
        if (pending.size === 0 && (
          ['login', 'probe', 'debug'].includes(action) ||
          (action === 'status' && (hadTimer || result?.running === true)) ||
          (action === 'stop' && (hadTimer || result === true))
        )) scheduleIdleClose()
      }
    })
  }

  const activeProject = () => state.activeProject
  const hasProject = (name) => Object.hasOwn(state.projects, name)
  const projectNames = () => Object.keys(state.projects)
  const rootsOf = (name) => projectOf(state, name)?.roots.map((root) => ({ ...root })) || []
  const describeRoots = (name) => files.describeRoots(rootsOf(name))
  const describeProjects = () => projectNames().map((name) => ({
    name,
    active: name === state.activeProject,
    roots: describeRoots(name),
    workspace: projectOf(state, name).workspace ?? null,
    conversationUrl: projectOf(state, name).conversationUrl ?? null,
    sessions: Object.keys(state.bindings).filter((session) => state.bindings[session] === name),
  }))
  const bindings = () => ({ ...state.bindings })

  function projectForSession(sessionId, cwd) {
    const bound = sessionId ? state.bindings[sessionId] : undefined
    if (bound && projectOf(state, bound)) return bound
    if (cwd) {
      cwd = files.normalizePath(cwd)
      let best
      let bestLength = -1
      for (const [name, project] of Object.entries(state.projects)) {
        const bases = project.roots.map((root) => root.path)
        if (project.workspace) bases.push(project.workspace)
        for (const path of bases) {
          const base = files.normalizePath(path).replace(/[/\\]$/, '')
          if ((cwd === base || cwd.startsWith(base + '/') || cwd.startsWith(base + '\\')) && base.length > bestLength) {
            best = name
            bestLength = base.length
          }
        }
      }
      if (best) return best
    }
    return state.activeProject
  }

  function exposedProject() {
    if (active) return active.name
    if (projectOf(state, state.lastDelegatedProject)) return state.lastDelegatedProject
    return state.activeProject
  }

  function bindSession(session, project) {
    if (typeof session !== 'string' || !session.trim()) return { error: '会话不能为空' }
    if (project !== null && (typeof project !== 'string' || !projectOf(state, project))) return { error: `未知项目：${project}` }
    if (project === null) delete state.bindings[session]
    else state.bindings = { ...state.bindings, [session]: project }
    save()
    return { session, project }
  }

  function configure(body) {
    const prepared = {}
    if (typeof body.createProject === 'string') {
      const workspace = body.workspace ?? null
      const issue = workspaceError(workspace)
      if (issue) return { error: issue }
      const next = files.registerRoots(body.seedRoot === true && workspace
        ? [{ alias: basename(workspace) || 'root', path: workspace }]
        : [])
      if (next.error) return next
      prepared.createdRoots = next.roots
    }
    if (body.setWorkspace) {
      const issue = workspaceError(body.setWorkspace.workspace)
      if (issue) return { error: issue }
    }
    if (Array.isArray(body.roots)) {
      const next = files.registerRoots(body.roots)
      if (next.error) return next
      prepared.roots = next.roots
    }
    const next = configureProjects(state, body, pending, prepared)
    if (next.error) return next
    Object.assign(state, next.state)
    save()
    return { project: state.activeProject, roots: describeRoots() }
  }

  function updateRoots(body) {
    const project = body.project === undefined ? state.activeProject : body.project
    if (!hasProject(project)) return { error: `未知项目：${project}` }
    const selected = projectOf(state, project)
    const next = Object.hasOwn(body, 'remove')
      ? files.removeRoot(selected.roots, body.remove)
      : files.addRoot(selected.roots, body)
    if (next.error) return next
    selected.roots = next.roots
    save()
    return { project, roots: describeRoots(project) }
  }

  const tunnelStatus = () => {
    const publicUrl = getTunnelPublicUrl() || ''
    if (publicUrl && !state.ackedPublicUrl) {
      state.ackedPublicUrl = publicUrl
      save()
    }
    return { publicUrl, changed: Boolean(publicUrl) && publicUrl !== state.ackedPublicUrl }
  }

  function ackTunnel() {
    state.ackedPublicUrl = tunnelStatus().publicUrl
    save()
    return tunnelStatus()
  }

  async function delegate({
    project, mode = 'handoff', brief, conversationUrl, timeoutMs = 240000,
    title = '', session = null, kind = 'tool', signal: upstreamSignal,
  }) {
    if (upstreamSignal?.aborted) throw cancellationError(AbortSignal.abort(SESSION_CANCEL_REASON))
    if (!projectOf(state, project)) throw new Error(`未知项目：${project}`)
    const ticket = { name: project }
    pending.add(ticket)
    cancelIdleTimer()
    return schedule(async () => {
      active = ticket
      try {
        return await runDelegation(ticket.name, { mode, brief, conversationUrl, timeoutMs, title, session, kind, upstreamSignal })
      } finally {
        pending.delete(ticket)
        active = null
        if (pending.size === 0 && !browserBusy) scheduleIdleClose()
      }
    })
  }

  async function runDelegation(project, { mode, brief, conversationUrl, timeoutMs, title, session, kind, upstreamSignal }) {
    if (upstreamSignal?.aborted) throw cancellationError(AbortSignal.abort(SESSION_CANCEL_REASON))
    const error = tunnelPreflightError(tunnelStatus())
    if (error) throw new Error(error)
    const manualController = new AbortController()
    const sessionController = new AbortController()
    const cancelSession = () => sessionController.abort(SESSION_CANCEL_REASON)
    upstreamSignal?.addEventListener('abort', cancelSession, { once: true })
    const signal = AbortSignal.any([sessionController.signal, manualController.signal])
    delegationController = manualController
    // A queued delegation starts from the latest conversation, including resets.
    const selected = projectOf(state, project)
    const savedUrl = selected.conversationUrl
    const reset = selected[RESET] || 0
    const record = { id: state.nextDelegation++, project, title: title.split(/\r?\n/)[0].slice(0, 40),
      session: session ?? null, kind, startedAt: new Date(now()).toISOString(),
      finishedAt: null, ok: null, characters: null, url: null, error: null }
    const target = conversationUrl || savedUrl || (mode === 'read'
      ? state.delegations.find((entry) => entry.project === project && isConversationUrl(entry.url))?.url
      : undefined)
    lastMcpAt = 0
    delegation = record
    state.delegations.unshift(record)
    state.delegations = state.delegations.slice(0, 30)
    let result
    try {
      save()
      result = await perform({
        mode,
        brief,
        timeoutMs,
        signal,
        conversationUrl: target,
        lastActivityAt: () => lastMcpAt,
        activityGraceMs: Math.min(timeoutMs, 180000),
        maxTimeoutMs: timeoutMs + Math.min(timeoutMs, 600000),
      })
      if (signal.aborted) throw Object.assign(cancellationError(signal), { url: result.url })
      const mcp = delegationMcpResult(state.calls, record.id, { warnOnZero: mode !== 'read' })
      Object.assign(record, { ok: result.ok, characters: result.characters, url: result.url ?? null, error: result.error ?? null }, mcp)
      if (result.statusHint) record.statusHint = result.statusHint
      return { ...result, ...mcp }
    } catch (error) {
      Object.assign(record, delegationFailure(error))
      throw error
    } finally {
      record.finishedAt = new Date(now()).toISOString()
      upstreamSignal?.removeEventListener('abort', cancelSession)
      delegationController = null
      delegation = null
      const current = projectOf(state, project)
      if (current) {
        state.lastDelegatedProject = project
        if (record.ok === true && current.conversationUrl === savedUrl && (current[RESET] || 0) === reset && isConversationUrl(result?.url)) {
          current.conversationUrl = result.url
        }
      }
      save()
    }
  }

  async function stop() {
    if (delegation) {
      delegationController.abort(MANUAL_CANCEL_REASON)
      return { ok: true, cancelled: delegation.id }
    }
    return { ok: true, cancelled: null, stopped: await browser('stop') }
  }

  function recordMcpCall({ tool, startedAt, project, args, value }) {
    state.counters.total += 1
    state.counters.tools[tool] = (state.counters.tools[tool] || 0) + 1
    const display = (input) => typeof input === 'string' ? input : JSON.stringify(input ?? '')
    const root = display(args.root || rootsOf(project)[0]?.alias || '')
    const target = tool === 'read_file' ? `${root}/${display(args.path || '')}`
      : tool === 'search' ? `"${display(args.pattern || '')}" · ${args.root ? display(args.root) : rootsOf(project).map((r) => r.alias).join(', ')}`
        : tool === 'resolve_root' ? display(args.path || '') : ''
    const note = value.error || (tool === 'read_file' ? `${value.start}-${value.end}`
      : tool === 'search' ? `${value.count} 处`
        : tool === 'workspace_info' ? `${value.roots.length} 个根` : value.found ? value.root : '未找到')
    const recordedAt = now()
    state.calls.unshift({ tool, project, at: new Date(recordedAt).toISOString(), ms: recordedAt - startedAt,
      delegation: delegation?.id ?? null, target, note, refused: value.code === 'DENIED_SENSITIVE' })
    state.calls = state.calls.slice(0, 200)
    save()
    if (delegation) lastMcpAt = recordedAt
  }

  const connected = () => driver.connected()

  async function browserStatus() {
    const running = await connected()
    const info = typeof driver.info === 'function' ? driver.info() : {}
    return {
      connected: running,
      running,
      label: info.label ?? null,
      kind: info.kind ?? null,
      executable: info.executable ?? null,
      idleTimeoutMs: idleMs,
      idleCloseAt: running && idleCloseAt != null ? new Date(idleCloseAt).toISOString() : null,
    }
  }

  const activeDelegation = () => delegation && { ...delegation }
  const delegating = () => active?.name ?? null

  async function statusData() {
    return {
      project: state.activeProject,
      activeProject: state.activeProject,
      exposedProject: exposedProject(),
      delegating: delegating(),
      delegation: activeDelegation(),
      delegations: state.delegations.map((record) => ({ ...record })),
      lastDelegatedProject: state.lastDelegatedProject,
      tunnel: tunnelStatus(),
      roots: describeRoots(),
      projects: describeProjects(),
      bindings: bindings(),
      counters: { ...state.counters, tools: { ...state.counters.tools } },
      calls: state.calls.map((call) => ({ ...call })),
      browser: await browserStatus(),
    }
  }

  return {
    activeProject, hasProject, configure, bindSession, updateRoots, projectForSession,
    exposedProject, rootsOf, describeRoots, describeProjects, projectNames, bindings,
    tunnelStatus, ackTunnel, browser, browserStatus, connected, activeDelegation, delegating,
    delegate, stop, recordMcpCall, statusData, dispose: cancelIdleTimer,
  }
}
