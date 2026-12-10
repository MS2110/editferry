import React, { useEffect, useState } from 'react'
import { Pressable, Text, View } from 'react-native'

const recovery = {
  'access-check': 'Reconnect and check task access again.',
  'rollout-check': 'Reconnect so the app can check whether editing is enabled.',
  upload: 'Keep this device online. It will retry the saved edit.',
}

export function SyncDetails({ handle }) {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState(null)
  useEffect(() => {
    if (!open) return
    let current = true
    let next
    async function read() {
      try {
        const result = await handle.syncStatus()
        if (current) setStatus(result.access === 'open' ? result : null)
      } catch {
        if (current) setStatus(null)
      } finally {
        if (current) next = setTimeout(read, 2000)
      }
    }
    void read()
    return () => {
      current = false
      clearTimeout(next)
    }
  }, [open, handle])
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          setStatus(null)
          setOpen(!open)
        }}
      >
        <Text>{open ? 'Hide sync details' : 'Show sync details'}</Text>
      </Pressable>
      {open && status && (
        <View>
          {status.pendingSince != null && (
            <Text>Pending since {new Date(status.pendingSince).toLocaleString()}</Text>
          )}
          {status.operationId && <Text selectable>Operation ID · {status.operationId}</Text>}
          {status.operationId && <Text>Upload attempts · {status.attempts}</Text>}
          {status.lastSyncedAt != null && (
            <Text>Last successful upload · {new Date(status.lastSyncedAt).toLocaleString()}</Text>
          )}
          {status.failure && <Text>{recovery[status.failure]}</Text>}
          {!status.operationId && !status.lastSyncedAt && !status.failure && (
            <Text>No recent uploads on this device.</Text>
          )}
        </View>
      )}
    </View>
  )
}
