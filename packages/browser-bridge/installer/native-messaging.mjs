#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  BROWSER_NAMES,
  DEFAULT_HOST_PATH,
  InstallerError,
  inspectManifest,
  installManifest,
  parseExtensionIdsFile,
  parseReleaseManifest,
  planInstall,
  releaseHostFor,
  uninstallManifest,
  validateBrowser,
  validateExtensionId,
  validateHostPath,
} from './lib.mjs'

const TEMPLATE_URL = new URL('./manifest.template.json', import.meta.url)

const HELP = `DSH Browser Bridge native messaging installer (macOS)

Usage:
  node installer/native-messaging.mjs render --browser chrome --extension-id <id> [--host-path <path>]
  node installer/native-messaging.mjs install --browser <chrome|edge|brave|chromium|vivaldi|opera|all> --extension-id <id> --release-manifest <release.json> [--dry-run|--check]
  node installer/native-messaging.mjs install --browser all --extension-ids-file <ids.json> --release-manifest <release.json> [--dry-run|--check]
  node installer/native-messaging.mjs uninstall --browser <browser|all> --extension-id <id> [--dry-run|--check]
  node installer/native-messaging.mjs status [--browser <browser|all>] [--check] [--json]

Options:
  --browser <name>          Target browser. Status defaults to all.
  --extension-id <id>       32-character Chromium extension ID for one browser.
  --extension-ids-file      JSON object mapping browser names to extension IDs.
  --release-manifest        Trusted build manifest pinning host path, SHA-256, and Team ID.
  --host-path <path>        Absolute native host path; must match the release manifest in production.
  --allow-unsigned-test-host Explicit development-only bypass for signature/hash admission.
  --local-only-trust       Require a valid ad-hoc signature for a local test host; never production.
  --ad-hoc                 Alias for --local-only-trust.
  --dry-run                 Print the plan without writing anything.
  --check                   Read-only verification; exit 1 when state is not desired/healthy.
  --json                    Machine-readable output for install/uninstall/status.
  -h, --help                Show this help.

Environment fallbacks:
  DSH_EXTENSION_ID
  DSH_EXTENSION_IDS_FILE
  DSH_RELEASE_MANIFEST
  DSH_BROWSER_HOST_PATH

Safety:
  - Writes only ~/Library/Application Support/<browser>/NativeMessagingHosts/dev.dsh.browserbridge.json.
  - Backs up an existing manifest before replacement or removal.
  - Production install verifies pinned SHA-256, codesign Team ID, and notarization.
  - Local-only trust verifies an ad-hoc signature and is never production admission.
  - Uses same-directory temporary files, atomic rename, fsync, verification, and rollback.
  - Uninstall refuses manifests whose name, path, or extension ID does not match DSH.
  - Never enables the extension and never changes browser settings or defaults.
`

function usageError(message) {
  throw new InstallerError('USAGE_ERROR', message)
}

function selectedBrowsers(browser, { defaultAll = false } = {}) {
  if (browser === undefined) {
    if (defaultAll) return [...BROWSER_NAMES]
    usageError('--browser is required')
  }
  if (browser === 'all') return [...BROWSER_NAMES]
  validateBrowser(browser)
  return [browser]
}

async function resolveExtensionIds(browsers, values, env) {
  const explicitId = values['extension-id'] ?? env.DSH_EXTENSION_ID
  const idsFile = values['extension-ids-file'] ?? env.DSH_EXTENSION_IDS_FILE
  if (idsFile) {
    const parsed = parseExtensionIdsFile(await fs.readFile(path.resolve(idsFile), 'utf8'))
    const resolved = {}
    for (const browser of browsers) {
      if (!parsed[browser]) {
        throw new InstallerError('MISSING_EXTENSION_ID', `Extension IDs file has no ID for ${browser}`)
      }
      resolved[browser] = parsed[browser]
    }
    if (explicitId && browsers.length === 1 && resolved[browsers[0]] !== explicitId) {
      usageError('--extension-id conflicts with --extension-ids-file')
    }
    if (explicitId && browsers.length > 1) {
      usageError('--extension-id cannot be combined with --browser all; use --extension-ids-file')
    }
    return resolved
  }
  if (explicitId) {
    validateExtensionId(explicitId)
    if (browsers.length !== 1) {
      usageError('--extension-id supports one browser only; use --extension-ids-file with --browser all')
    }
    return { [browsers[0]]: explicitId }
  }
  return {}
}

