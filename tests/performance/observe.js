// Runs before app code. Sample matching DOM states at rendering opportunities in both arms.
export function observe({ session, firstTitle }) {
  if (location.protocol !== 'http:' && location.origin !== 'editferry://app') return
  if (session) localStorage.setItem('sb-127-auth-token', JSON.stringify(session))
  const timings = (window.timings = { frames: [], firstTitle })
  let previous
  document.addEventListener(
    'click',
    (event) => {
      const button = event.target.closest('button,[role="button"]')?.textContent
      if (button === 'Open task') timings.open = event.timeStamp
      if (button === 'Save title') {
        timings.save = event.timeStamp
        delete timings.pending
        delete timings.synced
        delete timings.detailsClick
        delete timings.detailsRendered
      }
      if (button === 'Show sync details' || button === 'Hide sync details') {
        timings.detailsClick = event.timeStamp
        timings.nextButton = button === 'Show sync details' ? 'Hide sync details' : 'Show sync details'
      }
    },
    true,
  )
  function sample() {
    const now = performance.now()
    const content = document.getElementById('root')?.textContent || ''
    const input = document.querySelector('input[aria-label="Task title"]')
    const editable = input && !input.disabled && !input.readOnly
    if (!timings.shell && content.includes('My tasks')) timings.shell = now
    if (!timings.read && editable && input.value === firstTitle) timings.read = now
    if (timings.open && !timings.reopened && editable && input.value === firstTitle) timings.reopened = now
    if (timings.save && timings.expected && content.includes(timings.expected)) {
      if (!timings.pending && content.includes('Saved on this device')) timings.pending = now
      if (!timings.synced && content.includes('Synced') && editable && input.value === timings.expected)
        timings.synced = now
    }
    if (timings.detailsClick && !timings.detailsRendered && content.includes(timings.nextButton))
      timings.detailsRendered = now
    if (previous != null) timings.frames.push([previous, now])
    previous = now
    requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
}

// Browser clock throughout, including the first normal snapshot that sees the downloaded revision.
export function uploadStages() {
  const { save, committed, uploadStart, completed, projected, synced } = window.timings
  if (uploadStart < save || completed < uploadStart) throw Error('Missing current upload timings')
  const entries = performance.getEntriesByType('resource').filter((e) => e.startTime >= uploadStart)
  function rpc(name) {
    const matches = entries.filter((e) => e.name.endsWith('/rest/v1/rpc/' + name))
    if (matches.length !== 1) throw Error('Expected one ' + name + ' request for this upload')
    return matches[0]
  }
  const access = rpc('editferry_task_access')
  const rename = rpc('editferry_rename_task')
  return {
    commit: committed - save,
    queue: uploadStart - committed,
    prepareAccess: access.startTime - uploadStart,
    access: access.responseEnd - access.startTime,
    reserve: rename.startTime - access.responseEnd,
    write: rename.responseEnd - rename.startTime,
    acknowledge: completed - rename.responseEnd,
    projection: projected - completed,
    render: synced - projected,
  }
}
