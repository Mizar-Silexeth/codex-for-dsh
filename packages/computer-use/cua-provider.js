/** macOS CUA provider that reuses or LaunchServices-starts the trusted helper app. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { mkdir, readFile, readdir, realpath, lstat, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

export const name = 'codex-cu-cua-provider'
export const inject = ['computerUse', 'tools', 'systemPrompt', 'subprocess', 'agents']

const CAPABILITIES = {
  platform: 'macos', systemPointer: true,
  methods: [
    'activate', 'click', 'drag', 'findApps', 'getApp', 'getCapabilities', 'getState', 'invoke',
    'listActions', 'listApps', 'listWindows', 'mouseMove', 'paste', 'performAction', 'pressKey', 'screenshot', 'scroll',
    'selectText', 'sendKeyEvent', 'setValue', 'show', 'typeText',
  ],
  appLevelAccessibility: true,
  keyboard: ['app'],
  browser: false,
  coordinateSpace: 'screenshot-pixels',
}

async function statIfPresent(path) {
  try { return await lstat(path) }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error?.code === 'EPERM' }
}

async function readBundleIdentifier(appPath) {
  try {
    const plist = await readFile(join(appPath, 'Contents', 'Info.plist'), 'utf8')
    return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1]
  } catch {
    return undefined
  }
}

/** Find the already-authorized release helper without trusting workspace paths. */
export async function findTrustedReleaseHelper(root = join(homedir(), 'Library', 'Application Support', 'DeepSeek Harness', 'Computer Use')) {
  let entries
  try { entries = await readdir(root) }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  const directApp = join(root, 'DSH Computer Use.app')
  if (await readBundleIdentifier(directApp) === 'com.deepseek.harness.computer-use') {
    const executablePath = join(directApp, 'Contents', 'MacOS', 'dsh-cua-native')
    if (existsSync(executablePath)) return { appPath: directApp, executablePath: await realpath(executablePath) }
  }
  for (const entry of entries.sort()) {
    const appPath = join(root, entry, 'DSH Computer Use.app')
    if (await readBundleIdentifier(appPath) !== 'com.deepseek.harness.computer-use') continue
    const executablePath = join(appPath, 'Contents', 'MacOS', 'dsh-cua-native')
    if (!existsSync(executablePath)) continue
    return { appPath, executablePath: await realpath(executablePath) }
  }
  return undefined
}

function appForExecutable(executablePath) {
  return dirname(dirname(dirname(executablePath)))
}

function isFreshFile(info, previous, spawnedAt) {
  if (info === undefined) return false
  if (info.mtimeMs < spawnedAt - 1) return false
  return previous === undefined || info.ino !== previous.ino || info.mtimeMs !== previous.mtimeMs
}

