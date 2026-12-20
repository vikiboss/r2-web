import dayjs from 'dayjs'
import { IMAGE_RE, VIDEO_RE, AUDIO_RE, DOCUMENT_RE, ARCHIVE_RE, CODE_RE, TEXT_RE, LAST_DIR_KEY } from './constants.js'
import { getCurrentLang, t } from './i18n.js'

/** @type {<T extends HTMLElement = HTMLElement>(sel: string, ctx?: ParentNode) => T} */
const $ = (sel, ctx = document) => /** @type {*} */ (ctx.querySelector(sel))

const DATE_LOCALES = /** @type {Record<string, string>} */ ({
  zh: 'zh-CN',
  zh_TW: 'zh-TW',
  ja: 'ja-JP',
  en: 'en-US',
})

/** @type {Map<string, Intl.DateTimeFormat>} */
const dateFormatters = new Map()

/** @param {string|number|Date} dateStr @returns {string} */
function formatDate(dateStr) {
  if (dateStr === undefined || dateStr === null || dateStr === '') return '—'
  const d = dateStr instanceof Date ? dateStr : new Date(dateStr)
  if (Number.isNaN(d.getTime())) return '—'

  const locale = DATE_LOCALES[getCurrentLang()] ?? 'en-US'
  let formatter = dateFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
    dateFormatters.set(locale, formatter)
  }
  return formatter.format(d)
}

/** @param {string} key @returns {string} */
function extractFileName(key) {
  const parts = key.replace(/\/$/, '').split('/')
  return parts[parts.length - 1]
}

/** @param {string} key @returns {'image'|'video'|'audio'|'text'|'document'|'archive'|'code'|'file'} */
function getFileType(key) {
  if (IMAGE_RE.test(key)) return 'image'
  if (VIDEO_RE.test(key)) return 'video'
  if (AUDIO_RE.test(key)) return 'audio'
  if (DOCUMENT_RE.test(key)) return 'document'
  if (ARCHIVE_RE.test(key)) return 'archive'
  if (CODE_RE.test(key)) return 'code'
  if (TEXT_RE.test(key)) return 'text'
  return 'file'
}

/** @typedef {'http401Error' | 'http403Error' | 'http404Error' | 'httpError' | 'corsError' | 'networkError'} ErrorMessageKey */

/**
 * Get user-friendly error message key based on error type
 * @param {unknown} err - Error object
 * @returns {ErrorMessageKey} - i18n key for the error message
 */
function getErrorMessage(err) {
  const error = /** @type {any} */ (err)
  const msg = typeof error?.message === 'string' ? error.message : ''
  if (msg === 'HTTP_401') return 'http401Error'
  if (msg === 'HTTP_403') return 'http403Error'
  if (msg === 'HTTP_404') return 'http404Error'
  if (/^HTTP \d{3}$/.test(msg)) return 'httpError'

  if (/load failed|failed to fetch|networkerror|network request failed/i.test(msg)) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'networkError'
    return 'corsError'
  }
  return 'networkError'
}

/**
 * Translate an error into a user-facing, localized message.
 * @param {unknown} err
 * @returns {string}
 */
function getErrorText(err) {
  const error = err instanceof Error ? err : new Error(String(err))
  const key = getErrorMessage(error)
  if (key === 'httpError') return t('httpError', { status: error.message.slice(5) })
  if (key === 'networkError') return t('networkError', { msg: error.message })
  return t(key)
}

/** @param {'image'|'video'|'audio'|'text'|'document'|'archive'|'code'|'file'} type @returns {string} */
function getFileIconSvg(type) {
  const svgBase =
    'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"'
  switch (type) {
    case 'video':
      return `<svg ${svgBase}><path d="m22 8-6 4 6 4V8Z"/><rect width="14" height="12" x="2" y="6" rx="2" ry="2"/></svg>`
    case 'audio':
      return `<svg ${svgBase}><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`
    case 'document':
      return `<svg ${svgBase}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>`
    case 'archive':
      return `<svg ${svgBase}><path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>`
    case 'code':
      return `<svg ${svgBase}><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`
    case 'text':
      return `<svg ${svgBase}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>`
    case 'image':
    default:
      return `<svg ${svgBase}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`
  }
}

