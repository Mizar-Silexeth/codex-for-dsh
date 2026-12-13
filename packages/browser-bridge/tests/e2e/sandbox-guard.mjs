export function assertSandboxedCommandLine(args) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new TypeError('Chromium command line must be an array of strings')
  }
  const forbidden = args.filter(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox=') || arg === '--disable-setuid-sandbox')
  if (forbidden.length > 0) {
    throw new Error(`Chromium sandbox escape flags are forbidden: ${forbidden.join(', ')}`)
  }
  return { sandboxRequired: true, noSandbox: false }
}
