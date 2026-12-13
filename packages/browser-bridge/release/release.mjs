#!/usr/bin/env node
import path from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import {
  APP_BUNDLE_NAME,
  DIST_DIR,
  IDENTITY_FILE,
  PRODUCTION_APP_PATH,
  RELEASE_DIR,
  ReleaseError,
  generateExtensionIdentity,
  loadIdentityConfig,
  mergeReleaseOptions,
  preflight,
  readReleaseConfig,
  verifyIdentityPrivateKey,
} from './lib.mjs'
import { executeRelease, installRelease, verifyReleaseDir } from './pipeline.mjs'

const HELP = `DSH Browser Bridge release tooling (macOS)

Usage:
  node release/release.mjs identity init [--keychain <path>] [--json]
  node release/release.mjs identity check [--keychain <path>] [--json]
  node release/release.mjs --check [--json]
  node release/release.mjs --dry-run [--json]
  node release/release.mjs --execute --confirm-release [options] [--json]
  node release/release.mjs verify [--release-dir <dir>] [--json]
  node release/release.mjs install [options] [--dry-run|--check] [--json]

Release options:
  --team-id <id>                 Apple Developer Team ID (10 uppercase letters/digits).
  --signing-identity <name>      Exact Developer ID Application identity name.
  --keychain-profile <name>      notarytool Keychain profile created with store-credentials.
  --api-key-file <path>          App Store Connect API private key (.p8).
  --api-key-id <id>              App Store Connect API key ID.
  --issuer <id>                  App Store Connect API issuer ID (team keys).
  --keychain <path>              Keychain used for the extension identity private key.
  --confirm-release              Required confirmation for signing/notarization/upload.
  --json                         Machine-readable output.

Install options:
  --release-dir <dir>            Verified release directory (default: release/dist).
  --browser <name|all>           Browser target (default: all).
  --extension-ids-file <path>    Optional browser-to-extension-ID JSON map.
  --confirm-install              Required confirmation for /Applications and manifest writes.
  --dry-run                      Read-only install plan.
  --check                       Read-only installed-state verification.

Environment fallbacks:
  DSH_APPLE_TEAM_ID / APPLE_TEAM_ID
  DSH_SIGNING_IDENTITY
  DSH_NOTARY_KEYCHAIN_PROFILE / NOTARYTOOL_KEYCHAIN_PROFILE
  DSH_APPLE_API_KEY_FILE / APPLE_API_KEY_FILE / APPLE_API_KEY
  DSH_APPLE_API_KEY_ID / APPLE_API_KEY_ID
  DSH_APPLE_API_ISSUER / APPLE_API_ISSUER

Exit codes:
  0  PASS
  1  FAIL
  2  usage error
  3  BLOCKED (missing credentials/identity/tools; remediation is printed)

Safety:
  - --check and --dry-run never write release artifacts.
  - Real release requires --confirm-release and fails closed without Developer ID + notarization credentials.
  - Install requires --confirm-install, verifies the release first, backs up an existing app, and never edits a DSH profile.
  - No credential values are printed.
`

function usageError(message) {
  throw new ReleaseError('USAGE_ERROR', message)
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2))
}

