/** DSH tools, commands, and HTTP/MCP routes for the ChatGPT bridge. */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { startGateway } from './gateway.js'
import { createDriver } from './driver.js'
import * as files from './files.js'
import { BrowserBusyError, createBridgeRuntime, delegationFailure, tunnelPreflightError } from './bridge-runtime.js'
import { isConversationUrl } from './chatgpt-page.js'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-chatgpt-pro-bridge'
export const inject = ['tools']
export { tunnelPreflightError, delegationMcpResult } from './bridge-runtime.js'

const ROUTE = '/api/chatgpt-bridge'
const PAGE_DIR = fileURLToPath(new URL('./page/', import.meta.url))
const PAGE_ASSETS = { 'page.css': 'text/css', 'main.js': 'text/javascript' }
const MCP_VERSION = '2025-06-18'
const SERVER_INFO = { name: 'chatgpt-pro-bridge', version: '0.1.0' }

const delegationOutput = {
  schema: { type: 'object', additionalProperties: true },
  render(args, value) {
    if (value?.ok) {
      const head = `◍ ChatGPT Pro · ${value.characters} 字`
      return [{ type: 'text', text: `${value.warning ? `${value.warning}\n\n` : ''}${head}\n\n${value.answer}\n\n${value.url ? `对话：${value.url}` : ''}` }]
    }
    const head = `◍ ChatGPT Pro · ${value?.cancelled ? '已取消' : '失败'}`
    const partial = value?.answer ? `\n\n已读取 ${value.characters} 字：\n\n${value.answer}` : ''
    const conversation = isConversationUrl(value?.url) ? `\n\n对话：${value.url}` : ''
    const recovery = conversation && !value?.cancelled ? '\n可用 chatgpt_bridge_read 继续读取。' : ''
    return [{ type: 'text', text: `${head}\n\n${value?.error || '未知错误'}${partial}${conversation}${recovery}` }]
  },
}

function createUserMessage(text) {
  // Equivalent to @deepseek-ai/dsh-llm/message createUserMessage for this text-only message.
  const message = structuredClone({ role: 'user', id: randomUUID(), content: [{ type: 'text', text }], source: { kind: 'user' } })
  Object.freeze(message.content[0])
  Object.freeze(message.content)
  Object.freeze(message.source)
  return Object.freeze(message)
}

const runGit = (cwd, args) =>
  new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { maxBuffer: 4 * 1024 * 1024 }, (error, stdout) =>
      resolve(error ? '' : stdout))
  })

function buildBrief(runtime, project, cwd, task, diff, status, testOutput) {
  const roots = runtime.describeRoots(project)
    .filter((root) => root.exists)
    .map((root) => `- ${root.alias} → ${root.path}`)
    .join('\n')
  return [
    `项目：${project}${cwd ? `（当前目录 ${cwd}）` : ''}`,
    '你是外脑：只做规划和审查，不要写代码文件，也不要假装执行过任何命令。',
    roots ? `通过只读 MCP 可查这些根目录：\n${roots}` : '',
    `任务：${task}`,
    status ? `工作区状态：\n\u0060\u0060\u0060\n${String(status).slice(0, 8000)}\n\u0060\u0060\u0060` : '',
    diff ? `改动：\n\u0060\u0060\u0060diff\n${String(diff).slice(0, 60000)}\n\u0060\u0060\u0060` : '',
    testOutput ? `测试输出：\n\u0060\u0060\u0060\n${String(testOutput).slice(0, 20000)}\n\u0060\u0060\u0060` : '',
    '输出要求：结论先行；按风险排序列出问题，每条给出文件:行号与改法；不确定处明确说“需要确认”。',
  ].filter(Boolean).join('\n\n')
}

/* ------------------------------------------------------------------ */
/* state                                                               */
/* ------------------------------------------------------------------ */

function stateDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'chatgpt-pro-bridge')
}

/* ------------------------------------------------------------------ */
/* MCP tool implementations                                            */
/* ------------------------------------------------------------------ */

