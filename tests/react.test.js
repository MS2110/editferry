import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createNativeTaskPlatform, useTaskEditor } from 'editferry/react'

test('a React screen can mount before the app supplies its Supabase client', () => {
  function Screen({ client }) {
    const { session, row, editor } = useTaskEditor({ client })
    assert.equal(session, undefined)
    assert.equal(editor, null)
    return row.access
  }
  for (const client of [undefined, null]) {
    assert.equal(renderToStaticMarkup(createElement(Screen, { client })), 'checking')
  }
})

test('a native editor waits until the app is active and unsubscribes on close', () => {
  let onState
  const appState = {
    currentState: null,
    addEventListener(event, listener) {
      assert.equal(event, 'change')
      onState = listener
      return { remove() { onState = null } }
    },
  }
  const platform = createNativeTaskPlatform(appState, {})
  assert.equal(platform.isForeground(), false)
  const visible = []
  const stop = platform.subscribeForeground(active => visible.push(active))
  for (const state of ['active', 'inactive', 'background', 'active']) {
    appState.currentState = state
    onState(state)
    assert.equal(platform.isForeground(), state === 'active')
  }
  assert.deepEqual(visible, [true, false, false, true])
  stop()
  assert.equal(onState, null)
})

test('native network notifications trigger one check per reconnect', () => {
  let onNetwork, checks = 0
  const netInfo = {
    addEventListener(listener) {
      onNetwork = listener
      return () => { onNetwork = null }
    },
  }
  const platform = createNativeTaskPlatform({}, netInfo)
  const stop = platform.subscribeReconnect(() => { checks++ })
  const notify = (isConnected, isInternetReachable) => onNetwork({ isConnected, isInternetReachable })
  notify(null, null)
  notify(true, null)
  notify(true, true)
  assert.equal(checks, 0)
  notify(false, false)
  notify(null, null)
  assert.equal(checks, 0)
  notify(true, null)
  notify(true, true)
  assert.equal(checks, 1)
  notify(true, false)
  notify(true, false)
  notify(true, true)
  notify(true, true)
  assert.equal(checks, 2)
  stop()
  assert.equal(onNetwork, null)
})

function expoNetwork() {
  const initial = Promise.withResolvers()
  let onState
  const network = {
    getNetworkStateAsync: () => initial.promise,
    addNetworkStateListener(listener) {
      onState = listener
      return { remove() { onState = null } }
    },
  }
  const checks = []
  const stop = createNativeTaskPlatform({}, network).subscribeReconnect(() => checks.push('reconnect'))
  return { initial, notify: state => onState?.(state), checks, stop }
}

test('Expo Network detects reconnect when the app started offline and detaches on close', async () => {
  const { initial, notify, checks, stop } = expoNetwork()
  notify({})
  initial.resolve({ isConnected: false })
  await initial.promise
  notify({ isConnected: true })
  notify({ isConnected: true, isInternetReachable: true })
  assert.equal(checks.length, 1)
  stop()
  notify({ isConnected: false })
  notify({ isConnected: true })
  assert.equal(checks.length, 1)
})

test('Expo Network keeps the latest event when the initial result arrives late', async () => {
  const { initial, notify, checks, stop } = expoNetwork()
  notify({ isConnected: false })
  initial.resolve({ isConnected: true })
  await initial.promise
  assert.equal(checks.length, 0)
  notify({ isConnected: true })
  assert.equal(checks.length, 1)
  stop()
})

test('Expo Network still detects reconnects when the initial state is unavailable', async () => {
  const { initial, notify, checks, stop } = expoNetwork()
  initial.reject(new Error('Network state unavailable'))
  await assert.rejects(initial.promise)
  notify({ isConnected: true })
  assert.equal(checks.length, 0)
  notify({ isInternetReachable: false })
  notify({ isInternetReachable: true })
  assert.equal(checks.length, 1)
  stop()
})
