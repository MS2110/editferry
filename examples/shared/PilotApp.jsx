import React, { useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { databaseName } from 'editferry'
import { useTaskEditor } from 'editferry/react'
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

function Editor({ editor, row }) {
  const [edit, setEdit] = useState(null)
  const [message, setMessage] = useState('')
  const editingAllowed = !row.editing || row.editing === 'enabled'
  const pending = row.status === 'pending'
  const attention = ['rejected', 'conflict', 'paused', 'incompatible'].includes(row.status)
  const submit = async () => {
    try {
      await editor.save(edit.title, edit.base)
      setEdit(null)
      setMessage('')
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
      {row.status === 'synced' && row.waitingForServer && (
        <Text>Waiting for the latest copy before you can edit again.</Text>
      )}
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
                  await editor.retry()
                  setMessage('')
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
                await editor.discard()
                setEdit(null)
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

function TaskScreen({ row, connection, editor, refresh }) {
  const message = {
    unavailable:
      'Reopen the original account and browser profile, check free space, and retry. Keep the existing app data for recovery.',
    reconnecting: 'Working from this device. Reconnecting…',
  }[connection]
  return (
    <>
      {editor && row.access === 'open' && row.status !== 'loading' ? (
        <Editor key={editor.key} editor={editor} row={row} />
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
      {!!message && <Text style={styles.notice}>{message}</Text>}
      {editor && <SyncDetails key={'details:' + editor.key} handle={editor} />}
      {(connection ||
        row.editing === 'paused' ||
        row.editing === 'check-required' ||
        row.access === 'locked') && (
        <Button onPress={refresh}>Check again</Button>
      )}
    </>
  )
}

export function PilotApp({ url, client, endpoint, open, platform, taskOperations = operations, rollout }) {
  const [actor, setActor] = useState(null)
  const [scope, setScope] = useState({ workspace: pilot.workspace, task: pilot.task })
  const [choosing, choose] = useState(false)
  const [error, setError] = useState('')
  const taskEditor = useTaskEditor({
    client,
    endpoint,
    open,
    platform,
    rollout,
    operations: taskOperations,
    windowMs: pilot.windowMs,
    selectTask({ user }) {
      if (actor === user.id) return choosing ? null : { project: url, ...scope }
      return { project: url, workspace: pilot.workspace, task: pilot.task }
    },
  })
  const { session } = taskEditor
  const nextActor = session?.user.id ?? null
  if (actor !== nextActor) {
    setActor(nextActor)
    setScope({ workspace: pilot.workspace, task: pilot.task })
    choose(false)
    setError('')
  }

  async function signOut() {
    try {
      const { error } = await taskEditor.signOut()
      if (!error) return
    } catch {
      // The editor has already been closed locally.
    }
    setError('Signed out on this device. The server could not confirm sign-out.')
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
                      databaseName({ ...scope, actor, project: url })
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
              <TaskScreen {...taskEditor} />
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
