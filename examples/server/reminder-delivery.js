import { createHmac, timingSafeEqual } from 'node:crypto'

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const maxBodyBytes = 16 * 1024

function validEvent(event) {
  return event && typeof event.id === 'string' && event.id.length > 0 && event.id.length <= 200 &&
    typeof event.account === 'string' && event.account.length > 0 && event.account.length <= 200 &&
    typeof event.key === 'string' && uuid.test(event.key) &&
    Number.isInteger(event.sequence) && event.sequence > 0 && event.sequence <= 2147483647 &&
    (event.status === 'delivered' || event.status === 'failed')
}

async function applyEvent(db, event) {
  await db.query(
    `with job as (
       select id from editferry_reminders.deliveries
       where id = $1 and account_id = $2 and (status = 'ambiguous' or submitted_at is not null)
       for update
     ), recorded as (
       insert into editferry_reminders.events (account_id, event_id)
       select $2, $3 from job
       on conflict do nothing
       returning event_id
     )
     update editferry_reminders.deliveries
     set status = $4, provider_sequence = $5, claim = null,
       submitted_at = coalesce(submitted_at, clock_timestamp())
     where id in (select id from job) and exists (select 1 from recorded)
       and provider_sequence < $5`,
    [event.key, event.account, event.id, event.status, event.sequence],
  )
}

// The prototype provider signs the exact request bytes with HMAC-SHA256.
export function reminderWebhook({ db, webhookSecret }) {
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
    await applyEvent(db, event)
    // The same reply covers a duplicate, a delayed event and unknown account/job.
    return new Response(null, { status: 204 })
  }
}

// provider.lookup returns null only for a confirmed absence. An error is inconclusive.
// Both provider methods return { status: 'accepted' } or a terminal provider event.
export function reminderWorker({ db, provider, leaseMs = 30_000 }) {
  async function record(job, result) {
    if (result?.status === 'accepted') {
      await db.query(
        `update editferry_reminders.deliveries set status = 'server-accepted',
           claim = null, submitted_at = coalesce(submitted_at, clock_timestamp())
         where id = $1 and status = 'ambiguous' and ($2::uuid is null or claim = $2)`,
        [job.id, job.claim ?? null],
      )
      return
    }

    if (!validEvent(result) || result.key !== job.id || result.account !== job.account_id)
      throw new Error('Provider response does not match the delivery.')
    await applyEvent(db, result)
  }

  return {
    async deliverNext() {
      const { rows: [job] } = await db.query(
        `update editferry_reminders.deliveries
         set status = 'ambiguous', claim = gen_random_uuid(),
           retry_at = clock_timestamp() + $1::integer * interval '1 millisecond'
         where id = (
           select id from editferry_reminders.deliveries
           where status in ('server-accepted', 'ambiguous') and submitted_at is null
             and retry_at <= statement_timestamp()
           order by retry_at, accepted_at, id limit 1 for update skip locked
         )
         returning id, account_id, kind, claim`,
        [leaseMs],
      )
      if (!job) return false

      // Commit the claim before calling out. After a lost response, even a new worker looks up the
      // same provider key first. The provider also deduplicates concurrent submissions of the key.
      const current = await provider.lookup(job.account_id, job.id)
      await record(job, current ?? await provider.submit(job.account_id, job.id, job.kind))
      return true
    },

    async catchUp() {
      const { rows } = await db.query(
        `select id, account_id from editferry_reminders.deliveries
         where submitted_at is not null or status = 'ambiguous'`,
      )
      for (const job of rows) {
        const current = await provider.lookup(job.account_id, job.id)
        if (current !== null) await record(job, current)
      }
    },
  }
}

export async function startReminderWorker(options) {
  const worker = reminderWorker(options)
  await worker.catchUp()
  return worker
}
