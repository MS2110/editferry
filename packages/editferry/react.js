import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { databaseName, TaskSession } from 'editferry'
import { sessionId } from './session-id.js'

const checkingRow = { access: 'checking' }
const checkAccessEveryMs = 10_000
const idle = { row: checkingRow, connection: null, editor: null, refresh: async () => {} }

export const webTaskPlatform = {
  isForeground: () => document.visibilityState === 'visible',
  subscribeForeground(listener) {
    const changed = () => listener(webTaskPlatform.isForeground())
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  },
  subscribeReconnect(listener) {
    window.addEventListener('online', listener)
    return () => window.removeEventListener('online', listener)
  },
}

export function createNativeTaskPlatform(appState, network) {
  return {
    isForeground: () => appState.currentState === 'active',
    subscribeForeground(listener) {
      const subscription = appState.addEventListener('change', state => listener(state === 'active'))
      return () => subscription.remove()
    },
    subscribeReconnect(listener) {
      let wasOffline = false
      function changed({ isConnected, isInternetReachable }) {
        if (isConnected === false || isInternetReachable === false) {
          wasOffline = true
        } else if (wasOffline && (isConnected === true || isInternetReachable === true)) {
          wasOffline = false
          listener()
        }
      }
      if ('addEventListener' in network) return network.addEventListener(changed)

      // Expo Network delivers changes separately from the initial state.
      let useInitialState = true
      const subscription = network.addNetworkStateListener(state => {
        if (state.isConnected == null && state.isInternetReachable == null) return
        useInitialState = false
        changed(state)
      })
      network.getNetworkStateAsync().then(state => {
        if (useInitialState) changed(state)
      }, () => {}) // Live events still work when the initial state is unavailable.
      return () => {
        useInitialState = false
        subscription.remove()
      }
    },
  }
}

function sameLogin(left, right) {
  if (!left || !right || left.user.id !== right.user.id) return false
  const id = sessionId(left)
  return id !== null && id === sessionId(right)
}

