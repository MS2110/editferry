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