/** @param {string} name @returns {string} */
function getExtension(name) {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i + 1) : ''
}

/** @param {string} name @returns {string} */
function getBaseName(name) {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(0, i) : name
}

const MIME_TYPES = /** @type {Record<string, string>} */ ({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
  apng: 'image/apng',
  heic: 'image/heic',
  heif: 'image/heif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  jfif: 'image/jpeg',
  mp4: 'video/mp4',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  ogg: 'video/ogg',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  opus: 'audio/ogg',
  oga: 'audio/ogg',
  weba: 'audio/webm',
  mid: 'audio/midi',
  midi: 'audio/midi',
  m3u8: 'application/vnd.apple.mpegurl',
  wasm: 'application/wasm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  wma: 'audio/x-ms-wma',
  json: 'application/json',
  jsonl: 'application/jsonl',
  map: 'application/json',
  graphql: 'application/graphql',
  webmanifest: 'application/manifest+json',
  xml: 'application/xml',
  pdf: 'application/pdf',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  ts: 'text/typescript',
  mts: 'text/typescript',
  jsx: 'text/jsx',
  tsx: 'text/tsx',
  yaml: 'application/x-yaml',
  yml: 'application/x-yaml',
  toml: 'application/toml',
  cfg: 'text/plain',
  conf: 'text/plain',
  properties: 'text/plain',
  tsv: 'text/tab-separated-values',
  ics: 'text/calendar',
  vcf: 'text/vcard',
  scss: 'text/x-scss',
  sass: 'text/x-sass',
  less: 'text/x-less',
  vue: 'text/plain',
  svelte: 'text/plain',
  ini: 'text/plain',
  log: 'text/plain',
  sh: 'application/x-sh',
  bash: 'application/x-sh',
  py: 'text/x-python',
  rb: 'text/x-ruby',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  c: 'text/x-c',
  cpp: 'text/x-c++',
  h: 'text/x-c',
  hpp: 'text/x-c++',
  sql: 'application/sql',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  env: 'text/plain',
  gitignore: 'text/plain',
  dockerfile: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  bz2: 'application/x-bzip2',
  xz: 'application/x-xz',
  tgz: 'application/gzip',
  zst: 'application/zstd',
  epub: 'application/epub+zip',
  lrc: 'application/lrc',
  cert: 'application/x-x509-ca-cert',
  pem: 'application/x-x509-ca-cert',
  key: 'application/pgp-keys',
})

/** Well-known extensionless filenames. */
const SPECIAL_FILE_NAMES = /** @type {Record<string, string>} */ ({
  dockerfile: 'text/plain',
  makefile: 'text/plain',
  license: 'text/plain',
  readme: 'text/plain',
})

/** @param {string} key @returns {string} */
function getMimeType(key) {
  const name = extractFileName(key).toLowerCase()
  const ext = getExtension(name).toLowerCase()
  if (ext && MIME_TYPES[ext]) return MIME_TYPES[ext]
  // Dotfiles / extensionless well-known names (`.env`, `Dockerfile`, `README`).
  if (name.startsWith('.') && MIME_TYPES[name.slice(1)]) return MIME_TYPES[name.slice(1)]
  if (!ext && SPECIAL_FILE_NAMES[name]) return SPECIAL_FILE_NAMES[name]
  return 'application/octet-stream'
}

/**
 * Resolve the Content-Type for an upload. The extension-based mapping is
 * preferred when known because drag/drop File objects often report an empty or
 * generic type (e.g. application/octet-stream) even for well-known formats.
 * @param {string} name
 * @param {string} [declaredType]
 * @returns {string}
 */
function getUploadContentType(name, declaredType = '') {
  const byExtension = getMimeType(name)
  if (byExtension !== 'application/octet-stream') return byExtension
  return declaredType || byExtension
}

/** @param {string} key @returns {string} */
function encodeS3Key(key) {
  return key.split('/').map(encodeURIComponent).join('/')
}

