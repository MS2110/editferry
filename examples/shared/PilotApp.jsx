import React, { useEffect, useRef, useState } from 'react'
import { AppState, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { TaskSession, databaseName } from 'editferry'
import { operations, pilot } from './workflow.js'
import { SyncDetails } from './SyncDetails.jsx'

const styles = StyleSheet.create({
  page: { backgroundColor: '#eff4ee', minHeight: '100%', padding: 24, paddingTop: 64 },
  card: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    gap: 16,
    padding: 24,
    backgroundColor: 'white',
    borderRadius: 16,
  },
  heading: { fontSize: 32, color: '#143d33', fontWeight: '700' },
  label: { fontSize: 16, color: '#25453b' },
  title: { fontSize: 22, fontWeight: '600', color: '#143d33' },
  input: { padding: 12, borderWidth: 1, borderColor: '#92a69f', borderRadius: 6, color: '#172d26' },
  button: {
    alignSelf: 'flex-start',
    borderRadius: 6,
    backgroundColor: '#185c49',
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  buttonText: { color: 'white', fontWeight: '600' },
  notice: { color: '#75431c', lineHeight: 22 },
})

function Button({ children, onPress, disabled }) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, disabled && { opacity: 0.5 }]}
    >
      <Text style={styles.buttonText}>{children}</Text>
    </Pressable>
  )
}

