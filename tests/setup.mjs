/**
 * Minimal browser-like globals for running the pure client modules in Node.
 * @param {Record<string, string>} [initial]
 */
export function installStorage(initial = {}) {
  const store = new Map(Object.entries(initial))
  const storage = {
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
    clear() {
      store.clear()
    },
    key(index) {
      return [...store.keys()][index] ?? null
    },
    get length() {
      return store.size
    },
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
  return storage
}

/** @param {Record<string, string>} [initial] */
export function installBrowserWindow(initial = {}) {
  installStorage(initial)
  const listeners = new Map()
  const fakeWindow = {
    location: { href: 'https://r2-web.example/app?tab=files' },
    addEventListener(type, callback) {
      const list = listeners.get(type) ?? []
      list.push(callback)
      listeners.set(type, list)
    },
  }
  Object.defineProperty(globalThis, 'window', {
    value: fakeWindow,
    configurable: true,
    writable: true,
  })
  return { storage: globalThis.localStorage, window: fakeWindow }
}
