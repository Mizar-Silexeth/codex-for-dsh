export function shouldDisposeAgentSession(agents, agent) {
  if (!agent || typeof agent.id !== 'string') return false
  if (!agents || typeof agents.get !== 'function') return false
  return agents.get(agent.id) === agent || agents.get(agent.id) === undefined
}

export function bindHostEvents(ctx, host) {
  const onControl = (sessionId, control, reason) => {
    ctx.emit('agent-browser/control', { sessionId, control, reason })
  }
  const onNavigation = (sessionId, source, url, origin) => {
    ctx.emit('agent-browser/navigation', { sessionId, source, url, origin })
  }
  const onCrash = (error, sessionId) => {
    ctx.emit('agent-browser/crash', { ...(sessionId ? { sessionId } : {}), error })
  }
  host.on('control', onControl)
  host.on('navigation', onNavigation)
  host.on('crash', onCrash)
  return () => {
    host.off('control', onControl)
    host.off('navigation', onNavigation)
    host.off('crash', onCrash)
  }
}
