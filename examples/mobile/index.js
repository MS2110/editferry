import React from 'react'
import { AppState } from 'react-native'
import NetInfo from '@react-native-community/netinfo'
import { registerRootComponent } from 'expo'
import * as SecureStore from 'expo-secure-store'
import { createClient } from '@supabase/supabase-js'
import { PowerSyncDatabase } from '@powersync/react-native'
import { PilotApp } from '../shared/PilotApp'
import { taskSchema } from 'editferry'

const url = process.env.EXPO_PUBLIC_SUPABASE_URL
const key = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY
const endpoint = process.env.EXPO_PUBLIC_POWERSYNC_URL
const storage = {
  getItem: SecureStore.getItemAsync,
  setItem: SecureStore.setItemAsync,
  removeItem: SecureStore.deleteItemAsync,
}
const client = url && key && createClient(url, key, { auth: { storage, detectSessionInUrl: false } })
const open = (dbFilename) => new PowerSyncDatabase({ schema: taskSchema, database: { dbFilename } })
const platform = {
  isForeground: () => AppState.currentState == null || AppState.currentState === 'active',
  subscribeForeground(listener) {
    const subscription = AppState.addEventListener('change', (state) => listener(state === 'active'))
    return () => subscription.remove()
  },
  subscribeReconnect(listener) {
    return NetInfo.addEventListener((state) => {
      if (state.isConnected) listener()
    })
  },
}
registerRootComponent(() => <PilotApp {...{ url, client, endpoint, open, platform }} />)