function publicResult(result) {
  if (!result || typeof result !== 'object') return result
  const { text: _text, ...rest } = result
  return rest
}

function publicError(error) {
  return {
    code: error?.code ?? 'UNKNOWN_ERROR',
    message: error?.message ?? String(error),
    ...(error?.details ? { details: error.details } : {}),
  }
}

function printHuman(command, report) {
  for (const result of report.results) {
    if (result.status === 'error') {
      console.error(`${command} ${result.browser}: ERROR ${result.error.code}: ${result.error.message}`)
      continue
    }
    if (command === 'status') {
      const health = result.healthy ? 'healthy' : result.exists ? 'unhealthy' : 'not installed'
      console.log(`status ${result.browser}: ${health}`)
      console.log(`  manifest: ${result.manifestPath}`)
      if (result.exists) {
        console.log(`  valid: ${result.valid}; mode: ${result.mode}; backups: ${result.backupCount}`)
        if (result.host) console.log(`  host: ${result.host.path} (executable: ${result.host.executable})`)
        if (result.admission) console.log(`  admission: ${result.admission.method} (accepted: ${result.admission.admitted})`)
      }
      for (const warning of result.warnings ?? []) console.log(`  warning: ${warning}`)
      for (const error of result.errors ?? []) console.log(`  error: ${error}`)
      continue
    }
    console.log(`${command} ${result.browser}: ${result.status}`)
    console.log(`  manifest: ${result.manifestPath}`)
    if (result.backupPath) console.log(`  backup: ${result.backupPath}`)
    if (result.host) console.log(`  host: ${result.host.path} (executable: ${result.host.executable})`)
    if (result.admission) console.log(`  admission: ${result.admission.method} (accepted: ${result.admission.admitted})`)
    for (const warning of result.warnings ?? []) console.log(`  warning: ${warning}`)
    if (result.inspected) {
      console.log(`  check: ${result.inspected.healthy ? 'healthy' : 'not healthy'}`)
      for (const error of result.inspected.errors ?? []) console.log(`  check error: ${error}`)
      for (const warning of result.inspected.warnings ?? []) console.log(`  check warning: ${warning}`)
    }
  }
}

