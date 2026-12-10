const isForeground = () => document.visibilityState === 'visible'

export const webTaskPlatform = {
  isForeground,
  subscribeForeground(listener) {
    const changed = () => listener(isForeground())
    document.addEventListener('visibilitychange', changed)
    return () => document.removeEventListener('visibilitychange', changed)
  },
  subscribeReconnect(listener) {
    window.addEventListener('online', listener)
    return () => window.removeEventListener('online', listener)
  },
}