/** Managed channel that reuses a live LaunchServices helper or owns a direct --serve process. */
export function managedChannel(owner, config) {
  if (typeof owner?.subprocess?.spawn !== 'function') {
    throw new Error('CUA subprocess service is unavailable')
  }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  // Startup can fail before the socket listeners below are installed. Attach the
  // error sink now so reporting an early failure can never become an unhandled
  // EventEmitter error and terminate the DSH host process.
  stdout.on('error', () => {})
  let socket
  let processHandle
  let finished = false
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const finish = () => {
    if (finished) return
    finished = true
    resolveDone()
  }

  const start = async () => {
    const release = await findTrustedReleaseHelper(config.helperSearchRoot)
    const helper = release?.executablePath ?? await realpath(config.helperPath)
    const appPath = release?.appPath ?? appForExecutable(helper)
    const bundleId = await readBundleIdentifier(appPath)
    const trustedDev = bundleId === 'com.deepseek.harness.computer-use.dev'
      || bundleId?.startsWith('com.deepseek.harness.computer-use.dev.') === true
    if (release === undefined && !trustedDev) {
      throw new Error('CUA helper must be a trusted DSH Computer Use application')
    }
    const runtimeKey = createHash('sha256').update(await readFile(helper)).digest('hex')
    const directory = `/tmp/dsh-cua-${userInfo().uid}`
    await mkdir(directory, { mode: 0o700 }).catch(error => { if (error?.code !== 'EEXIST') throw error })
    const info = await stat(directory)
    if (!info.isDirectory() || info.uid !== userInfo().uid || (info.mode & 0o777) !== 0o700) {
      throw new Error('CUA runtime directory must be a real owner-only directory')
    }
    const socketPath = join(directory, `${runtimeKey}.sock`)
    const readyPath = join(directory, `${runtimeKey}.ready`)
    const previousReady = await statIfPresent(readyPath)
    const previousSocket = await statIfPresent(socketPath)
    const liveReady = async () => {
      const [readyInfo, socketInfo] = await Promise.all([statIfPresent(readyPath), statIfPresent(socketPath)])
      if (!readyInfo?.isFile() || !socketInfo?.isSocket()) return false
      let ready
      try { ready = JSON.parse(await readFile(readyPath, 'utf8')) }
      catch { return false }
      return ready?.type === 'ready' && ready.protocol === 1 && ready.runtimeKey === runtimeKey && processIsAlive(ready.pid)
    }
    // LaunchServices gives the helper its own TCC identity. Never fall back to a
    // sandbox-attributed direct spawn: that copy can report the wrong permissions.
    if (!await liveReady()) {
      const spawnedAt = Date.now()
      if (process.env.CUA_DEBUG) console.error('[cua-debug] spawn helper app', appPath, runtimeKey)
      processHandle = owner.subprocess.spawn({
        argv: ['/usr/bin/open', '-g', '-n', '-a', appPath, '--args', '--serve',
          '--startup-id', randomUUID(), '--runtime-key', runtimeKey,
          '--runtime-directory', directory, '--startup-timeout-ms', String(config.connectTimeoutMs)],
        cwd: config.cwd,
        graceMs: config.graceMs,
        stdio: { stdin: 'ignore', stdout: 'ignore', stderr: { maxBytes: 8192 } },
      })
      if (process.env.CUA_DEBUG) processHandle.done.then(outcome => console.error('[cua-debug] launch exit', outcome))
      const deadline = Date.now() + config.connectTimeoutMs
      while (true) {
        if (Date.now() >= deadline) throw new Error('CUA helper did not publish a fresh ready record and socket')
        const [readyInfo, socketInfo] = await Promise.all([statIfPresent(readyPath), statIfPresent(socketPath)])
        if (readyInfo?.isFile() && socketInfo?.isSocket()) {
          let ready
          try { ready = JSON.parse(await readFile(readyPath, 'utf8')) }
          catch { ready = undefined }
          if (ready?.type === 'ready' && ready.protocol === 1 && ready.runtimeKey === runtimeKey) {
            const fresh = isFreshFile(readyInfo, previousReady, spawnedAt)
              && isFreshFile(socketInfo, previousSocket, spawnedAt)
            if (fresh || processIsAlive(ready.pid)) break
          }
        }
        await delay(25)
      }
    }
    socket = new Socket()
    let handshakeBuffer = Buffer.alloc(0)
    let handedOff = false
    const handshakeTimer = setTimeout(() => {
      if (handedOff) return
      stdout.destroy(new Error('NATIVE_PROTOCOL: CUA helper handshake timed out'))
      socket.destroy()
    }, config.connectTimeoutMs)
    const onHandshakeData = chunk => {
      handshakeBuffer = Buffer.concat([handshakeBuffer, chunk])
      const newline = handshakeBuffer.indexOf(10)
      if (newline < 0) return
      const line = handshakeBuffer.subarray(0, newline)
      const rest = handshakeBuffer.subarray(newline + 1)
      handshakeBuffer = Buffer.alloc(0)
      let ready
      try { ready = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)) }
      catch (error) { stdout.destroy(error); socket.destroy(); return }
      if (ready.type === 'error') {
        stdout.destroy(new Error(`${ready.code ?? 'NATIVE_PROTOCOL'}: ${ready.message ?? 'helper refused handshake'}`))
        socket.destroy()
        return
      }
      if (ready.type !== 'ready' || ready.runtimeKey !== runtimeKey || ready.protocol !== 1) {
        stdout.destroy(new Error('NATIVE_PROTOCOL: helper returned an invalid ready frame'))
        socket.destroy()
        return
      }
      handedOff = true
      clearTimeout(handshakeTimer)
      socket.removeListener('data', onHandshakeData)
      if (rest.length > 0) stdout.write(rest)
      socket.on('data', chunk => stdout.write(chunk))
      stdin.pipe(socket)
    }
    socket.on('data', onHandshakeData)
    socket.on('error', error => { if (process.env.CUA_DEBUG) console.error('[cua-debug] socket error', error); stdout.destroy(error) })
    socket.on('close', () => { clearTimeout(handshakeTimer); if (process.env.CUA_DEBUG) console.error('[cua-debug] socket close'); stdout.end(); finish() })
    socket.on('connect', () => {
      const { maxRequestBytes, maxResponseBytes, axTimeoutMs, textEventIntervalMs, maxClickHoldMs,
        screenshotTimeoutMs, timeoutMs, graceMs } = config
      socket.write(JSON.stringify({ type: 'hello', protocol: 1, runtimeKey,
        config: { maxRequestBytes, maxResponseBytes, axTimeoutMs, textEventIntervalMs, maxClickHoldMs,
          screenshotTimeoutMs, timeoutMs, graceMs } }) + '\n')
    })
    stdin.on('error', () => {})
    socket.connect(socketPath)
  }

  start().catch(error => { if (process.env.CUA_DEBUG) console.error('[cua-debug] start error', error); stdout.destroy(error); finish() })
  return {
    stdin,
    stdout,
    done,
    close() {
      socket?.end()
      processHandle?.terminate()
    },
    async waitForClose() {
      await done
      await processHandle?.waitForExit().catch(() => {})
    },
  }
}

