import { createTaskRpcOperations } from 'editferry'

export const pilot = {
  windowMs: 15 * 60 * 1000,
  workspace: '10000000-0000-4000-8000-000000000001',
  task: '20000000-0000-4000-8000-000000000001',
}

export const operations = createTaskRpcOperations()

export const edgeOperations = {
  access: operations.access,
  async rename(client, { actor, workspace, task }, operation, { base, title }) {
    const { data, error } = await client.functions.invoke('editferry-rename-task', {
      body: {
        version: 1,
        p_actor: actor,
        p_workspace: workspace,
        p_task: task,
        p_operation: operation,
        p_base: base,
        p_title: title,
      },
      timeout: 8000,
    })
    if (error) throw new Error('Cannot deliver the task edit.')
    return data
  },
}
