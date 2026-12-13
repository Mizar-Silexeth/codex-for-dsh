import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launchSandboxChromium } from './sandbox-launch.mjs'

const execFileAsync = promisify(execFile)
const helperDir = path.dirname(fileURLToPath(import.meta.url))
const helperAppPath = path.join(helperDir, 'build', 'SandboxChromiumHelper.app')
const buildScript = path.join(helperDir, 'build.sh')
const fixtureSource = path.join(helperDir, 'test-fixtures', 'fake-chromium.mjs')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function exists(filePath) {
  try {
    await fs.lstat(filePath)
    return true
  } catch {
    return false
  }
}

async function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function cdpCall(socket, method, params = {}) {
  const id = 1
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`CDP ${method} timed out`))
    }, 3000)
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      const nul = buffer.indexOf(0)
      if (nul < 0) return
      const message = JSON.parse(buffer.subarray(0, nul).toString('utf8'))
      if (message.id !== id) return
      cleanup()
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    }
    const onClose = () => {
      cleanup()
      reject(new Error(`socket closed before CDP ${method} response`))
    }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
    }
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.write(Buffer.from(`${JSON.stringify({ id, method, params })}\0`, 'utf8'))
  })
}

async function main() {
  try {
    await fs.access(path.join(helperAppPath, 'Contents', 'MacOS', 'SandboxChromiumHelper'))
  } catch {
    await execFileAsync('/bin/bash', [buildScript], { timeout: 120_000 })
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-self-test-'))
  await fs.chmod(root, 0o700)
  const fixtureDir = path.join(root, 'fixture')
  const profileDir = path.join(root, 'profile')
  await fs.mkdir(fixtureDir, 0o700)
  await fs.mkdir(profileDir, 0o700)
  const fixtureWrapper = path.join(fixtureDir, 'fake-chromium')
  await fs.writeFile(fixtureWrapper, `#!/bin/sh
exec ${shellQuote(process.execPath)} ${shellQuote(fixtureSource)} "$@"
`, { mode: 0o700 })
  await fs.chmod(fixtureWrapper, 0o700)

  let launch
  let checks = 0
  try {
    launch = await launchSandboxChromium({
      chromiumPath: fixtureWrapper,
      profileDir,
      chromiumArgs: ['--no-first-run'],
      launchTimeoutMs: 8000,
      handshakeTimeoutMs: 1500,
    })
    checks += 1

    const version = await cdpCall(launch.socket, 'Browser.getVersion')
    assert.equal(version.product, 'fixture-chromium')
    checks += 1

    const commandLine = await cdpCall(launch.socket, 'Browser.getBrowserCommandLine')
    assert.ok(commandLine.arguments.includes('--headless=new'))
    assert.ok(commandLine.arguments.includes('--remote-debugging-pipe'))
    assert.equal(commandLine.arguments.some(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox=')), false)
    assert.equal(commandLine.arguments.some(arg => arg === '--disable-setuid-sandbox' || arg.startsWith('--disable-setuid-sandbox=')), false)
    assert.equal(commandLine.arguments.some(arg => arg.startsWith('--remote-debugging-port')), false)
    checks += 1

    assert.equal((await fs.stat(launch.context.runtimeDir)).mode & 0o777, 0o700)
    assert.equal((await fs.stat(launch.context.socketPath)).mode & 0o777, 0o600)
    assert.equal((await fs.stat(launch.context.readyPath)).mode & 0o777, 0o600)
    checks += 1

    const closed = new Promise(resolve => launch.socket.once('close', resolve))
    assert.deepEqual(await cdpCall(launch.socket, 'Browser.close'), {})
    await closed
    checks += 1

    const deadline = Date.now() + 5000
    while (Date.now() < deadline && (await pidAlive(launch.ready.chromiumPid) || await pidAlive(launch.ready.helperPid))) {
      await sleep(20)
    }
    assert.equal(await pidAlive(launch.ready.chromiumPid), false)
    assert.equal(await pidAlive(launch.ready.helperPid), false)
    assert.equal(await exists(launch.context.socketPath), false)
    checks += 1

    console.log(JSON.stringify({ ok: true, checks, helperPid: launch.ready.helperPid, chromiumPid: launch.ready.chromiumPid }))
  } finally {
    await launch?.dispose().catch(() => {})
    for (const filePath of [fixtureWrapper, path.join(profileDir, 'argv.json')]) {
      await fs.unlink(filePath).catch(() => {})
    }
    for (const dirPath of [profileDir, fixtureDir, root]) {
      try {
        await fs.rmdir(dirPath)
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error
      }
    }
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
