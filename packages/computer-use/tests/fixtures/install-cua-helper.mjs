/** Install a per-run native fixture identity so parallel tests never share a socket. */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Copy the deterministic helper into a per-run unsigned Dev app identity. */
export async function installCuaHelper(root) {
  const source = await readFile(new URL('./cua-helper.mjs', import.meta.url), 'utf8')
  const appPath = join(root, 'CUA Fixture.app')
  const helperPath = join(appPath, 'Contents', 'MacOS', 'cua-helper.mjs')
  await mkdir(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(helperPath, `${source}\n// Fixture run: ${randomUUID()}\n`)
  await chmod(helperPath, 0o700)
  const bundleId = `com.deepseek.harness.computer-use.dev.fixture.${randomUUID()}`
  await writeFile(join(appPath, 'Contents', 'Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleExecutable</key><string>cua-helper.mjs</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`)
  const signed = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', appPath], { encoding: 'utf8' })
  if (signed.error) {
    // e.g. ENOENT when the macOS-only codesign tool is used on Linux.
    throw new Error(`codesign could not run on ${process.platform}: ${signed.error.message}`, { cause: signed.error })
  }
  if (signed.status !== 0) throw new Error(`fixture codesign failed: ${signed.stderr || signed.stdout}`)
  return helperPath
}
