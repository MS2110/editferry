export const pilot = {
  windowMs: 15 * 60 * 1000,
  workspace: '10000000-0000-4000-8000-000000000001',
  task: '20000000-0000-4000-8000-000000000001',
}

async function call(client, name, args, denied = { status: 'denied' }) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8000)
  try {
    const { data, error, status } = await client.rpc(name, args).abortSignal(controller.signal)
    if (!error) return data
    if (status === 403) return denied
    throw new Error('Cannot verify task access.')
  } finally {
    clearTimeout(timeout)
  }
}

function params({ actor, workspace, task }) {
  return { p_actor: actor, p_workspace: workspace, p_task: task }
}

export const operations = {
  async access(client, scope) {
    const allowed = await call(client, 'editferry_task_access', params(scope), false)
    if (typeof allowed !== 'boolean') throw new Error('Unrecognized task access response.')
    return allowed
  },
  rename(client, scope, operation, { base, title }) {
    return call(client, 'editferry_rename_task', {
      ...params(scope),
      p_operation: operation,
      p_base: base,
      p_title: title,
    })
  },
}

export const edgeOperations = {
  access: operations.access,
  async rename(client, scope, operation, { base, title }) {
    const { data, error } = await client.functions.invoke('editferry-rename-task', {
      body: { version: 1, ...params(scope), p_operation: operation, p_base: base, p_title: title },
      timeout: 8000,
    })
    if (error) throw new Error('Cannot deliver the task edit.')
    return data
  },
}
