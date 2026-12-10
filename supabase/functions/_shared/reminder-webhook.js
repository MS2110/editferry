import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const maxBodyBytes = 16 * 1024

export function validEvent(event) {
  return event && typeof event.id === 'string' && event.id.length > 0 && event.id.length <= 200 &&
    typeof event.account === 'string' && event.account.length > 0 && event.account.length <= 200 &&
    typeof event.key === 'string' && uuid.test(event.key) &&
    Number.isInteger(event.sequence) && event.sequence > 0 && event.sequence <= 2147483647 &&
    (event.status === 'delivered' || event.status === 'failed')
}

// The prototype provider signs the exact request bytes with HMAC-SHA256.
export function verifyReminderWebhook({ record, webhookSecret }) {
  if (!webhookSecret?.length) throw new Error('A webhook signing secret is required.')
  return async (request) => {
    if (request.method !== 'POST') return new Response(null, { status: 405 })
    const signature = request.headers.get('x-editferry-signature')
    if (!/^[\da-f]{64}$/i.test(signature ?? '')) return new Response(null, { status: 401 })

    const chunks = []
    let size = 0
    for await (const chunk of request.body ?? []) {
      size += chunk.length
      if (size > maxBodyBytes) return new Response(null, { status: 413 })
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks, size)
    const expected = createHmac('sha256', webhookSecret).update(body).digest()
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex')))
      return new Response(null, { status: 401 })

    let event
    try {
      event = JSON.parse(body.toString('utf8'))
    } catch {
      return new Response(null, { status: 400 })
    }
    if (!validEvent(event)) return new Response(null, { status: 400 })
    await record(event)
    // The same reply covers a duplicate, a delayed event and unknown account/job.
    return new Response(null, { status: 204 })
  }
}
