export function createFileReadRequests() {
  const inflight = new Map<string, { promise: Promise<void>; invalidate: () => void }>()

  return {
    clear: () => inflight.clear(),
    retire: (key: string) => inflight.delete(key),
    join(key: string, invalidate: boolean) {
      const pending = inflight.get(key)
      if (invalidate) pending?.invalidate()
      return pending?.promise
    },
    start(
      key: string,
      current: () => boolean,
      read: (canPublish: () => boolean) => Promise<void>,
      refresh: () => Promise<void>,
    ) {
      let changed = false
      const ownsRequest = (): boolean => inflight.get(key)?.promise === promise
      const promise = read(() => ownsRequest() && current() && !changed).finally(async () => {
        if (!ownsRequest()) return
        inflight.delete(key)
        // Watcher events during a read may describe newer disk state than its response.
        if (changed && current()) await refresh()
      })
      inflight.set(key, {
        promise,
        invalidate: () => {
          changed = true
        },
      })
      return promise
    },
  }
}