function printHumanReport(report) {
  console.log(`status: ${report.status}`)
  for (const blocker of report.blockers ?? []) {
    console.log(`blocker: ${blocker.code}: ${blocker.message}`)
  }
  for (const check of report.checks ?? []) {
    console.log(`check: ${check.name}: ${check.status}${check.detail ? ` — ${check.detail}` : ''}`)
  }
  if (report.plan) {
    console.log('plan:')
    for (const step of report.plan) console.log(`  ${step.step}. ${step.name}${step.detail ? ` — ${step.detail}` : ''}`)
  }
  if (report.extensionIdentity) console.log(`extension: ${report.extensionIdentity.extensionId}`)
  if (report.developerIdIdentity) console.log(`identity: ${report.developerIdIdentity.name}`)
  if (report.notaryCredentials) console.log(`notary: ${report.notaryCredentials.method ?? report.notaryCredentials.code ?? 'missing'}`)
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      check: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      execute: { type: 'boolean', default: false },
      'confirm-release': { type: 'boolean', default: false },
      'confirm-install': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      'team-id': { type: 'string' },
      'signing-identity': { type: 'string' },
      'keychain-profile': { type: 'string' },
      'api-key-file': { type: 'string' },
      'api-key-id': { type: 'string' },
      issuer: { type: 'string' },
      keychain: { type: 'string' },
      'release-dir': { type: 'string' },
      browser: { type: 'string', default: 'all' },
      'extension-ids-file': { type: 'string' },
    },
  })
  if (values.help) {
    console.log(HELP)
    return 0
  }
  const command = positionals[0]
  if (command && !['identity', 'verify', 'install'].includes(command)) usageError(`Unknown subcommand: ${command}`)
  if (command === 'identity' && !['init', 'check'].includes(positionals[1])) usageError('identity requires init or check')
  if (command === 'identity' && positionals.length !== 2) usageError('identity requires exactly one action: init or check')
  if (command !== 'identity' && positionals.length > 1) usageError('Only one subcommand may be supplied')
  if (values.check && values['dry-run']) usageError('--check and --dry-run are mutually exclusive')
  if (values.execute && (values.check || values['dry-run'])) usageError('--execute cannot be combined with --check or --dry-run')
  if (values.execute && !values['confirm-release']) usageError('--execute requires --confirm-release')
  if (!command && !values.check && !values['dry-run'] && !values.execute) usageError('Choose --check, --dry-run, --execute, identity, verify, or install')

  const config = await readReleaseConfig()
  const options = mergeReleaseOptions(config, {
    teamId: values['team-id'],
    signingIdentity: values['signing-identity'],
    keychainProfile: values['keychain-profile'],
    apiKeyFile: values['api-key-file'],
    apiKeyId: values['api-key-id'],
    issuer: values.issuer,
    keychain: values.keychain,
  }, env)

  if (command === 'identity' && positionals[1] === 'init') {
    const identity = await generateExtensionIdentity({ keychainPath: options.keychainPath })
    const report = {
      status: 'PASS',
      identityFile: IDENTITY_FILE,
      extensionId: identity.extensionId,
      publicKeySha256: identity.publicKeySha256,
      keychain: identity.keychain,
    }
    if (values.json) printJson(report)
    else {
      console.log(`status: ${report.status}`)
      console.log(`identity file: ${report.identityFile}`)
      console.log(`extension ID: ${report.extensionId}`)
      console.log(`public key SHA-256: ${report.publicKeySha256}`)
      console.log(`private key: Keychain ${identity.keychain.service}/${identity.keychain.account}`)
    }
    return 0
  }

  if (command === 'identity' && positionals[1] === 'check') {
    const identity = await loadIdentityConfig()
    if (!identity) {
      const report = { status: 'BLOCKED', blockers: [{ code: 'EXTENSION_IDENTITY_MISSING', message: `Missing ${IDENTITY_FILE}; run identity init` }] }
      if (values.json) printJson(report)
      else printHumanReport(report)
      return 3
    }
    const verified = await verifyIdentityPrivateKey(identity, { keychainPath: options.keychainPath })
    const report = {
      status: verified.ok ? 'PASS' : 'BLOCKED',
      extensionId: identity.extensionId,
      publicKeySha256: identity.publicKeySha256,
      privateKey: verified.ok ? { matches: true } : { matches: false, code: verified.code },
      ...(verified.ok ? {} : { blockers: [{ code: verified.code, message: verified.detail ?? 'Keychain private key does not match' }] }),
    }
    if (values.json) printJson(report)
    else {
      console.log(`status: ${report.status}`)
      console.log(`extension ID: ${report.extensionId}`)
      console.log(`private key matches: ${report.privateKey.matches}`)
      for (const blocker of report.blockers ?? []) console.log(`blocker: ${blocker.code}: ${blocker.message}`)
    }
    return verified.ok ? 0 : 3
  }

  if (command === 'verify') {
    const report = await verifyReleaseDir(values['release-dir'] ?? DIST_DIR, { teamId: options.teamId, keychainPath: options.keychainPath })
    if (values.json) printJson(report)
    else {
      console.log(`status: ${report.status}`)
      console.log(`release: ${report.releaseVersion}`)
      console.log(`extension ID: ${report.extensionId}`)
      console.log(`Team ID: ${report.teamId}`)
      console.log(`notarization: ${report.notarization.status} (${report.notarization.id})`)
      console.log(`client SHA-256: ${report.artifacts.clientSha256}`)
      console.log(`extension ZIP SHA-256: ${report.artifacts.extensionZipSha256}`)
    }
    return 0
  }

  if (command === 'install') {
    const report = await installRelease({
      releaseDir: values['release-dir'] ?? DIST_DIR,
      browser: values.browser,
      dryRun: values['dry-run'],
      check: values.check,
      confirmInstall: values['confirm-install'],
      extensionIdsFile: values['extension-ids-file'],
      teamId: options.teamId,
      keychainPath: options.keychainPath,
    })
    if (values.json) printJson(report)
    else {
      console.log(`status: ${report.status}`)
      console.log(`release: ${report.verification.releaseVersion}`)
      console.log(`app: ${report.appPath ?? PRODUCTION_APP_PATH}`)
      if (report.backupPath) console.log(`backup: ${report.backupPath}`)
      if (report.installer) console.log(`installer exit: ${report.installer.exitCode}`)
    }
    return report.status === 'PASS' ? 0 : 3
  }

  const mode = values.execute ? 'execute' : values['dry-run'] ? 'dry-run' : 'check'
  const report = await preflight({ mode, options, env })
  if (values.json) printJson(report)
  else printHumanReport(report)
  if (mode === 'execute') {
    if (!report.ready) return 3
    const result = await executeRelease({
      ...options,
      version: report.versions.root,
      toolchain: report.toolchain,
      teamId: options.teamId ?? report.developerIdIdentity?.teamId,
      signingIdentity: options.signingIdentity ?? report.developerIdIdentity?.name,
    })
    if (values.json) printJson(result)
    else {
      console.log(`status: ${result.status}`)
      console.log(`release directory: ${result.releaseDir}`)
      console.log(`work directory: ${result.workDir}`)
      console.log(`verification: ${result.verification.status}`)
    }
    return 0
  }
  return report.ready ? 0 : 3
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(code => {
    process.exitCode = code
  }).catch(error => {
    const report = {
      status: error?.code === 'USAGE_ERROR' ? 'INVALID' : 'FAIL',
      code: error?.code ?? 'UNKNOWN_ERROR',
      message: error?.message ?? String(error),
      ...(error?.details ? { details: error.details } : {}),
    }
    console.error(JSON.stringify(report, null, 2))
    process.exitCode = error?.code === 'USAGE_ERROR' ? 2 : 1
  })
}