export function useTaskEditor({ client, selectTask, endpoint, open, platform, operations, windowMs, rollout, maxTitleLength }) {
  const [auth, setAuth] = useState(null)
  const [view, setView] = useState(null)
  const authSource = useRef(null)
  const controls = useRef(null)
  const closing = useRef(Promise.resolve())
  const editorKeys = useRef(0)

  useLayoutEffect(() => {
    if (!client) return
    let session, dismissed
    const source = {
      login: null,
      signOut() {
        dismissed = session
        publish(null)
        return client.auth.signOut({ scope: 'local' })
      },
    }
    authSource.current = source

    function publish(next) {
      if (authSource.current !== source) return
      if (!sameLogin(session, next)) source.login = next ? {} : null
      session = next
      setAuth({ client, session, login: source.login })
    }

    const { data: { subscription } } = client.auth.onAuthStateChange((_event, next) => {
      if (sameLogin(next, dismissed)) return
      dismissed = null
      publish(next)
    })
    return () => {
      authSource.current = null
      subscription.unsubscribe()
    }
  }, [client])

  const { session, login } = auth && auth.client === client ? auth : {}
  const { project, workspace, task } = (session && selectTask(session)) || {}
  const actor = session?.user.id
  const selection = useMemo(
    () => login && project && workspace && task && endpoint
      ? { scope: { project, actor, workspace, task }, client, endpoint, open, platform, operations, rollout, windowMs, login, maxTitleLength }
      : null,
    [project, actor, workspace, task, client, endpoint, open, platform, operations, rollout, windowMs, login, maxTitleLength],
  )

  useLayoutEffect(() => {
    if (!selection) return
    const { scope, client, endpoint, open, platform, operations, rollout, windowMs, login, maxTitleLength } = selection
    let current = true
    let foreground = platform.isForeground()
    let foregroundVersion = 0
    let hiddenForCheck = true
    let generation = 0
    let db, handle, checking, reading, expires, shown, editor, verify
    let stopChanges, stopReconnect, stopForeground
    let connection = null
    const isCurrent = () => current && authSource.current?.login === login
    const canRead = () => isCurrent() && foreground && !hiddenForCheck
    const publish = () => setView({ selection, row: shown, connection, editor, refresh: () => check() })

    function show(snapshot) {
      clearTimeout(expires)
      const remaining = snapshot.expiresAt == null ? Infinity : snapshot.expiresAt - Date.now()
      shown = remaining <= 0 ? { access: 'locked', editing: snapshot.editing } : snapshot
      editor = shown.access === 'open' ? editor ?? makeEditor() : null
      publish()
      if (shown.access === 'open') {
        expires = setTimeout(() => {
          // The device clock may have moved before this timer fired.
          if (canRead() && !expireIfNeeded()) show(shown)
        }, Math.min(remaining, 2_147_483_647))
      }
    }

    function expireIfNeeded() {
      if (!shown?.expiresAt || Date.now() < shown.expiresAt) return false
      generation++
      show({ access: 'locked', editing: shown.editing })
      return true
    }

    function update() {
      if (!canRead()) return
      expireIfNeeded()
      generation++
      // Coalesce bursts. If an event arrives during a read, discard that result.
      reading ??= Promise.resolve().then(async () => {
        try {
          while (canRead()) {
            const version = generation
            try {
              const snapshot = await handle.snapshot()
              if (canRead() && version === generation) show(snapshot)
            } catch {
              if (canRead() && version === generation) report()
            }
            if (version === generation) break
          }
        } finally {
          reading = null
        }
      })
      return reading
    }

    function makeEditor() {
      function assertVisible() {
        if (!canRead() || editor !== actions || expireIfNeeded())
          throw new Error('Reopen the active task before using the editor.')
      }
      async function change(operation) {
        assertVisible()
        await operation()
        if (editor === actions) await update()
      }
      const actions = {
        key: ++editorKeys.current,
        save: (title, seenVersion) => change(() => handle.save(title, seenVersion)),
        retry: () => change(() => handle.retry()),
        discard: () => change(() => handle.discard()),
        async syncStatus() {
          assertVisible()
          const status = await handle.syncStatus()
          assertVisible()
          return status
        },
      }
      return actions
    }

    function report() {
      if (!isCurrent() || !foreground) return
      connection = 'unavailable'
      show({ access: 'unavailable' })
    }

    function check(hide = false) {
      if (!handle || !isCurrent() || !foreground) return Promise.resolve()
      if (hide) {
        hiddenForCheck = true
        generation++
        show(checkingRow)
      } else {
        expireIfNeeded()
      }
      if (checking) return checking
      const version = foregroundVersion
      checking = handle.refresh().then(
        () => null,
        () => 'reconnecting',
      ).then(async (result) => {
        checking = null
        if (!isCurrent() || !foreground) return
        // A check started before the app went to the background may be stale.
        if (version !== foregroundVersion) return check(true)
        connection = result
        hiddenForCheck = false
        await update()
      })
      return checking
    }

    show(checkingRow)
    controls.current = update
    const opening = closing.current.then(() => {
      if (!isCurrent()) return
      stopForeground = platform.subscribeForeground((active) => {
        if (!isCurrent() || active === foreground) return
        foreground = active
        foregroundVersion++
        generation++
        show(checkingRow)
        if (foreground) void check(true)
      })
      foreground = platform.isForeground()
      db = open(databaseName(scope))
      handle = new TaskSession({ db, client, scope, endpoint, operations, rollout, windowMs, isCurrent, maxTitleLength })
      stopChanges = handle.onSnapshotChange(update)
      void check(true)
      stopReconnect = platform.subscribeReconnect(() => void check(true))
      // Data changes are event-driven. Access still needs periodic online verification.
      verify = setInterval(() => void check(), checkAccessEveryMs)
    }).catch(report)

    return () => {
      current = false
      controls.current = null
      stopChanges?.()
      stopReconnect?.()
      stopForeground?.()
      clearInterval(verify)
      clearTimeout(expires)
      closing.current = opening.then(() =>
        handle ? handle.close() : db?.close({ disconnect: true }),
      ).catch(() => {})
    }
  }, [selection])

  useLayoutEffect(() => {
    void controls.current?.()
  }, [session?.access_token, session?.expires_at])

  // React can render a changed scope before cleaning up its previous effect.
  const { row, connection, editor, refresh } = view?.selection === selection ? view : idle
  return {
    session,
    row,
    connection,
    editor,
    refresh,
    async signOut() {
      const source = authSource.current
      if (!login || source?.login !== login) return { error: null }
      return source.signOut()
    },
  }
}
