export const WEBRTC_GUARD_SCRIPT = String.raw`(() => {
  'use strict';
  const marker = '__dshAgentBrowserWebRtcBlocked';
  const root = globalThis;
  if (root[marker] === true) return;
  const block = name => {
    const blocked = function AgentBrowserBlockedWebRtcConstructor() {
      const message = name + ' is disabled by Agent Browser script policy';
      if (typeof DOMException === 'function') throw new DOMException(message, 'NotAllowedError');
      throw new Error(message);
    };
    Object.defineProperty(root, name, {
      value: blocked,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  };
  block('RTCPeerConnection');
  block('webkitRTCPeerConnection');
  block('WebTransport');
  Object.defineProperty(root, marker, {
    value: true,
    writable: false,
    configurable: false,
    enumerable: false,
  });
})();`

export async function installWebRtcGuardForPage(cdp, sessionId, signal) {
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: WEBRTC_GUARD_SCRIPT,
  }, sessionId, signal)
  return true
}

export async function installWebRtcGuardForWorker(cdp, sessionId, signal) {
  const result = await cdp.send('Runtime.evaluate', {
    expression: WEBRTC_GUARD_SCRIPT,
    returnByValue: true,
    awaitPromise: false,
    userGesture: false,
  }, sessionId, signal)
  if (result?.exceptionDetails || result?.result?.subtype === 'error') {
    throw new Error('WebRTC guard evaluation failed')
  }
  return true
}

export async function installWebRtcGuardForServiceWorker() {
  throw new Error('ServiceWorker guard cannot be installed before business code resumes')
}

export async function installWebRtcGuard(cdp, sessionId, targetType, signal) {
  if (targetType === 'page' || targetType === 'iframe') {
    return installWebRtcGuardForPage(cdp, sessionId, signal)
  }
  if (targetType === 'worker' || targetType === 'shared_worker') {
    return installWebRtcGuardForWorker(cdp, sessionId, signal)
  }
  if (targetType === 'service_worker') {
    return installWebRtcGuardForServiceWorker(cdp, sessionId, signal)
  }
  return false
}
