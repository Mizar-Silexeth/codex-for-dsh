// Reproducible-build gate for the macOS sandbox Chromium helper.
//
// WHY: the prebuilt ad-hoc-signed arm64 .app used to be committed into git
// (audit #5: violates reproducible builds + excludes Intel). It is now built
// from main.swift by helper/build.sh (swiftc -O, ad-hoc codesign, strict
// verify) so the product repo ships SOURCE, not a binary blob. This module
// gives build.mjs and check.mjs ONE definition of "where the helper app lives
// and how to make sure it exists":
//   - macOS: build it via build.sh if it is missing (needs Xcode CLT swiftc);
//   - other platforms: the LaunchServices helper is macOS-only, so its
//     absence is EXPECTED, not an error — return {present:false} and let the
//     macOS-only code paths / their tests self-skip.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const agentBrowserRoot = dirname(dirname(fileURLToPath(import.meta.url)))

export const HELPER_APP_PATH = join(
  agentBrowserRoot, 'packages', 'host', 'helper', 'build', 'SandboxChromiumHelper.app',
)
export const HELPER_BINARY_PATH = join(HELPER_APP_PATH, 'Contents', 'MacOS', 'SandboxChromiumHelper')
const BUILD_SCRIPT = join(agentBrowserRoot, 'packages', 'host', 'helper', 'build.sh')

/**
 * Ensure the sandbox helper app exists on disk, building it from source when
 * needed. Returns {present, built, reason}. Never throws on a non-macOS host.
 *
 * @param {{force?: boolean, quiet?: boolean}} [options]
 */
export function ensureHelperApp(options = {}) {
  const exists = existsSync(HELPER_BINARY_PATH)
  if (exists && !options.force) {
    return { present: true, built: false }
  }
  if (process.platform !== 'darwin') {
    return {
      present: false,
      built: false,
      reason: `SandboxChromiumHelper is a macOS LaunchServices helper; not built on ${process.platform}`,
    }
  }
  if (!options.quiet) {
    console.log('building SandboxChromiumHelper from main.swift (helper/build.sh)…')
  }
  execFileSync('/bin/bash', [BUILD_SCRIPT], { cwd: dirname(BUILD_SCRIPT), stdio: options.quiet ? 'ignore' : 'inherit' })
  if (!existsSync(HELPER_BINARY_PATH)) {
    throw new Error(`helper/build.sh completed but ${HELPER_BINARY_PATH} is still missing`)
  }
  return { present: true, built: true }
}