export async function apply(ctx, config) {
  const installDir = process.env.DSH_INSTALL_DIR ?? process.cwd()
  const candidates = [join(installDir, 'apps', 'cli', 'package.json'), join(installDir, 'package.json')]
  const resolvers = candidates.filter(existsSync).map(candidate => createRequire(candidate))
  if (resolvers.length === 0) throw new Error('Cannot locate a DSH package.json for CUA dependencies')
  const load = async specifier => {
    let lastError
    for (const require of resolvers) {
      try { return await import(pathToFileURL(require.resolve(specifier)).href) }
      catch (error) { lastError = error }
    }
    throw lastError
  }
  const [{ default: Schema }, { CuaConfigFields }, { installCua }, { GUIDANCE }] = await Promise.all([
    load('@deepseek-ai/schemastery'),
    load('@deepseek-ai/dsh-cua/config'),
    load('@deepseek-ai/dsh-cua'),
    load('@deepseek-ai/dsh-experimental-cua-macos'),
  ])
  const validated = Schema.object({ ...CuaConfigFields, helperSearchRoot: Schema.string() })(config)
  const facadeUrl = new URL('./codex-cua-facade.js', import.meta.url).href
  const guidance = `${GUIDANCE}\n\nCodex-style high-value facade (optional):\n\n\`\`\`ts\nvar { connectCodexCua } = await import(${JSON.stringify(facadeUrl)});\nvar codexCua = connectCodexCua(() => tools.cua);\nvar appState = await codexCua.getAppState('App Name', { windowId: 7 });\n\`\`\`\n\ngetAppState returns the native AX state, screenshot, semantic revision/diff, and facade-local usage in one call. System-wide recent-use/frequency remains UNVER because the DSH CUA binding does not expose it.`
  installCua(ctx, validated, {
    helperPath: validated.helperPath,
    createChannel: (owner, channelConfig) => managedChannel(owner, {
      ...channelConfig,
      ...(validated.helperSearchRoot === undefined ? {} : { helperSearchRoot: validated.helperSearchRoot }),
    }),
    guidance,
    capabilities: CAPABILITIES,
    permissionParameters: (_method, permission, locale) => ({ permission, locale }),
  })
}
