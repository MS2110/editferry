// Supabase functions implementing the task-title contract share these argument names.
function scopeArgs({ actor, workspace, task }) {
  return { p_actor: actor, p_workspace: workspace, p_task: task }
}

async function rpc(client, name, args) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    return await client.rpc(name, args).abortSignal(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

export function createTaskRpcOperations({
  access: accessRpc = 'editferry_task_access',
  rename: renameRpc = 'editferry_rename_task',
} = {}) {
  async function access(client, scope) {
    const { data, error, status } = await rpc(client, accessRpc, scopeArgs(scope))
    if (error) {
      if (status === 403) return false
      throw new Error('Cannot verify task access.')
    }
    if (typeof data !== 'boolean') throw new Error('Unrecognized task access response.')
    return data
  }
  return {
    access,
    async rename(client, scope, operation, { base, title }) {
      const { data, error, status } = await rpc(client, renameRpc, {
        ...scopeArgs(scope),
        p_operation: operation,
        p_base: base,
        p_title: title,
      })
      if (!error) return data
      // A refused write alone cannot tell us whether this user may still read the title.
      if (status === 403) return { status: (await access(client, scope)) ? 'rejected' : 'denied' }
      throw new Error('Cannot deliver the task edit.')
    },
  }
}
