import base64 from 'base64-js'

export const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i

// Use the login ID only to distinguish local sessions. The server verifies credentials.
export function sessionId(session) {
  try {
    const payload = session.access_token.split('.')[1]
    const bytes = base64.toByteArray(payload.padEnd(Math.ceil(payload.length / 4) * 4, '='))
    const { session_id } = JSON.parse(new TextDecoder().decode(bytes))
    return uuid.test(session_id) ? session_id : null
  } catch {
    return null
  }
}
