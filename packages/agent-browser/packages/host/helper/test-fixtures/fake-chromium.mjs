#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const profileArg = argv.find(arg => arg.startsWith('--user-data-dir='))
if (!profileArg) {
  process.stderr.write('fake Chromium requires --user-data-dir\n')
  process.exit(64)
}
const profileDir = profileArg.slice('--user-data-dir='.length)
fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 })
fs.writeFileSync(path.join(profileDir, 'argv.json'), JSON.stringify(argv), { mode: 0o600 })

function writeAll(bytes) {
  let offset = 0
  while (offset < bytes.length) {
    offset += fs.writeSync(4, bytes, offset, bytes.length - offset)
  }
}

const chunk = Buffer.alloc(64 * 1024)
const ignoreEof = argv.includes('--dsh-fixture-ignore-eof')
const waitForever = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
if (argv.includes('--dsh-fixture-raw-echo')) {
  while (true) {
    const count = fs.readSync(3, chunk, 0, chunk.length, null)
    if (count === 0) {
      if (ignoreEof) waitForever()
      else process.exit(0)
    }
    writeAll(chunk.subarray(0, count))
  }
} else {
  let buffer = Buffer.alloc(0)
  while (true) {
    const count = fs.readSync(3, chunk, 0, chunk.length, null)
    if (count === 0) {
      if (ignoreEof) waitForever()
      else process.exit(0)
    }
    buffer = Buffer.concat([buffer, chunk.subarray(0, count)])
    while (true) {
      const nul = buffer.indexOf(0)
      if (nul < 0) break
      const body = buffer.subarray(0, nul)
      buffer = buffer.subarray(nul + 1)
      if (body.length === 0) continue
      const request = JSON.parse(body.toString('utf8'))
      const respond = result => writeAll(Buffer.from(`${JSON.stringify({ id: request.id, result })}\0`, 'utf8'))
      switch (request.method) {
        case 'Browser.getVersion':
          respond({ product: 'fixture-chromium', protocolVersion: '1.3' })
          break
        case 'Browser.getBrowserCommandLine':
          respond({ arguments: argv })
          break
        case 'Browser.close':
          respond({})
          process.exit(0)
        case 'Fixture.crash':
          process.kill(process.pid, 'SIGKILL')
          break
        case 'Fixture.echo':
          respond(request.params ?? {})
          break
        default:
          writeAll(Buffer.from(`${JSON.stringify({ id: request.id, error: { code: -32601, message: `unknown fixture method ${request.method}` } })}\0`, 'utf8'))
      }
    }
  }
}