const TOOL_SPECS = [
  {
    name: 'workspace_info',
    description: 'List the project this bridge exposes and the folders ChatGPT may read. Call this first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run(runtime, args, project) {
      return {
        project,
        readonly: true,
        roots: runtime.describeRoots(project).map((root) => ({ alias: root.alias, path: root.path, exists: root.exists })),
        note: 'Paths are relative to each root alias. Read files with read_file(root, path).',
      }
    },
  },
  {
    name: 'resolve_root',
    description: 'Map a path to the root alias that owns it, longest match first.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Absolute or root-relative path.' } },
      required: ['path'],
      additionalProperties: false,
    },
    run(runtime, args, project) {
      return files.resolveRoot(runtime.rootsOf(project), args)
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside a root. Returns numbered lines and the total line count.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Root alias; omit for the default root.' },
        path: { type: 'string', description: 'Path relative to the root.' },
        start: { type: 'integer', description: '1-based first line, default 1.' },
        end: { type: 'integer', description: 'Last line, inclusive; at most 400 lines per call.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    run(runtime, args, project) {
      return files.readFile(runtime.rootsOf(project), args)
    },
  },
  {
    name: 'search',
    description: 'Regex search across the roots. Skips build output and dependency folders.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression, case-sensitive.' },
        root: { type: 'string', description: 'Root alias; omit to search every root.' },
        maxResults: { type: 'integer', description: 'Default 40, cap 100.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    run(runtime, args, project) {
      return files.search(runtime.rootsOf(project), args)
    },
  },
]

const TOOLS = TOOL_SPECS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))

/* ------------------------------------------------------------------ */
/* JSON-RPC over HTTP                                                  */
/* ------------------------------------------------------------------ */

