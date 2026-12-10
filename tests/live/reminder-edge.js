import { createHmac, randomBytes, randomUUID, sign } from 'node:crypto'
import path from 'node:path'

export async function startReminderEdge({ root, freePort, ready, child, origin, privateKey, kid }) {
  // The disposable gateway passes the fixture's short-lived server role through to PostgREST.
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const header = part({ alg: 'ES256', kid, typ: 'JWT' })
  const payload = part({ role: 'service_role', exp: Math.floor(Date.now() / 1000) + 600 })
  const signingInput = header + '.' + payload
  const signature = sign('sha256', Buffer.from(signingInput), { key: privateKey, dsaEncoding: 'ieee-p1363' })
  const serviceKey = signingInput + '.' + signature.toString('base64url')
  const secret = randomBytes(32).toString('hex')
  const upstream = new URL(origin)
  const port = await freePort()
  const listen = upstream.hostname + ':' + port
  const proc = child(process.env.EDITFERRY_DENO_BIN || 'deno', [
    'serve', '--host=' + upstream.hostname, '--port=' + port,
    '--allow-net=' + upstream.host + ',' + listen,
    '--allow-env=SUPABASE_URL,SUPABASE_SECRET_KEYS,SUPABASE_SERVICE_ROLE_KEY,EDITFERRY_REMINDER_SIGNING_SECRET',
    path.join(root, 'supabase/functions/editferry-reminder-webhook/index.ts'),
  ], {
    SUPABASE_URL: origin, SUPABASE_SECRET_KEYS: '{}', SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    EDITFERRY_REMINDER_SIGNING_SECRET: secret,
  })
  // A signed report for an unknown account tests the whole route and must return 204.
  const body = JSON.stringify({ account: 'unused', key: randomUUID(), id: randomUUID(), sequence: 1, status: 'delivered' })
  await ready('Reminder webhook', 'http://' + listen + '/editferry-reminder-webhook', proc, {
    method: 'POST', body,
    headers: { 'x-editferry-signature': createHmac('sha256', secret).update(body).digest('hex') },
  })
  return { port, secret }
}
