import { setTimeout as delay } from 'node:timers/promises'

// The response body and request headers can contain fixture secrets. Report only status and process diagnostics.
export async function ready(name, url, proc, init, timeoutMs = 30_000) {
  const deadline = performance.now() + timeoutMs
  let lastProbe = 'no response'
  while (true) {
    const diagnostic = proc.diagnostic ? ' ' + proc.diagnostic : ''
    if (proc.signalCode || proc.exitCode !== null || !proc.pid) {
      const reason = proc.signalCode || (proc.exitCode !== null ? 'exit ' + proc.exitCode : 'could not spawn')
      throw new Error(name + ' stopped during startup (' + reason + ').' + diagnostic)
    }
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0) {
      throw new Error(name + ' did not become ready in ' + timeoutMs + ' ms. Last probe: ' + lastProbe + '.' + diagnostic)
    }
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(remaining, 3000)) })
      await response.body?.cancel()
      if (response.ok) return
      lastProbe = 'HTTP ' + response.status
    } catch (error) {
      lastProbe = error.name === 'TimeoutError' ? 'request timed out' : (error.cause?.code || 'connection failed')
    }
    await delay(Math.min(250, Math.max(0, deadline - performance.now())))
  }
}