async function dispatch(runtime, message, project) {
  const { id, method, params } = message || {}
  const isNotification = id === undefined || id === null

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: 'Read-only bridge over local project folders. Call workspace_info first.',
      },
    }
  }
  if (method === 'notifications/initialized' || isNotification) return undefined
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } }
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } }
  if (method === 'tools/call') {
    const tool = TOOL_SPECS.find((candidate) => candidate.name === params?.name)
    if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `未知工具 ${params?.name}` } }
    const startedAt = Date.now()
    let value, failure
    try {
      value = tool.run(runtime, params?.arguments || {}, project)
    } catch (error) {
      failure = `执行失败：${error.message}`
      value = { error: failure }
    }
    runtime.recordMcpCall({ tool: tool.name, startedAt, project, args: params?.arguments || {}, value })
    return {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: failure || JSON.stringify(value, null, 2) }], isError: Boolean(value?.error) },
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法 ${method}` } }
}

async function resolveSessionTitles(ctx, bindings) {
  const unresolved = new Set(Object.keys(bindings))
  const titles = new Map()
  const saveTitle = (id, title) => {
    if (typeof title !== 'string' || !title.trim()) return
    titles.set(id, title.trim())
    unresolved.delete(id)
  }

  for (const id of unresolved) {
    try {
      const live = ctx.get?.('sessions')?.get?.(id)
      if (!live) continue
      const projections = ctx.get?.('sessionProjections')
      saveTitle(id, projections?.stateOf?.(live, 'title') ?? projections?.cachedSnapshot?.(live)?.values?.title)
    } catch {}
  }

  if (unresolved.size) {
    try {
      const query = ctx.get?.('sessionQuery')
      const cache = ctx.get?.('sessionProjectionCache')
      if (query?.listSessions && cache) {
        for (const { header } of await query.listSessions()) {
          if (!unresolved.has(header?.id)) continue
          try {
            saveTitle(header.id, (cache.cachedSnapshot?.(header) ?? cache.cachedPredecessorTitle?.(header))?.values?.title)
          } catch {}
        }
      }
    } catch {}
  }

  return Object.fromEntries(titles)
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(res, status, payload, headers = {}) {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, mcp-protocol-version, mcp-session-id',
    'access-control-allow-methods': 'POST, GET, OPTIONS',
    ...headers,
  })
  res.end(body)
}

/* ------------------------------------------------------------------ */
/* plugin                                                              */
/* ------------------------------------------------------------------ */

export function apply(ctx, config, { driver: injectedDriver } = {}) {
  let gateway
  const dir = stateDir()
  const executablePath = config?.browser?.executablePath || process.env.DSH_CHATGPT_BRIDGE_BROWSER || undefined
  const driver = injectedDriver ?? createDriver({ profileDir: join(dir, 'chrome-profile'), executablePath })
  const runtime = createBridgeRuntime({
    driver, stateFile: join(dir, 'state.json'), config, idleTimeoutMs: config?.browser?.idleTimeoutMs,
    getTunnelPublicUrl: () => gateway?.status().publicUrl || '',
  })
  ctx.effect(() => runtime.dispose)

  const cwdForTool = async (exec) => {
    try {
      return await ctx.get('workingDirectory')?.ensure?.(exec?.agent)
    } catch {
      return undefined
    }
  }

  ctx.inject(['webServer'], (web) => {
    const gatewayPort = Number(config?.gateway?.port || 0)
    if (gatewayPort > 0) {
      const instance = startGateway({
        port: gatewayPort,
        dataDir: dir,
        innerBase: web.webServer.getOrigin(),
        tunnel: { ...config?.gateway?.tunnel, provider: config?.gateway?.tunnel?.provider ?? 'ngrok' },
      })
      gateway = instance
      instance.listen().catch(() => { gateway = null })
      web.effect(() => () => {
        gateway = null
        instance.close()
      })
    }

    web.effect(() =>
      web.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        async handler(req, res) {
          const peer = req.socket?.remoteAddress || ''
          const loopback = peer === '127.0.0.1' || peer === '::1' || peer.startsWith('::ffff:127.')
          if (!loopback) return send(res, 403, { error: 'bridge 只接受本机请求；对外暴露需要先接隧道与 OAuth' })
          const origin = `http://${req.headers.host || '127.0.0.1'}`
          const url = new URL(req.url || ROUTE, origin)
          try {
            if (req.method === 'GET' && (url.pathname === `${ROUTE}/page/` || url.pathname.startsWith(`${ROUTE}/page/assets/`))) {
              const name = url.pathname === `${ROUTE}/page/` ? 'index.html' : url.pathname.slice(`${ROUTE}/page/assets/`.length)
              const type = name === 'index.html' && url.pathname === `${ROUTE}/page/` ? 'text/html' : Object.hasOwn(PAGE_ASSETS, name) ? PAGE_ASSETS[name] : null
              if (!type) return send(res, 404, { error: 'not found' })
              const contents = readFileSync(join(PAGE_DIR, name))
              res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' })
              return res.end(contents)
            }
            if (req.method === 'POST' && url.pathname === `${ROUTE}/tunnel/ack`) {
              return send(res, 200, { ok: true, tunnel: runtime.ackTunnel() })
            }
            if (req.method === 'POST' && [`${ROUTE}/browser/login`, `${ROUTE}/browser/close`].includes(url.pathname)) {
              try {
                if (url.pathname.endsWith('/close')) {
                  await runtime.browser('close')
                  return send(res, 200, { ok: true, closed: true })
                }
                return send(res, 200, await runtime.browser('login'))
              } catch (error) {
                if (!(error instanceof BrowserBusyError)) throw error
                return send(res, 400, { error: error.message })
              }
            }
            if (req.method === 'POST' && url.pathname === `${ROUTE}/delegation/stop`) {
              return send(res, 200, await runtime.stop())
            }
            if (req.method === 'OPTIONS') return send(res, 204, undefined)
            if (req.method === 'GET' && url.pathname === `${ROUTE}/status`) {
              const { project, exposedProject, delegating, delegation, delegations, lastDelegatedProject, tunnel,
                roots, projects, bindings, counters, calls, browser } = await runtime.statusData()
              return send(res, 200, {
                project, exposedProject, delegating, delegation, delegations, lastDelegatedProject, tunnel,
                endpoint: `${origin}${ROUTE}/mcp`,
                roots, projects, bindings,
                sessionTitles: await resolveSessionTitles(ctx, bindings),
                counters, calls,
                gateway: gateway ? gateway.status() : null,
                browser,
                capabilities: { readonly: true, tools: TOOLS.map((tool) => tool.name) },
              })
            }
            if (req.method === 'POST' && url.pathname === `${ROUTE}/pairing/rotate`) {
              if (!gateway) return send(res, 400, { error: 'gateway 未启动' })
              return send(res, 200, { pairingCode: gateway.rotate() })
            }
            if (req.method === 'POST' && url.pathname === `${ROUTE}/config`) {
              const body = JSON.parse((await readBody(req)) || '{}')
              const result = runtime.configure(body)
              return send(res, result.error ? 400 : 200, result)
            }
            if (req.method === 'POST' && url.pathname === `${ROUTE}/bind`) {
              const { session, project } = JSON.parse((await readBody(req)) || '{}')
              const result = runtime.bindSession(session, project)
              return send(res, result.error ? 400 : 200, result)
            }
            if (req.method === 'POST' && url.pathname === `${ROUTE}/roots`) {
              const body = JSON.parse((await readBody(req)) || '{}')
              const result = runtime.updateRoots(body)
              return send(res, result.error ? 400 : 200, result)
            }
            if (url.pathname === `${ROUTE}/mcp` || url.pathname.startsWith(`${ROUTE}/mcp/`)) {
              if (req.method === 'GET') return send(res, 405, { error: '仅支持 POST（Streamable HTTP JSON 模式）' })
              if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
              const raw = await readBody(req)
              const session = req.headers['mcp-session-id']
              let message
              try {
                message = JSON.parse(raw)
              } catch {
                return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } })
              }
              let project = runtime.exposedProject()
              if (url.pathname !== `${ROUTE}/mcp`) {
                try {
                  project = decodeURIComponent(url.pathname.slice(`${ROUTE}/mcp/`.length))
                } catch {
                  return send(res, 400, { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32602, message: '项目名编码无效' } })
                }
                if (!runtime.hasProject(project)) {
                  return send(res, 404, { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32602, message: `未知项目：${project}` } })
                }
              }
              const responses = []
              for (const item of Array.isArray(message) ? message : [message]) {
                const response = await dispatch(runtime, item, project)
                if (response) responses.push(response)
              }
              if (!responses.length) return send(res, 202, undefined)
              return send(res, 200, Array.isArray(message) ? responses : responses[0], session ? { 'mcp-session-id': session } : {})
            }
            return send(res, 404, { error: 'not found' })
          } catch (error) {
            return send(res, 500, { error: error.message })
          }
        },
      }),
    )
  })

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_status',
      description:
        'Inspect the local ChatGPT Pro bridge: project name, registered folders, MCP endpoint, and recent calls. ' +
        'Use it before handing work to ChatGPT web.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute() {
        const origin = ctx.get('webServer')?.getOrigin?.() || 'http://127.0.0.1'
        const gatewayStatus = gateway?.status()
        const { project, activeProject, exposedProject, delegating, delegation, delegations, lastDelegatedProject,
          tunnel, browser, projects, bindings, roots, counters, calls } = await runtime.statusData()
        return {
          project, activeProject, exposedProject, delegating, delegation, delegations, lastDelegatedProject,
          tunnel, browser, projects, bindings,
          sessionTitles: await resolveSessionTitles(ctx, bindings),
          endpoint: `${origin}${ROUTE}/mcp`,
          roots, counters, calls,
          gateway: gatewayStatus || null,
          tunnelState: gatewayStatus?.tunnelState || 'off',
          tunnelError: gatewayStatus?.tunnelError || '',
          configured: runtime.describeRoots().filter((root) => root.exists).length,
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_use',
      description: 'Inspect or set the project binding for the current DSH session.',
      parameters: {
        type: 'object',
        properties: { project: { type: 'string', description: 'Project name to bind to this session.' } },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args, exec) {
        const sessionId = exec?.agent?.id
        const project = args?.project
        if (project === undefined) {
          return {
            binding: runtime.bindings()[sessionId] || null,
            derived: runtime.projectForSession(sessionId, undefined),
            projects: runtime.projectNames(),
            activeProject: runtime.activeProject(),
          }
        }
        const next = runtime.bindSession(sessionId, project)
        if (next.error) return { ok: false, error: next.error }
        return { ok: true, binding: project, roots: runtime.describeRoots(project) }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_probe',
      description:
        'Call the bridge MCP endpoint the way ChatGPT would: initialize, list tools, then read one file. ' +
        'Use it after changing folders or routes to prove the endpoint still works.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Optional file path to read as part of the probe.' } },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args) {
        const origin = ctx.get('webServer')?.getOrigin?.()
        if (!origin) return { ok: false, error: 'webServer 未激活' }
        const endpoint = `${origin}${ROUTE}/mcp`
        const call = async (payload) => {
          const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          })
          return response.json()
        }
        const started = Date.now()
        await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: 'dsh-probe', version: '0.1.0' } } })
        const listed = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
        const tools = (listed?.result?.tools || []).map((tool) => tool.name)
        let sample
        if (args?.path) {
          const read = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: args.path } } })
          sample = read?.result?.content?.[0]?.text?.slice(0, 400)
        }
        return { ok: true, endpoint, tools, sample, ms: Date.now() - started }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_pairing',
      description:
        'Show the ChatGPT connector URL and the one-time pairing code for this bridge. ' +
        'Use it when the user needs to add or re-pair the connector in ChatGPT.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute() {
        if (!gateway) return { ok: false, error: 'gateway 未启动（config.gateway.port）' }
        const status = gateway.status()
        return {
          ok: true,
          url: status.publicUrl,
          provider: status.provider,
          tunnelState: status.tunnelState,
          tunnelError: status.tunnelError,
          pairingCode: status.pairingCode,
          expiresAt: status.pairingExpiresAt,
          steps: [
            'ChatGPT → 设置 → 连接器 → 新建',
            `填 ${status.publicUrl || status.localUrl}`,
            '浏览器打开授权页，输入上面的配对码',
          ],
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_rotate_pairing',
      description: 'Invalidate the current pairing code and issue a new one.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute() {
        if (!gateway) return { ok: false, error: 'gateway 未启动' }
        return { ok: true, pairingCode: gateway.rotate() }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_browser',
      description:
        'Control the plugin-owned Chrome window used to drive chatgpt.com: check status, probe or debug the page, open the login page, stop the current delegation or page generation, or close it.',
      parameters: {
        type: 'object',
        properties: { action: { type: 'string', enum: ['status', 'probe', 'debug', 'login', 'stop', 'close'], description: 'Default status.' } },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args) {
        const action = args?.action || 'status'
        try {
          if (action === 'stop') return await runtime.stop()
          const result = await runtime.browser(['probe', 'debug', 'login', 'close'].includes(action) ? action : 'status')
          return action === 'close' ? { ok: true, closed: true } : result
        } catch (error) {
          return { ok: false, error: error.message }
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_handoff',
      description:
        'Send a planning or review brief to ChatGPT web through the plugin Chrome window and return its answer. ' +
        'The brief may include a diff and test output; ChatGPT can also read files itself over the bridge MCP.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'What ChatGPT should decide or review.' },
          includeChanges: { type: 'boolean', description: 'Collect git diff and status from the session cwd for review.' },
          diff: { type: 'string', description: 'Optional unified diff or file excerpts; ignored when includeChanges is true.' },
          testOutput: { type: 'string', description: 'Optional test or build output.' },
          conversationUrl: { type: 'string', description: 'Optional existing conversation URL to continue.' },
          timeoutMs: { type: 'integer', description: 'Default 240000.' },
        },
        required: ['task'],
        additionalProperties: false,
      },
      output: delegationOutput,
      async execute(args, exec) {
        const cwd = await cwdForTool(exec)
        const project = runtime.projectForSession(exec?.agent?.id, cwd)
        try {
          let diff = args?.diff
          let status = ''
          if (args?.includeChanges) {
            if (!cwd) throw new Error('无法取得当前会话的工作目录')
            ;[diff, status] = await Promise.all([
              runGit(cwd, ['diff', '--no-color', '--unified=3']),
              runGit(cwd, ['status', '--porcelain', '-uall']),
            ])
          }
          const brief = buildBrief(runtime, project, cwd, args?.task || '', diff, status, args?.testOutput)
          const result = await runtime.delegate({
            project,
            brief,
            conversationUrl: args?.conversationUrl,
            timeoutMs: Number(args?.timeoutMs) || 240000,
            signal: exec?.signal,
            title: String(args?.task || ''),
            session: exec?.agent?.id,
            kind: args?.includeChanges ? 'review' : 'tool',
          })
          return { ...result, chars: result.answer.length }
        } catch (error) {
          return delegationFailure(error)
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_read',
      description: 'Collect the latest ChatGPT web reply without sending a new prompt, including after a handoff times out.',
      parameters: {
        type: 'object',
        properties: {
          conversationUrl: { type: 'string', description: 'Optional conversation URL to read.' },
          timeoutMs: { type: 'integer', description: 'Default 240000.' },
        },
        additionalProperties: false,
      },
      output: delegationOutput,
      async execute(args, exec) {
        const cwd = await cwdForTool(exec)
        const project = runtime.projectForSession(exec?.agent?.id, cwd)
        try {
          const result = await runtime.delegate({
            project,
            mode: 'read',
            conversationUrl: args?.conversationUrl,
            timeoutMs: Number(args?.timeoutMs) || 240000,
            signal: exec?.signal,
            title: '继续读取最新回复',
            session: exec?.agent?.id,
            kind: 'read',
          })
          return { ...result, chars: result.answer.length }
        } catch (error) {
          return delegationFailure(error)
        }
      },
    }),
  )

  ctx.inject(['commands', 'workingDirectory'], (sub) => {
    sub.effect(() =>
      sub.commands.register({
        name: 'cg-use',
        description: '查看或设置当前会话绑定的项目',
        input: { hint: '项目名' },
        handler: async (invocation) => {
          const project = invocation.rawInput.trim()
          const sessionId = invocation.agent.id
          if (!project) {
            return {
              kind: 'success',
              text: `本会话绑定：${runtime.bindings()[sessionId] || '未绑定'}\n可用项目：${runtime.projectNames().join('、')}`,
            }
          }
          const next = runtime.bindSession(sessionId, project)
          if (next.error) return { kind: 'error', text: next.error }
          return { kind: 'success', text: `本会话绑定：${project}` }
        },
      }),
    )

    sub.effect(() =>
      sub.commands.register({
        name: 'cg-review',
        description: '把当前目录的未提交改动交给 ChatGPT 网页版审查',
        handler: async (invocation) => {
          try {
            const cwd = await sub.workingDirectory.ensure(invocation.agent)
            const [diff, status] = await Promise.all([
              runGit(cwd, ['diff', '--no-color', '--unified=3']),
              runGit(cwd, ['status', '--porcelain', '-uall']),
            ])
            if (!diff.trim() && !status.trim()) return { kind: 'error', text: `${cwd} 没有未提交的改动` }
            const error = tunnelPreflightError(runtime.tunnelStatus())
            if (error) return { kind: 'error', text: error }
            invocation.agent.steer(createUserMessage(
              '请只调用一次 chatgpt_bridge_handoff，task 必须为「审查这份未提交的改动，指出最该修的地方。」，includeChanges 必须为 true，由工具收集当前会话目录的改动。不要先自行审查。工具返回后，完整答案已显示在工具卡片中，不要复述，只给简短要点。',
            ))
            return { kind: 'success', text: '已交给当前会话，通过 chatgpt_bridge_handoff 转给 ChatGPT Pro' }
          } catch (error) {
            return { kind: 'error', text: error.message }
          }
        },
      }),
    )

    sub.effect(() =>
      sub.commands.register({
        name: 'cg-ask',
        description: '把一句话问题交给 ChatGPT 网页版',
        input: { hint: '要问 ChatGPT 的话' },
        handler: async (invocation) => {
          const question = invocation.rawInput
          if (!question.trim()) return { kind: 'error', text: '用法：/cg-ask <问题>' }
          const error = tunnelPreflightError(runtime.tunnelStatus())
          if (error) return { kind: 'error', text: error }
          try {
            invocation.agent.steer(createUserMessage(
              '请只调用一次 chatgpt_bridge_handoff，将下面的问题原文作为 task，不要改写，也不要先自行回答。工具返回后，完整答案已显示在工具卡片中，不要复述，只给简短要点。\n\n问题原文：\n' + question,
            ))
            return { kind: 'success', text: '已交给当前会话，通过 chatgpt_bridge_handoff 转给 ChatGPT Pro' }
          } catch (error) {
            return { kind: 'error', text: error.message }
          }
        },
      }),
    )
  })

  ctx.effect(() =>
    ctx.tools.register({
      name: 'chatgpt_bridge_add_root',
      description: 'Expose one more local folder to the bridge (read-only). The path must exist.',
      parameters: {
        type: 'object',
        properties: {
          alias: { type: 'string', description: 'Short alias ChatGPT uses to address this folder.' },
          path: { type: 'string', description: 'Absolute folder path.' },
          project: { type: 'string', description: 'Project name; omit to use the current session project.' },
        },
        required: ['alias', 'path'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      async execute(args, exec) {
        const cwd = await cwdForTool(exec)
        const project = args?.project === undefined ? runtime.projectForSession(exec?.agent?.id, cwd) : args.project
        const result = runtime.updateRoots({ project, alias: args?.alias, path: args?.path })
        if (result.error) return { ok: false, error: result.error }
        return { ok: true, ...result }
      },
    }),
  )
}
