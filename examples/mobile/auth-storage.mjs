// Leave room below the roughly 2 KB limit on older native SecureStore releases.
const maxBytes = 2000
const slots = ['parts.0', 'parts.1']

function splitValue(value) {
  const parts = []
  let start = 0
  let end = 0
  let bytes = 0
  for (const character of value) {
    const point = character.codePointAt(0)
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : character.length === 2 ? 4 : 3
    if (bytes + size > maxBytes) {
      parts.push(value.slice(start, end))
      start = end
      bytes = 0
    }
    end += character.length
    bytes += size
  }
  parts.push(value.slice(start))
  return parts
}

export function createAuthStorage({ getItemAsync, setItemAsync, deleteItemAsync }) {
  // The sample uses one Supabase client. Order its reads with writes and sign-outs.
  let pending = Promise.resolve()
  function run(operation) {
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  async function partCount(base) {
    const count = Number(await getItemAsync(base))
    return Number.isSafeInteger(count) && count > 0 ? count : 0
  }

  async function clearParts(base) {
    const count = await partCount(base)
    for (let i = 0; i < count; i++) await deleteItemAsync(`${base}.${i}`)
    if (count) await deleteItemAsync(base)
  }

  function clearUnusedParts(key, activeSlot) {
    // The session has already been published or removed. Keep failed cleanup
    // retryable by retaining each slot's count until its parts are deleted.
    return Promise.allSettled(slots.filter((slot) => slot !== activeSlot).map((slot) => clearParts(`${key}.${slot}`)))
  }

  return {
    getItem: (key) => run(async () => {
      const current = await getItemAsync(key)
      if (current === null) await clearUnusedParts(key)
      // Supabase serializes its values as JSON. Everything except a slot
      // marker can be read directly, including sessions saved by older builds.
      if (!slots.includes(current)) return current
      const base = `${key}.${current}`
      const count = await partCount(base)
      if (!count) return null
      let value = ''
      for (let i = 0; i < count; i++) {
        const part = await getItemAsync(`${base}.${i}`)
        if (part === null) return null
        value += part
      }
      return value
    }),

    setItem: (key, value) => run(async () => {
      const parts = splitValue(value)
      if (parts.length === 1) {
        await setItemAsync(key, value)
        await clearUnusedParts(key)
        return
      }
      const current = await getItemAsync(key)
      const slot = current === slots[0] ? slots[1] : slots[0]
      const base = `${key}.${slot}`
      await clearParts(base)
      // Record the count first so sign-out can remove a partially written slot.
      // Publish the slot only after all of its parts are durable.
      await setItemAsync(base, String(parts.length))
      for (const [i, part] of parts.entries()) await setItemAsync(`${base}.${i}`, part)
      await setItemAsync(key, slot)
      await clearUnusedParts(key, slot)
    }),

    removeItem: (key) => run(async () => {
      // Remove the session pointer before cleanup so an interrupted sign-out
      // cannot restore it. A later read of this key retries cleanup.
      await deleteItemAsync(key)
      for (const slot of slots) await clearParts(`${key}.${slot}`)
    }),
  }
}
