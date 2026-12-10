import base64 from 'base64-js'

export const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i

// These claims can bind or shorten a local lease. The server verifies credentials.
export function sessionClaims(token) {
  try {
    const payload = token.split('.')[1]
    const bytes = base64.toByteArray(payload.padEnd(Math.ceil(payload.length / 4) * 4, '='))
    const { session_id, exp } = JSON.parse(new TextDecoder().decode(bytes))
    return typeof session_id === 'string' && uuid.test(session_id) ? { login: session_id, exp } : null
  } catch {
    return null
  }
}

export function sessionId(session) {
  return sessionClaims(session?.access_token)?.login ?? null
}
