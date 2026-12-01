/**
 * Browser driver for chatgpt.com.
 *
 * Owns one Chrome instance launched against a dedicated profile, then talks to
 * it over CDP. Because the browser is a separate process, reloading the plugin
 * does not lose the login: the driver reconnects to the same Chrome.
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import {
  CHATGPT_ORIGIN, checkAborted, debugPage, inspectPage, isConversationUrl, loginPage,
  runHandoff, runRead, statusPage, stopGeneration,
} from './chatgpt-page.js'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const CHROME_FOR_TESTING = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
const DEBUG_PORT = 9333
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function resolveBrowserExecutable({
  executablePath, playwrightExecutablePath, homeDir = homedir(),
  browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH, exists = existsSync, readdir = readdirSync,
} = {}) {
  const describe = (path) => {
    if (path.includes('Chrome for Testing')) return { path, kind: 'chrome-for-testing', label: 'Chrome for Testing' }
    if (path.includes('Google Chrome')) return { path, kind: 'chrome', label: 'Google Chrome' }
    return { path, kind: 'custom', label: basename(path) || 'Custom Browser' }
  }
  if (typeof executablePath === 'string' && executablePath.length) return describe(executablePath)

  const candidates = [
    playwrightExecutablePath,
    join('/Applications', CHROME_FOR_TESTING),
    join(homeDir, 'Applications', CHROME_FOR_TESTING),
  ]
  const installed = candidates.find((path) => path && exists(path))
  if (installed) return describe(installed)

  const caches = new Set([browsersPath, join(homeDir, 'Library', 'Caches', 'ms-playwright'), join(homeDir, '.cache', 'ms-playwright')])
  for (const cache of caches) {
    if (!cache || !exists(cache)) continue
    let entries
    try {
      entries = readdir(cache, { withFileTypes: true })
    } catch {
      continue
    }
    const revisions = entries
      .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
      .sort((a, b) => Number(b.name.slice(9)) - Number(a.name.slice(9)))
    for (const { name } of revisions) {
      for (const layout of ['chrome-mac-arm64', 'chrome-mac']) {
        const path = join(cache, name, layout, CHROME_FOR_TESTING)
        if (exists(path)) return describe(path)
      }
    }
  }
  return describe(CHROME)
}

export function createDriver({
  profileDir, executablePath, debugPort = DEBUG_PORT, log = () => {},
  fetchImpl = fetch, spawnImpl = spawn, killImpl = process.kill, connectOverCDPImpl,
  resolveExecutableImpl = resolveBrowserExecutable, sleepImpl = sleep,
}) {
  const endpoint = `http://127.0.0.1:${debugPort}`
  let browser
  let child
  let lastPage
  let launched = null

  const debugReady = async () => {
    try {
      return (await fetchImpl(`${endpoint}/json/version`)).ok
    } catch {
      return false
    }
  }

  const launchChrome = async (chromium) => {
    const executable = resolveExecutableImpl({ executablePath, playwrightExecutablePath: chromium?.executablePath?.() })
    child = spawnImpl(executable.path, [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-features=HttpsUpgrades',
    ], { detached: true, stdio: 'ignore' })
    let launchError
    child.once?.('error', (error) => { launchError = error })
    child.unref()
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await debugReady()) {
        launched = executable
        return
      }
      if (launchError) throw launchError
      await sleepImpl(250)
    }
    throw new Error('Chrome 的调试端口一直没起来')
  }

  const loadChromium = async () => {
    if (connectOverCDPImpl) return undefined
    try {
      return (await import('playwright-core')).chromium
    } catch {
      throw new Error('缺少 playwright-core：在插件目录执行 npm i playwright-core@1.65.0 后重载 bundle')
    }
  }

  const connect = (chromium) => connectOverCDPImpl
    ? connectOverCDPImpl(endpoint)
    : chromium.connectOverCDP(endpoint)

  const ensure = async (allowLaunch = true) => {
    if (browser?.isConnected?.()) return browser
    const chromium = await loadChromium()
    if (allowLaunch && !(await debugReady())) await launchChrome(chromium)
    lastPage = undefined
    browser = await connect(chromium)
    log('attached to chrome')
    return browser
  }

  const currentPage = async (allowLaunch) => {
    const instance = await ensure(allowLaunch)
    if (lastPage && !lastPage.isClosed()) return lastPage
    const context = instance.contexts()[0]
    const pages = context.pages()
    lastPage = pages.find((page) => {
      const url = page.url()
      return isConversationUrl(url) || url.startsWith(CHATGPT_ORIGIN)
    }) || pages[0] || (await context.newPage())
    return lastPage
  }

  const probe = async () => inspectPage(await currentPage())

  const status = async () => {
    if (!(await debugReady())) return { running: false, loggedIn: false, url: '' }
    try {
      return await statusPage(await currentPage(false))
    } catch (error) {
      return { running: false, loggedIn: false, url: '', error: error.message }
    }
  }

  const debug = async () => debugPage(await currentPage())

  const login = async () => {
    await loginPage(await currentPage())
    return status()
  }

  const handoff = async (options) => {
    checkAborted(options.signal)
    return runHandoff(await currentPage(), options)
  }

  const read = async (options) => {
    checkAborted(options.signal)
    return runRead(await currentPage(), options)
  }

  const stop = async () => {
    if (!(await debugReady())) return false
    return stopGeneration(await currentPage(false))
  }

  const info = () => {
    const { path, kind, label } = launched ?? resolveExecutableImpl({ executablePath })
    return { executable: path, label, kind }
  }

  const close = async () => {
    try {
      let instance = browser
      try {
        if (!instance?.isConnected?.() && await debugReady()) {
          instance = await connect(await loadChromium())
        }
        if (instance?.isConnected?.()) {
          const session = await instance.newBrowserCDPSession()
          await session.send('Browser.close')
        }
      } catch {
        // Chrome can disconnect while handling Browser.close.
      } finally {
        await instance?.close().catch(() => {})
      }

      for (let attempt = 0; attempt < 12 && await debugReady(); attempt += 1) {
        await sleepImpl(250)
      }
      if (child?.pid && await debugReady()) {
        try {
          killImpl(child.pid, 'SIGTERM')
        } catch (error) {
          if (error.code !== 'ESRCH') throw error
        }
      }
    } finally {
      browser = undefined
      lastPage = undefined
      child = undefined
      launched = null
    }
    return { ok: true }
  }

  return { status, probe, debug, login, handoff, read, stop, close, ensure, connected: debugReady, info }
}
