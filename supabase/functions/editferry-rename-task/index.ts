const url = Deno.env.get('SUPABASE_URL')?.replace(/\/$/, '')
const publishableKeys = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') ?? '{}')
const publicKey = publishableKeys.default ?? Deno.env.get('SUPABASE_ANON_KEY')
const uuid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i
const headers = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info',
  'access-control-allow-methods': 'POST, OPTIONS',
  'cache-control': 'no-store',
}

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers })
}

function unavailable() {
  return reply({ error: 'Rename service unavailable.' }, 503)
}

export default {
  async fetch(request: Request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
    if (request.method !== 'POST') return reply({ error: 'Use POST.' }, 405)
    if (!url || !publicKey) return unavailable()

    const authorization = request.headers.get('authorization')
    if (!authorization || !/^Bearer \S+$/i.test(authorization)) {
      return reply({ error: 'Sign in to replay this edit.' }, 401)
    }

    try {
      const credentials = { apikey: publicKey, authorization }
      const signal = AbortSignal.timeout(7000)
      const verified = await fetch(url + '/auth/v1/user', {
        headers: credentials,
        signal,
        redirect: 'error',
      })
      if (verified.status === 401 || verified.status === 403) {
        return reply({ error: 'Sign in to replay this edit.' }, 401)
      }
      if (!verified.ok) return unavailable()
      const { id: actor } = await verified.json()
      if (typeof actor !== 'string' || !uuid.test(actor)) return unavailable()

      const edit = await request.json().catch(() => null)
      if (!edit || typeof edit.p_actor !== 'string' || !uuid.test(edit.p_actor)) {
        return reply({ status: 'rejected' })
      }
      if (edit.p_actor.toLowerCase() !== actor) return reply({ status: 'denied' })
      if (
        edit.version !== 1 ||
        ![edit.p_workspace, edit.p_task, edit.p_operation].every(
          (id) => typeof id === 'string' && uuid.test(id),
        ) ||
        !Number.isInteger(edit.p_base) || edit.p_base < 1 || edit.p_base > 2147483647 ||
        typeof edit.p_title !== 'string' || !edit.p_title.isWellFormed() ||
        edit.p_title.includes('\u0000')
      ) return reply({ status: 'rejected' })

      // The transaction checks auth.uid() against the verified actor and locks the live grant.
      // The caller's token scopes both requests. Only the RPC owns the receipt and title update.
      const result = await fetch(url + '/rest/v1/rpc/editferry_rename_task', {
        method: 'POST',
        headers: { ...credentials, 'content-type': 'application/json' },
        signal,
        redirect: 'error',
        body: JSON.stringify({
          p_actor: actor,
          p_workspace: edit.p_workspace,
          p_task: edit.p_task,
          p_operation: edit.p_operation,
          p_base: edit.p_base,
          p_title: edit.p_title,
        }),
      })
      if (!result.ok) return unavailable()
      const { status, version } = await result.json()
      if (status === 'denied' || (status === 'rejected' && version === undefined)) {
        return reply({ status })
      }
      if (
        ['synced', 'conflict', 'rejected'].includes(status) &&
        Number.isSafeInteger(version) && version > 0
      ) {
        return reply({ status, version })
      }
      return unavailable()
    } catch {
      return unavailable()
    }
  },
}
