export function createHostContract(host) {
  return {
    status(agent, signal, options) {
      return options === undefined ? host.status(agent, signal) : host.status(agent, signal, options)
    },
    open(agent, options, signal) {
      return host.open(agent, options, signal)
    },
    navigateUser(agent, url, signal) {
      return host.navigateUser(agent, url, signal)
    },
    reveal(agent, signal) {
      return host.reveal(agent, signal)
    },
    navigate(agent, options, signal) {
      return host.navigate(agent, options, signal)
    },
    snapshot(agent, signal, options) {
      return options === undefined ? host.snapshot(agent, signal) : host.snapshot(agent, signal, options)
    },
    click(agent, args, signal) {
      return host.click(agent, args, signal)
    },
    type(agent, args, signal) {
      return host.type(agent, args, signal)
    },
    scroll(agent, args, signal) {
      return host.scroll(agent, args, signal)
    },
    press(agent, args, signal) {
      return host.press(agent, args, signal)
    },
    screenshot(agent, args, signal) {
      return host.screenshot(agent, args, signal)
    },
    readAsset(asset, signal) {
      return host.readAsset(asset, signal)
    },
    requestUserTakeover(agent, options, signal) {
      return host.requestUserTakeover(agent, options, signal)
    },
    resumeAgent(agent, signal) {
      return host.resumeAgent(agent, signal)
    },
    disposeSession(sessionId, signal) {
      return host.disposeSession(sessionId, signal)
    },
  }
}