function commandSucceeded(command, report) {
  if (command === 'status') return !report.check || report.results.every(result => result.healthy)
  if (command === 'install') {
    return report.results.every(result => report.check
      ? result.status === 'ok'
      : report.dryRun
        ? result.status === 'would-install'
        : result.status === 'installed' || result.status === 'unchanged')
  }
  if (command === 'uninstall') {
    return report.results.every(result => report.check
      ? result.status === 'ok'
      : report.dryRun
        ? result.status === 'would-uninstall' || result.status === 'absent'
        : result.status === 'uninstalled' || result.status === 'absent')
  }
  return true
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      browser: { type: 'string', short: 'b' },
      'extension-id': { type: 'string' },
      'extension-ids-file': { type: 'string' },
      'release-manifest': { type: 'string' },
      'host-path': { type: 'string' },
      'allow-unsigned-test-host': { type: 'boolean', default: false },
      'local-only-trust': { type: 'boolean', default: false },
      'ad-hoc': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })

  if (values.help) {
    console.log(HELP)
    return 0
  }
  if (positionals.length !== 1) usageError('Expected exactly one command: render, install, uninstall, or status')
  const command = positionals[0]
  if (!['render', 'install', 'uninstall', 'status'].includes(command)) {
    usageError(`Unknown command: ${command}`)
  }
  if (values['dry-run'] && values.check) usageError('--dry-run and --check are mutually exclusive')
  if (command === 'render' && (values['dry-run'] || values.check)) {
    usageError('render is already read-only; --dry-run and --check are not used')
  }
  if (command === 'status' && values['dry-run']) usageError('status is already read-only; --dry-run is not used')

  const browsers = selectedBrowsers(values.browser, { defaultAll: command === 'status' })
  if (command === 'render' && browsers.length !== 1) usageError('render supports one browser only')
  const extensionIds = await resolveExtensionIds(browsers, values, env)
  if (command === 'install' && Object.keys(extensionIds).length !== browsers.length) {
    usageError('install requires --extension-id or --extension-ids-file')
  }
  if (command === 'uninstall' && Object.keys(extensionIds).length !== browsers.length) {
    usageError('uninstall requires --extension-id or --extension-ids-file to prove manifest ownership')
  }
  const allowUnsignedTestHost = values['allow-unsigned-test-host']
  const localOnlyTrust = values['local-only-trust'] || values['ad-hoc']
  if (allowUnsignedTestHost && !['install', 'status'].includes(command)) {
    usageError('--allow-unsigned-test-host is only valid for install or status')
  }
  if (localOnlyTrust && !['install', 'status'].includes(command)) {
    usageError('--local-only-trust/--ad-hoc is only valid for install or status')
  }
  const releaseManifestPath = values['release-manifest'] ?? env.DSH_RELEASE_MANIFEST
  if (allowUnsignedTestHost && releaseManifestPath) {
    usageError('--allow-unsigned-test-host cannot be combined with --release-manifest')
  }
  if (localOnlyTrust && (releaseManifestPath || allowUnsignedTestHost)) {
    usageError('--local-only-trust/--ad-hoc cannot be combined with --release-manifest or --allow-unsigned-test-host')
  }
  if (command === 'install' && !releaseManifestPath && !allowUnsignedTestHost && !localOnlyTrust) {
    usageError('production install requires --release-manifest (or an explicit local test trust mode)')
  }
  const releaseManifest = releaseManifestPath
    ? parseReleaseManifest(await fs.readFile(path.resolve(releaseManifestPath), 'utf8'))
    : undefined
  const configuredHostPath = values['host-path'] ?? env.DSH_BROWSER_HOST_PATH
  const validatedConfiguredHostPath = configuredHostPath ? validateHostPath(configuredHostPath) : undefined
  const hostPathForBrowser = browser => {
    if (releaseManifest) {
      const releaseHost = releaseHostFor(releaseManifest, browser)
      if (validatedConfiguredHostPath && validatedConfiguredHostPath !== releaseHost.path) {
        throw new InstallerError('HOST_PATH_NOT_ALLOWED', `--host-path does not match the release manifest for ${browser}`, {
          expected: releaseHost.path,
          actual: validatedConfiguredHostPath,
        })
      }
      return releaseHost.path
    }
    return validatedConfiguredHostPath ?? DEFAULT_HOST_PATH
  }
  const template = await fs.readFile(TEMPLATE_URL, 'utf8')
  const results = []

  if (command === 'render') {
    const rendered = planInstall({
      browser: browsers[0],
      extensionId: extensionIds[browsers[0]],
      hostPath: hostPathForBrowser(browsers[0]),
      template,
    })
    console.log(JSON.stringify(rendered.manifest, null, 2))
    return 0
  }

  for (const browser of browsers) {
    try {
      const hostPath = hostPathForBrowser(browser)
      if (command === 'install') {
        results.push(await installManifest({
          browser,
          extensionId: extensionIds[browser],
          hostPath,
          template,
          releaseManifest,
          allowUnsignedTestHost,
          localOnlyTrust,
          dryRun: values['dry-run'],
          check: values.check,
        }))
      } else if (command === 'uninstall') {
        results.push(await uninstallManifest({
          browser,
          extensionId: extensionIds[browser],
          hostPath,
          dryRun: values['dry-run'],
          check: values.check,
        }))
      } else {
        results.push(await inspectManifest({
          browser,
          expectedExtensionId: extensionIds[browser],
          expectedHostPath: extensionIds[browser] ? hostPath : undefined,
          admission: releaseManifest || allowUnsignedTestHost || localOnlyTrust
            ? { releaseManifest, allowUnsignedTestHost, localOnlyTrust }
            : undefined,
        }))
      }
    } catch (error) {
      results.push({ browser, status: 'error', error: publicError(error) })
    }
  }

  const report = {
    command,
    dryRun: Boolean(values['dry-run']),
    check: Boolean(values.check),
    results: results.map(publicResult),
  }
  if (values.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    printHuman(command, report)
  }
  return commandSucceeded(command, report) ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(code => {
    process.exitCode = code
  }).catch(error => {
    console.error(`error: ${error.message}`)
    process.exitCode = error?.code === 'USAGE_ERROR' ? 2 : 1
  })
}
