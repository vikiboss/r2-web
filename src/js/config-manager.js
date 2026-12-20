import { STORAGE_KEY, THEME_KEY, LANG_KEY, VIEW_KEY, DENSITY_KEY, SORT_BY_KEY, SORT_ORDER_KEY } from './constants.js'
import { isLang } from './i18n.js'

/** @typedef {{ accountId?: string; accessKeyId?: string; secretAccessKey?: string; bucket?: string; filenameTpl?: string; filenameTplScope?: string; customDomain?: string; bucketAccess?: 'public' | 'private'; compressMode?: string; compressLevel?: string; tinifyKey?: string; uploadConcurrency?: number }} AppConfig */
/** @typedef {AppConfig & { theme?: string; lang?: string; view?: string; density?: string; sortBy?: string; sortOrder?: string }} SharePayload */

const STRING_KEYS = /** @type {(keyof AppConfig)[]} */ ([
  'accountId',
  'accessKeyId',
  'secretAccessKey',
  'bucket',
  'filenameTpl',
  'customDomain',
  'tinifyKey',
])
/** @type {Record<string, string[]>} */
const ENUM_VALUES = {
  filenameTplScope: ['images', 'all'],
  bucketAccess: ['public', 'private'],
  compressMode: ['none', 'local', 'tinify'],
  compressLevel: ['balanced', 'extreme'],
}
/** @type {Record<string, { key: string; values: string[] | null }>} */
const PREFS = {
  theme: { key: THEME_KEY, values: ['light', 'dark', 'auto'] },
  lang: { key: LANG_KEY, values: null },
  view: { key: VIEW_KEY, values: ['grid', 'list'] },
  density: { key: DENSITY_KEY, values: ['compact', 'normal', 'loose'] },
  sortBy: { key: SORT_BY_KEY, values: ['name', 'date', 'size'] },
  sortOrder: { key: SORT_ORDER_KEY, values: ['asc', 'desc'] },
}

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Keep only known, correctly-typed config fields so malformed localStorage or
 * shared payloads cannot inject arbitrary properties.
 * @param {unknown} raw
 * @returns {AppConfig}
 */
function sanitizeConfig(raw) {
  if (!isPlainObject(raw)) return {}
  const source = /** @type {Record<string, unknown>} */ (raw)
  /** @type {Record<string, unknown>} */
  const result = {}
  for (const key of STRING_KEYS) {
    if (typeof source[key] === 'string') result[key] = source[key]
  }
  for (const [key, values] of Object.entries(ENUM_VALUES)) {
    const value = source[key]
    if (typeof value === 'string' && values.includes(value)) result[key] = value
  }
  const concurrency = Number(source.uploadConcurrency)
  if (Number.isFinite(concurrency) && source.uploadConcurrency !== '') {
    result.uploadConcurrency = Math.min(6, Math.max(1, Math.round(concurrency)))
  }
  return /** @type {AppConfig} */ (result)
}

/** @param {string} key @param {unknown} value @returns {boolean} */
function isValidPref(key, value) {
  if (typeof value !== 'string' || !value) return false
  if (key === 'lang') return isLang(value)
  const config = PREFS[/** @type {keyof typeof PREFS} */ (key)]
  return config.values ? config.values.includes(value) : false
}

/** @param {unknown} value @returns {string} */
function encodeBase64Json(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** @param {string} encoded @returns {unknown} */
function decodeBase64Json(encoded) {
  const binary = atob(encoded)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return JSON.parse(new TextDecoder().decode(bytes))
}

class ConfigManager {
  /** @type {AppConfig | null} */
  #cache = null

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (event) => {
        if (event.key === STORAGE_KEY) this.#cache = null
      })
    }
  }

  /** @returns {AppConfig} */
  load() {
    if (this.#cache) return this.#cache
    let parsed = {}
    try {
      parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')
    } catch {
      parsed = {}
    }
    this.#cache = Object.freeze(sanitizeConfig(parsed))
    return this.#cache
  }

  /** @param {AppConfig} cfg */
  save(cfg) {
    this.#cache = Object.freeze(sanitizeConfig(cfg))
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.#cache))
  }

  /** @returns {AppConfig} */
  get() {
    return this.load()
  }

  clear() {
    this.#cache = null
    localStorage.removeItem(STORAGE_KEY)
  }

  isValid() {
    const c = this.load()
    return !!(c.accountId?.trim() && c.accessKeyId?.trim() && c.secretAccessKey?.trim() && c.bucket?.trim())
  }

  getEndpoint() {
    const c = this.load()
    return `https://${c.accountId}.r2.cloudflarestorage.com`
  }

  getBucketUrl() {
    const c = this.load()
    return `${this.getEndpoint()}/${c.bucket}`
  }

  toBase64() {
    /** @type {SharePayload} */
    const payload = { ...this.load() }
    for (const [name, config] of Object.entries(PREFS)) {
      const value = localStorage.getItem(config.key)
      if (isValidPref(name, value))
        /** @type {Record<string, string>} */ (payload)[name] = /** @type {string} */ (value)
    }
    return encodeBase64Json(payload)
  }

  /** @param {string} b64 @returns {boolean} */
  loadFromBase64(b64) {
    try {
      const payload = decodeBase64Json(b64)
      if (!isPlainObject(payload)) return false

      const source = /** @type {Record<string, unknown>} */ (payload)
      let applied = false

      for (const [name, config] of Object.entries(PREFS)) {
        const value = source[name]
        if (isValidPref(name, value)) {
          localStorage.setItem(config.key, /** @type {string} */ (value))
          applied = true
        }
      }

      const rawConfig = { ...source }
      for (const name of Object.keys(PREFS)) delete rawConfig[name]
      const config = sanitizeConfig(rawConfig)
      if (Object.keys(config).length > 0 && Object.values(config).some(Boolean)) {
        this.save(config)
        applied = true
      }
      return applied
    } catch {
      /* invalid base64 or JSON */
    }
    return false
  }

  getShareUrl() {
    const b64 = this.toBase64()
    const url = new URL(window.location.href)
    url.searchParams.delete('config')
    // Use the fragment instead of the query string so credentials never reach
    // hosting access logs, proxies, or the Referer header.
    url.hash = `config=${encodeURIComponent(b64)}`
    return url.toString()
  }
}

export { ConfigManager, sanitizeConfig }