function Login({ client }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit() {
    setBusy(true)
    try {
      const { error } = await client.auth.signInWithPassword({ email, password })
      if (error) setMessage('Sign-in failed. Check your connection and account details.')
    } catch {
      setMessage('Could not reach the sign-in service.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <TextInput
        accessibilityLabel="Email"
        placeholder="Email"
        autoCapitalize="none"
        keyboardType="email-address"
        style={styles.input}
        value={email}
        onChangeText={setEmail}
      />
      <TextInput
        accessibilityLabel="Password"
        placeholder="Password"
        secureTextEntry
        style={styles.input}
        value={password}
        onChangeText={setPassword}
      />
      <Button onPress={submit} disabled={busy}>
        Sign in
      </Button>
      {!!message && <Text style={styles.notice}>{message}</Text>}
    </>
  )
}

function Editor({ handle, row, update }) {
  const [edit, setEdit] = useState(null)
  const [message, setMessage] = useState('')
  const editingAllowed = !row.editing || row.editing === 'enabled'
  const pending = row.status === 'pending'
  const attention = ['rejected', 'conflict', 'paused', 'incompatible'].includes(row.status)
  const submit = async () => {
    try {
      await handle.save(edit.title, edit.base)
      setEdit(null)
      setMessage('')
      await update()
    } catch (e) {
      setMessage(e.message)
    }
  }
  return (
    <>
      <Text style={styles.title}>{row.title}</Text>
      <Text style={styles.label}>
        {pending ? 'Saved on this device' : attention ? 'Needs attention' : 'Synced'}
      </Text>
      {attention && (
        <>
          <Text style={styles.notice}>
            {
              {
                conflict: 'Another edit reached the server first.',
                rejected: 'The server rejected your edit. Your proposed title is shown above.',
                incompatible:
                  'This version cannot send the saved edit. Review the proposed title before saving a new edit.',
                paused:
                  'Delivery paused after five attempts. The server may already have the edit. Retry the same edit to check its outcome.',
              }[row.status]
            }
          </Text>
          {row.status === 'paused' && editingAllowed && (
            <Button
              onPress={async () => {
                try {
                  await handle.retry()
                  setMessage('')
                  await update()
                } catch (e) {
                  setMessage(e.message)
                }
              }}
            >
              Retry same edit
            </Button>
          )}
          <Text>Current server title · {row.waitingForServer ? 'Updating…' : row.serverTitle}</Text>
          <Button
            disabled={row.waitingForServer}
            onPress={async () => {
              try {
                await handle.discard()
                setEdit(null)
                await update()
              } catch (e) {
                setMessage(e.message)
              }
            }}
          >
            Use server title
          </Button>
        </>
      )}
      {!pending && row.status !== 'paused' && !row.waitingForServer && editingAllowed && (
        <>
          <TextInput
            accessibilityLabel="Task title"
            style={styles.input}
            value={edit?.title ?? row.title}
            onChangeText={(title) => setEdit((old) => ({ title, base: old?.base ?? row.version }))}
          />
          <Button onPress={submit} disabled={!edit?.title.trim()}>
            Save title
          </Button>
        </>
      )}
      {!!message && <Text style={styles.notice}>{message}</Text>}
    </>
  )
}

function TaskScreen({ client, session, scope, endpoint, open, listen, activeActor, closing, taskOperations, rollout }) {
  const [row, setRow] = useState({ access: 'checking' })
  const [connection, setConnection] = useState('')
  const controls = useRef(null)
  useEffect(() => {
    let current = true
    let foreground = !['background', 'inactive'].includes(AppState.currentState)
    let appStateVersion = 0
    let checking = false
    let hiddenForCheck = false
    let generation = 0
    const isCurrent = () => current && activeActor.current === scope.actor
    const canRead = () => isCurrent() && foreground && !hiddenForCheck
    let handle, verify, reading, expires, shown
    let stopWake, stopChanges

    function show(snapshot) {
      clearTimeout(expires)
      const remaining = snapshot.expiresAt == null ? Infinity : snapshot.expiresAt - Date.now()
      shown = remaining <= 0 ? { access: 'locked', editing: snapshot.editing } : snapshot
      setRow(shown)
      if (shown.expiresAt) {
        expires = setTimeout(() => {
          // A wall-clock change can fire the timer before its stored deadline.
          if (canRead() && !expireIfNeeded()) void update()
        }, remaining)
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
      // Read once for a burst of events. If a change arrives during the read,
      // discard that result and read the newest state before publishing it.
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

    const report = () => {
      if (!isCurrent() || !foreground) return
      show({ access: 'unavailable' })
      setConnection(
        'Reopen the original account and browser profile, check free space, and retry. Keep the existing app data for recovery.',
      )
    }

    async function check(hide = false) {
      if (!isCurrent() || !foreground) return
      if (hide) {
        hiddenForCheck = true
        generation++
        show({ access: 'checking' })
      } else {
        expireIfNeeded()
      }
      if (checking) return
      checking = true
      const version = appStateVersion
      try {
        await handle.refresh()
        if (isCurrent() && foreground && version === appStateVersion) setConnection('')
      } catch {
        if (isCurrent() && foreground && version === appStateVersion)
          setConnection('Working from this device. Reconnecting…')
      } finally {
        checking = false
        if (isCurrent() && foreground) {
          // A check started before the app went to the background may be stale.
          if (version !== appStateVersion) {
            void check(true)
          } else {
            hiddenForCheck = false
            void update()
          }
        }
      }
    }

    controls.current = null
    show({ access: 'checking' })
    const appState = AppState.addEventListener('change', (state) => {
      const active = state === 'active'
      if (active === foreground) return
      foreground = active
      appStateVersion++
      generation++
      show({ access: 'checking' })
      if (foreground && handle) void check(true)
    })
    const opening = closing.current
      .then(() => {
        if (!isCurrent()) return
        const db = open(databaseName(scope))
        handle = new TaskSession({
          db,
          client,
          scope,
          endpoint,
          operations: taskOperations,
          rollout,
          windowMs: pilot.windowMs,
          isCurrent,
        })
        controls.current = { handle, update, check }
        stopChanges = handle.onSnapshotChange(() => {
          void update()
        })
        void check(true)
        stopWake = listen(() => void check(true))
        // The app still has to revalidate access. PowerSync reports local data changes.
        verify = setInterval(() => void check(), 10000)
      })
      .catch(report)
    return () => {
      current = false
      stopChanges?.()
      stopWake?.()
      appState?.remove()
      clearInterval(verify)
      clearTimeout(expires)
      closing.current = opening.then(() => handle?.close()).catch(report)
    }
  }, [
    scope.actor,
    scope.workspace,
    scope.task,
    scope.project,
    client,
    endpoint,
    open,
    listen,
    activeActor,
    closing,
    taskOperations,
    rollout,
  ])
  useEffect(() => {
    void controls.current?.update()
  }, [session.access_token, session.expires_at])
  return (
    <>
      {row.access === 'open' && row.status !== 'loading' ? (
        <Editor {...controls.current} row={row} />
      ) : (
        <Text style={styles.label}>
          {
            {
              checking: 'Verifying task access…',
              unavailable: 'Could not open the saved task on this device.',
              locked: 'Reconnect to verify this device before opening the task.',
              denied: row.purgePending
                ? 'Access removed. Local cleanup is pending.'
                : 'Access removed. Local task data and any pending edit are discarded.',
              open: 'Waiting for the task download…',
            }[row.access]
          }
        </Text>
      )}
      {row.access === 'locked' && (
        <Text style={styles.notice}>
          If app data was cleared or evicted, reconnect to download the server title. An edit that only
          existed on this device may be lost.
        </Text>
      )}
      {row.access !== 'denied' && row.editing === 'paused' && (
        <Text style={styles.notice}>
          Editing and uploads are paused. Any pending edit stays on this device.
        </Text>
      )}
      {row.access === 'open' && row.editing === 'check-required' && (
        <Text>Reconnect to check access before editing resumes.</Text>
      )}
      {!!connection && <Text style={styles.notice}>{connection}</Text>}
      {row.access === 'open' && controls.current && <SyncDetails handle={controls.current.handle} />}
      {(connection ||
        row.editing === 'paused' ||
        row.editing === 'check-required' ||
        row.access === 'locked') && (
        <Button onPress={() => void controls.current?.check()}>Check again</Button>
      )}
    </>
  )
}

export function PilotApp({ url, client, endpoint, open, listen, taskOperations = operations, rollout }) {
  const [session, setSession] = useState(undefined)
  const [scope, setScope] = useState({ workspace: pilot.workspace, task: pilot.task })
  const [choosing, choose] = useState(false)
  const [error, setError] = useState('')
  const activeActor = useRef(null)
  const closing = useRef(Promise.resolve())
  useEffect(() => {
    if (!client) return
    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((_event, next) => {
      if (activeActor.current !== next?.user.id) {
        setScope({ workspace: pilot.workspace, task: pilot.task })
        choose(false)
        setError('')
      }
      activeActor.current = next?.user.id
      setSession(next)
    })
    return () => subscription.unsubscribe()
  }, [client])
  const selected = { ...scope, actor: session?.user.id, project: url }
  async function signOut() {
    activeActor.current = null
    setSession(null)
    const { error } = await client.auth.signOut({ scope: 'local' })
    if (error) setError('Signed out on this device. The server could not confirm sign-out.')
  }
  return (
    <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
      <View style={styles.card}>
        <Text accessibilityRole="header" style={styles.heading}>
          My tasks
        </Text>
        {!client || !endpoint ? (
          <Text>Set the public Supabase URL, publishable key and PowerSync URL to open the pilot.</Text>
        ) : session === undefined ? (
          <Text>Opening account…</Text>
        ) : !session ? (
          <Login client={client} />
        ) : (
          <>
            <Text style={styles.label}>{session.user.email}</Text>
            {choosing ? (
              <>
                {['workspace', 'task'].map((field) => (
                  <TextInput
                    key={field}
                    accessibilityLabel={field + ' ID'}
                    placeholder={field + ' ID'}
                    style={styles.input}
                    autoCapitalize="none"
                    value={scope[field]}
                    onChangeText={(value) => setScope((old) => ({ ...old, [field]: value.trim() }))}
                  />
                ))}
                <Button
                  onPress={() => {
                    try {
                      databaseName(selected)
                      setError('')
                      choose(false)
                    } catch (e) {
                      setError(e.message)
                    }
                  }}
                >
                  Open task
                </Button>
              </>
            ) : (
              <TaskScreen
                key={databaseName(selected) + ':' + session.user.last_sign_in_at}
                session={session}
                scope={selected}
                {...{ client, endpoint, open, listen, activeActor, closing, taskOperations, rollout }}
              />
            )}
            {!choosing && <Button onPress={() => choose(true)}>Change workspace or task</Button>}
            <Button onPress={signOut}>Sign out</Button>
          </>
        )}
        {!!error && <Text style={styles.notice}>{error}</Text>}
      </View>
    </ScrollView>
  )
}
