import assert from 'node:assert/strict'
import { pilot } from '../../../examples/shared/workflow.js'
import { installRelease } from './native.js'
import { mobileUI } from './ui.js'

const pending = 'Saved on this device'
const locked = 'Reconnect to verify this device before opening the task.'
const denied = 'Access removed. Local task data and any pending edit are discarded.'

export async function runMobileRestart(fixture) {
  const { account, seedTask, taskState, observer, login, see, setOffline, loseFirstReply, assertRetried } = fixture
  const owner = await account()
  const unassigned = await account()
  await seedTask(owner)
  const app = await installRelease(fixture)
  const failures = []
  let ui
  try {
    console.log('Release installed. Launching the app.')
    await app.launch()
    console.log('App launched. Connecting the UI test driver.')
    ui = await mobileUI({ ...fixture, appId: app.appId })
    console.log('UI driver connected. Opening the task on both devices.')
    const second = await observer()
    const signIn = async (who) => {
      await ui.fill('Email', who.email)
      await ui.fill('Password', who.pass)
      await ui.tap('Sign in')
    }
    const save = async (title) => {
      await ui.fill('Task title', title, true)
      await ui.tap('Save title')
      await ui.see(pending)
      await ui.see(title)
    }

    await Promise.all([signIn(owner), login(second.page, owner)])
    await Promise.all([ui.see('First title'), see(second.page, 'First title')])
    await Promise.all([ui.see('Synced'), see(second.page, 'Synced')])

    const title = 'Saved through mobile restart'
    setOffline(true)
    await save(title)
    await app.stop()
    await app.launch()
    await ui.see(title)
    await ui.see(pending)
    await ui.see('Working from this device. Reconnecting…')
    assert.deepEqual(await taskState(), { title: 'First title', title_version: 1, receipts: 0 })
    console.log(`PASS installed ${fixture.platform} release restarted offline with a pending edit`)

    loseFirstReply()
    setOffline(false)
    await ui.see('Synced', 60000)
    await ui.see(title)
    await see(second.page, title)
    assertRetried()
    const synced = { title, title_version: 2, receipts: 1 }
    assert.deepEqual(await taskState(), synced)
    console.log('PASS dropped reply, successful retry, one receipt and second-client delivery')

    setOffline(true)
    const privateTitle = 'Pending for the original account'
    await save(privateTitle)
    console.log('Waiting offline for the 15-minute device access window to expire.')
    await ui.see(locked, pilot.windowMs + 30000, 2000)
    await ui.absent(privateTitle)
    await app.stop()
    await app.launch()
    await ui.see(locked)
    await ui.absent(privateTitle)
    assert.deepEqual(await taskState(), synced)
    console.log('PASS expired access hides the queued title across an offline restart')

    await ui.tap('Sign out')
    await ui.see('Sign in')
    setOffline(false)
    await signIn(unassigned)
    await ui.see(denied)
    await ui.absent(privateTitle)
    await ui.absent(title)
    assert.deepEqual(await taskState(), synced)

    await ui.tap('Sign out')
    await signIn(owner)
    await ui.see(privateTitle, 60000)
    await ui.see('Synced', 60000)
    await see(second.page, privateTitle)
    assert.deepEqual(await taskState(), { title: privateTitle, title_version: 3, receipts: 2 })
    console.log('PASS account isolation and replay after the original account revalidates')
  } catch (error) {
    failures.push(error)
  }
  // Stop the driver before uninstalling. Report cleanup errors alongside the first failure.
  for (const resource of [ui, app]) {
    try { await resource?.close() } catch (error) { failures.push(error) }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, 'Mobile restart test and cleanup failed.')
}