/** @param {File|Blob} file @returns {Promise<string>} */
async function computeFileHash(file) {
  const buffer = await file.arrayBuffer()
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer)
  return Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** @param {string} template @param {File} file @returns {Promise<string>} */
async function applyFilenameTemplate(template, file) {
  if (!template?.trim()) return file.name

  const originalName = file.name
  const ext = getExtension(originalName)
  const base = getBaseName(originalName)
  const needsHash = /\[hash(?::\d+)?\]/.test(template)
  const fileHash = needsHash ? await computeFileHash(file) : ''
  const now = dayjs()
  const uuid = crypto.randomUUID()

  // Every replacement uses a function so `$&`, `$'` and similar sequences in a
  // filename are treated literally instead of being interpreted by String.replace.
  let result = template
  result = result.replace(/\[name\]/g, () => base)
  result = result.replace(/\[ext\]/g, () => ext)
  result = result.replace(/\[timestamp\]/g, () => String(now.unix()))
  result = result.replace(/\[uuid\]/g, () => uuid)
  result = result.replace(/\[hash:(\d+)\]/g, (_, n) => fileHash.slice(0, Math.min(64, parseInt(n, 10))))
  result = result.replace(/\[hash\]/g, () => fileHash.slice(0, 6))
  result = result.replace(/\[date:([^\]]+)\]/g, (_, format) => now.format(format))

  // Treat the template output as a clean relative S3 key: no leading slash, no
  // duplicated separators and no accidental trailing folder marker.
  result = result
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
  return result || originalName
}

/**
 * Last visited folder, persisted per account/bucket.
 * @param {string} bucketId
 * @returns {string}
 */
function getLastPrefix(bucketId) {
  if (!bucketId) return ''
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_DIR_KEY) || '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
    const prefix = /** @type {Record<string, unknown>} */ (raw)[bucketId]
    if (typeof prefix !== 'string' || prefix.startsWith('/')) return ''
    return prefix === '' || prefix.endsWith('/') ? prefix : ''
  } catch {
    return ''
  }
}

/**
 * Persist the last visited folder for an account/bucket.
 * @param {string} bucketId
 * @param {string} prefix
 */
function saveLastPrefix(bucketId, prefix) {
  if (!bucketId) return
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_DIR_KEY) || '{}')
    /** @type {Record<string, string>} */
    const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    if (prefix && !prefix.startsWith('/')) {
      map[bucketId] = prefix.endsWith('/') ? prefix : prefix + '/'
    } else {
      delete map[bucketId]
    }
    if (Object.keys(map).length === 0) localStorage.removeItem(LAST_DIR_KEY)
    else localStorage.setItem(LAST_DIR_KEY, JSON.stringify(map))
  } catch {
    /* localStorage can be unavailable in private/restricted contexts */
  }
}

/**
 * Escape a value for safe interpolation into HTML text / attribute values.
 * @param {string} value
 * @returns {string}
 */
function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Trigger a browser download for a (pre-signed) URL. @param {string} url */
function triggerDownload(url) {
  const a = document.createElement('a')
  a.href = url
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/**
 * Run async tasks with a bounded concurrency, preserving result order.
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit
 * @returns {Promise<PromiseSettledResult<T>[]>}
 */
async function runWithConcurrency(tasks, limit) {
  const results = /** @type {PromiseSettledResult<T>[]} */ (new Array(tasks.length))
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, tasks.length))
  const worker = async () => {
    while (nextIndex < tasks.length) {
      const i = nextIndex++
      try {
        results[i] = { status: 'fulfilled', value: await tasks[i]() }
      } catch (e) {
        results[i] = { status: 'rejected', reason: e }
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, worker))
  return results
}

export {
  $,
  formatDate,
  extractFileName,
  getFileType,
  getErrorMessage,
  getErrorText,
  getFileIconSvg,
  getExtension,
  getBaseName,
  getMimeType,
  getUploadContentType,
  encodeS3Key,
  computeFileHash,
  applyFilenameTemplate,
  escapeHtml,
  triggerDownload,
  runWithConcurrency,
  getLastPrefix,
  saveLastPrefix,
}
