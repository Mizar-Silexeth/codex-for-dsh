#!/usr/bin/env node
/** Deterministic native-protocol fixture; never reads or controls the desktop. */
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const argument = name => args[args.indexOf(name) + 1]
const runtimeKey = argument('--runtime-key')
const runtimeDirectory = argument('--runtime-directory')
if (!runtimeKey || !runtimeDirectory) throw new Error('Fixture requires runtime identity and directory')
const socketPath = join(runtimeDirectory, `${runtimeKey}.sock`)
const readyPath = join(runtimeDirectory, `${runtimeKey}.ready`)
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC'
const bounds = { x: 40, y: 60, width: 320, height: 200 }
const app = { appHandle: 'fixture-app', pid: 9, name: 'Fixture', bundleId: 'test.fixture', running: true }
const windows = [{ windowId: 7, appName: 'Fixture', title: 'CUA fixture', bounds, isOnScreen: true, onCurrentSpace: true }]

mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 })
for (const path of [socketPath, readyPath]) {
  if (existsSync(path)) unlinkSync(path)
}

let value = ''
let generation = 0
let acquired = false
const sockets = new Set()
const eventLog = process.env.CUA_FIXTURE_EVENT_LOG
const record = (event, data = {}) => {
  if (eventLog) appendFileSync(eventLog, JSON.stringify({ event, pid: process.pid, at: Date.now(), ...data }) + '\n')
}
record('start', { socketPath })

function refuse(code, message) { throw Object.assign(new Error(message), { code }) }

function call(method, params) {
  record('call', { method, params })
  if (method === 'getCapabilities') return { sessionLocked: false, permissions: { accessibility: true, screenRecording: true } }
  if (method === 'listApps') return [{ pid: app.pid, name: app.name, bundleId: app.bundleId }]
  if (method === 'findApps') return [{ id: app.bundleId, displayName: app.name, path: '/Applications/Fixture.app', isRunning: true, pid: app.pid }]
  if (method === 'permissionStatus') return { platform: 'darwin', accessibility: true, screenRecording: true, helper: { pid: process.pid }, parent: { pid: process.ppid } }
  if (method === 'getApp') {
    if (!['Fixture', 'test.fixture', '9'].includes(params.selector)) refuse('APP_NOT_FOUND', 'Select the running Fixture application')
    acquired = true
    return { ...app, authorization: { id: 'a'.repeat(64), name: 'Fixture', executablePath: '/fixture/app', persistable: true } }
  }
  if (!acquired || params.appHandle !== app.appHandle) refuse('APP_NOT_FOUND', 'Acquire the Fixture application first')
  if (params.windowId !== undefined && params.windowId !== 7) refuse('WINDOW_UNAVAILABLE', 'Window is closed or belongs to another application')
  if (method === 'listWindows') return windows
  if (method === 'getState') {
    generation++
    return {
      appHandle: app.appHandle,
      windowId: params.windowId ?? null,
      focusedWindowId: 7,
      snapshotId: `fixture-snapshot-${generation}`,
      tree: `AX scope=${params.windowId === undefined ? 'application' : 'window'} offsets=UTF-16\n- [0] AXButton "Increment"\n- [1] AXTextField value=${JSON.stringify(value)} placeholder="Fixture text"\n- AXStaticText "Count: 0"`,
      windows,
      truncated: false,
    }
  }
  if (method === 'screenshot') {
    return { windowId: params.windowId, mimeType: 'image/png', data: png, pixelWidth: 1, pixelHeight: 1, bounds, coordinateSpace: 'window-points' }
  }
  if (method === 'pressKey') {
    if (params.key === 'F8') value = value === '' ? 'hello' : ''
    return { dispatched: true }
  }
  refuse('UNSUPPORTED_OPERATION', method)
}

const server = createServer({ allowHalfOpen: true }, socket => {
  sockets.add(socket)
  record('connect')
  let connected = false
  const input = createInterface({ input: socket })
  input.on('line', line => {
    const request = JSON.parse(line)
    if (!connected) {
      if (request.type !== 'hello' || request.protocol !== 1 || request.runtimeKey !== runtimeKey) {
        socket.destroy()
        return
      }
      connected = true
      socket.write(JSON.stringify({ type: 'ready', protocol: 1, runtimeKey, pid: process.pid, instanceId: randomUUID() }) + '\n')
      return
    }
    if (request.type === 'cancel') return
    let response
    try { response = { id: request.id, result: call(request.method, request.params) } }
    catch (error) { response = { id: request.id, error: { code: error.code ?? 'FIXTURE_ERROR', message: error.message } } }
    socket.write(JSON.stringify(response) + '\n')
  })
  const release = () => {
    if (!sockets.delete(socket)) return
    record('disconnect', { remaining: sockets.size })
    socket.end()
    if (sockets.size === 0) process.exit(0)
  }
  socket.once('end', release)
  socket.once('close', release)
  socket.on('error', () => socket.destroy())
})

server.listen(socketPath, () => {
  const temporary = `${readyPath}.${process.pid}`
  writeFileSync(temporary, JSON.stringify({ type: 'ready', protocol: 1, runtimeKey, pid: process.pid, instanceId: randomUUID() }), { mode: 0o600 })
  renameSync(temporary, readyPath)
})

function shutdown(signal) {
  record('signal', { signal })
  for (const socket of sockets) socket.destroy()
  server.close(() => {
    for (const path of [socketPath, readyPath]) {
      try { unlinkSync(path) } catch (error) { if (error?.code !== 'ENOENT') throw error }
    }
    process.exit(0)
  })
}
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
process.once('exit', () => {
  record('exit')
  for (const path of [socketPath, readyPath]) {
    try { unlinkSync(path) } catch (error) { if (error?.code !== 'ENOENT') throw error }
  }
})
