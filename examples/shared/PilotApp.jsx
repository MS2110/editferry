import React, { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { TaskSession, databaseName } from 'editferry'
import { operations, pilot } from './workflow.js'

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
  const pending = row.status === 'pending'
  const attention = ['rejected', 'conflict'].includes(row.status)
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
            {row.status === 'conflict'
              ? 'Another edit reached the server first.'
              : 'The server rejected your edit. Your proposed title is shown above.'}
          </Text>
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
      {!pending && !row.waitingForServer && (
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

function TaskScreen({ client, scope, endpoint, open, listen, activeActor, closing, taskOperations }) {
  const [row, setRow] = useState({ access: 'checking' })
  const [connection, setConnection] = useState('')
  const controls = useRef(null)
  useEffect(() => {
    if (!row.expiresAt) return
    const expires = setTimeout(() => setRow({ access: 'locked' }), Math.max(0, row.expiresAt - Date.now()))
    return () => clearTimeout(expires)
  }, [row.expiresAt])
  useEffect(() => {
    let current = true
    let checking = false
    let generation = 0
    const isCurrent = () => current && activeActor.current === scope.actor
    let handle, verify, redraw
    let stop = () => {}
    async function update() {
      const version = ++generation
      const snapshot = await handle.snapshot()
      if (isCurrent() && !checking && version === generation) setRow(snapshot)
    }
    const report = () => {
      if (isCurrent()) setConnection('Device storage is unavailable.')
    }
    async function check(hide = false) {
      if (!isCurrent() || checking) return
      checking = true
      if (hide) setRow({ access: 'checking' })
      try {
        await handle.refresh()
        if (isCurrent()) setConnection('')
      } catch {
        if (isCurrent()) setConnection('Working from this device. Reconnecting…')
      } finally {
        checking = false
        if (isCurrent()) await update().catch(report)
      }
    }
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
          windowMs: pilot.windowMs,
          isCurrent,
        })
        controls.current = { handle, update }
        void check(true)
        stop = listen(() => void check(true))
        verify = setInterval(() => void check(), 10000)
        redraw = setInterval(() => {
          if (!checking) void update().catch(report)
        }, 500)
      })
      .catch(report)
    return () => {
      current = false
      stop()
      clearInterval(verify)
      clearInterval(redraw)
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
  ])
  return (
    <>
      {row.access === 'open' && row.status !== 'loading' ? (
        <Editor {...controls.current} row={row} />
      ) : (
        <Text style={styles.label}>
          {
            {
              checking: 'Verifying task access…',
              locked: 'Reconnect to verify this device before opening the task.',
              denied: 'Access removed. Local task data and any pending edit are discarded.',
              open: 'Waiting for the task download…',
            }[row.access]
          }
        </Text>
      )}
      {!!connection && <Text style={styles.notice}>{connection}</Text>}
    </>
  )
}

export function PilotApp({ url, client, endpoint, open, listen, taskOperations = operations }) {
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
    <ScrollView contentContainerStyle={styles.page}>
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
                key={databaseName(selected)}
                scope={selected}
                {...{ client, endpoint, open, listen, activeActor, closing, taskOperations }}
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
