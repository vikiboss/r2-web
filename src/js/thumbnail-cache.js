/**
 * Client-side thumbnail cache.
 *
 * Full-resolution photos can decode into tens of megabytes each; keeping dozens
 * of them as <img> thumbnails quickly exhausts memory. This service downloads
 * an image on demand, decodes a small ImageBitmap, re-encodes it as a WebP
 * thumbnail and persists the tiny blob in IndexedDB (with a memory URL cache).
 * The UI only ever displays the small thumbnail; the original is reserved for
 * the preview dialog.
 */

const DB_NAME = 'r2-web-thumbnails'
const STORE_NAME = 'thumbnails'
const DB_VERSION = 2
const MAX_CACHE_ENTRIES = 1000
const THUMBNAIL_MAX_EDGE = 256
const THUMBNAIL_QUALITY = 0.62
const THUMBNAIL_CONCURRENCY = 2

class ThumbnailCache {
  /** @type {Promise<IDBDatabase | null> | null} */
  #dbPromise = null
  /** @type {Map<string, string>} cacheKey -> object URL for the *thumbnail* blob */
  #urls = new Map()
  /** @type {Map<string, Promise<string>>} */
  #pending = new Map()
  /** @type {Array<() => void>} */
  #waiting = []
  #active = 0

  /** @returns {Promise<IDBDatabase | null>} */
  #openDb() {
    if (!this.#dbPromise) {
      this.#dbPromise = new Promise((resolve) => {
        if (typeof indexedDB === 'undefined') {
          resolve(null)
          return
        }
        /** @type {IDBOpenDBRequest} */
        let request
        try {
          request = indexedDB.open(DB_NAME, DB_VERSION)
        } catch {
          resolve(null)
          return
        }
        request.onupgradeneeded = () => {
          const db = request.result
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME)
          } else if (request.transaction) {
            // The thumbnail encoding settings changed: drop old (larger)
            // thumbnails so they are regenerated with the new size/quality.
            request.transaction.objectStore(STORE_NAME).clear()
          }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => resolve(null)
        request.onblocked = () => resolve(null)
      })
    }
    return this.#dbPromise
  }

  /** @param {string} cacheKey @returns {Promise<Blob | null>} */
  async #readDb(cacheKey) {
    const db = await this.#openDb()
    if (!db) return null
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const request = tx.objectStore(STORE_NAME).get(cacheKey)
        request.onsuccess = () => {
          const result = request.result
          if (result instanceof Blob) resolve(result)
          else if (result && typeof result === 'object' && result.blob instanceof Blob) resolve(result.blob)
          else resolve(null)
        }
        request.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }

  /** @param {string} cacheKey @param {Blob} blob @returns {Promise<void>} */
  async #writeDb(cacheKey, blob) {
    const db = await this.#openDb()
    if (!db) return
    try {
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        store.put({ blob, ts: Date.now() }, cacheKey)

        // Bound the persistent cache. Object-store keys are sorted, so this
        // evicts the lexicographically-first (oldest-ish) entries.
        const countRequest = store.count()
        countRequest.onsuccess = () => {
          let excess = countRequest.result - MAX_CACHE_ENTRIES
          if (excess <= 0) return
          const cursorRequest = store.openCursor()
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result
            if (!cursor || excess <= 0) return
            cursor.delete()
            excess--
            cursor.continue()
          }
        }

        tx.oncomplete = () => resolve(undefined)
        tx.onerror = () => resolve(undefined)
        tx.onabort = () => resolve(undefined)
      })
    } catch {
      /* Cache writes are best-effort; thumbnail display still works. */
    }
  }

  /** @param {string} cacheKey */
  async remove(cacheKey) {
    const url = this.#urls.get(cacheKey)
    if (url) {
      URL.revokeObjectURL(url)
      this.#urls.delete(cacheKey)
    }
    const db = await this.#openDb()
    if (!db) return
    try {
      await new Promise((resolve) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).delete(cacheKey)
        tx.oncomplete = () => resolve(undefined)
        tx.onerror = () => resolve(undefined)
        tx.onabort = () => resolve(undefined)
      })
    } catch {
      /* ignore persistence failures */
    }
  }

  async #acquire() {
    if (this.#active < THUMBNAIL_CONCURRENCY) {
      this.#active++
      return
    }
    // The released slot is transferred directly to this waiter, so #active
    // stays unchanged and no extra request can sneak in.
    await new Promise((resolve) => this.#waiting.push(() => resolve(undefined)))
  }

  #release() {
    const next = this.#waiting.shift()
    if (next) next()
    else this.#active--
  }

  /**
   * Decode and re-encode a source image as a small thumbnail blob.
   * @param {Blob} sourceBlob
   * @returns {Promise<Blob>}
   */
  async #makeThumbnail(sourceBlob) {
    /** @type {ImageBitmap} */
    let bitmap
    try {
      bitmap = await createImageBitmap(sourceBlob, {
        resizeWidth: THUMBNAIL_MAX_EDGE,
        resizeQuality: 'low',
      })
    } catch {
      // Browsers without resize options still get a downscaled canvas below.
      bitmap = await createImageBitmap(sourceBlob)
    }
    try {
      const scale = Math.min(1, THUMBNAIL_MAX_EDGE / Math.max(bitmap.width, bitmap.height))
      const width = Math.max(1, Math.round(bitmap.width * scale))
      const height = Math.max(1, Math.round(bitmap.height * scale))

      if (typeof OffscreenCanvas !== 'undefined') {
        try {
          const canvas = new OffscreenCanvas(width, height)
          const context = canvas.getContext('2d')
          if (context) {
            context.drawImage(bitmap, 0, 0, width, height)
            const blob = await canvas.convertToBlob({ type: 'image/webp', quality: THUMBNAIL_QUALITY })
            if (blob.size > 0) return blob
          }
        } catch {
          /* fall back to an HTML canvas below */
        }
      }

      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Canvas 2D is not available')
      context.drawImage(bitmap, 0, 0, width, height)
      /** @type {Blob | null} */
      let blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', THUMBNAIL_QUALITY))
      if (!blob) {
        // Some browsers cannot encode WebP from canvas; JPEG is a safe fallback.
        blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', THUMBNAIL_QUALITY))
      }
      canvas.width = 0
      canvas.height = 0
      if (!blob || blob.size === 0) throw new Error('Failed to encode thumbnail')
      return blob
    } finally {
      bitmap.close()
    }
  }

  /**
   * Get a thumbnail URL, generating/caching it on a miss.
   * @param {string} cacheKey
   * @param {() => Promise<Blob>} loadSource
   * @param {string} [requestId] Distinguishes in-flight requests from different
   *   listing generations, so a new render never joins a stale pending promise.
   * @returns {Promise<string>}
   */
  async get(cacheKey, loadSource, requestId = '') {
    const existing = this.#urls.get(cacheKey)
    if (existing) return existing
    const pendingKey = requestId ? `${cacheKey}|${requestId}` : cacheKey
    const pending = this.#pending.get(pendingKey)
    if (pending) return pending

    const promise = (async () => {
      let blob = await this.#readDb(cacheKey)
      if (!blob) {
        await this.#acquire()
        try {
          const sourceBlob = await loadSource()
          blob = await this.#makeThumbnail(sourceBlob)
        } finally {
          this.#release()
        }
        await this.#writeDb(cacheKey, blob)
      }
      const url = URL.createObjectURL(blob)
      this.#urls.set(cacheKey, url)
      return url
    })()

    this.#pending.set(pendingKey, promise)
    try {
      return await promise
    } finally {
      this.#pending.delete(pendingKey)
    }
  }
}

export { ThumbnailCache, THUMBNAIL_MAX_EDGE }
