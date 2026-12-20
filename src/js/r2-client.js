import { AwsClient } from 'aws4fetch'
import { PAGE_SIZE, PRESIGNED_URL_CACHE_TTL, PRESIGNED_URL_CACHE_MAX } from './constants.js'
import { encodeS3Key } from './utils.js'
import { ConfigManager } from './config-manager.js'

/** @typedef {{ key: string; isFolder: boolean; size?: number; lastModified?: string }} FileItem */

const HTTP_ERRORS = {
  401: 'HTTP_401',
  403: 'HTTP_403',
  404: 'HTTP_404',
}

/** @param {Response} res @returns {Error} */
function responseError(res) {
  const code = HTTP_ERRORS[/** @type {keyof typeof HTTP_ERRORS} */ (res.status)]
  return new Error(code ?? `HTTP ${res.status}`)
}

/** @param {string} text @returns {Document} */
function parseXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (doc.querySelector('parsererror')) throw new Error('Invalid XML response from R2')
  return doc
}

/** @param {Document} doc @returns {string} */
function xmlErrorMessage(doc) {
  return doc.querySelector('Error > Message')?.textContent?.trim() ?? ''
}

class R2Client {
  /** @type {AwsClient | null} */
  #client = null
  /** @type {ConfigManager | null} */
  #config = null
  /** @type {Map<string, { url: string; expiresAt: number }>} */
  #presignedUrlCache = new Map()

  /** @param {ConfigManager} configManager */
  init(configManager) {
    if (!configManager.isValid()) throw new Error('AUTH_FAILED')
    this.#config = configManager
    const cfg = configManager.get()
    this.#client = new AwsClient({
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      service: 's3',
      region: 'auto',
      // aws4fetch otherwise retries failed requests 10 times with exponential
      // backoff (~50s), leaving the UI stuck on a skeleton before showing an error.
      retries: 2,
    })
    // A new account/bucket invalidates every previously signed URL.
    this.#presignedUrlCache.clear()
  }

  /** @returns {AwsClient} */
  #aws() {
    if (!this.#client) throw new Error('AUTH_FAILED')
    return this.#client
  }

  /** @returns {ConfigManager} */
  #cfg() {
    if (!this.#config) throw new Error('AUTH_FAILED')
    return this.#config
  }

  /** @param {string} [prefix] @param {string} [continuationToken] */
  async listObjects(prefix = '', continuationToken = '') {
    const url = new URL(this.#cfg().getBucketUrl())
    url.searchParams.set('list-type', '2')
    url.searchParams.set('delimiter', '/')
    url.searchParams.set('max-keys', String(PAGE_SIZE))
    if (prefix) url.searchParams.set('prefix', prefix)
    if (continuationToken) url.searchParams.set('continuation-token', continuationToken)

    const res = await this.#aws().fetch(url.toString())
    if (!res.ok) throw responseError(res)

    const doc = parseXml(await res.text())
    if (doc.querySelector('Error')) throw new Error(xmlErrorMessage(doc) || 'List objects failed')

    /** @type {FileItem[]} */
    const folders = [...doc.querySelectorAll('CommonPrefixes > Prefix')].map((el) => ({
      key: el.textContent ?? '',
      isFolder: true,
    }))

    /** @type {FileItem[]} */
    const files = [...doc.querySelectorAll('Contents')]
      .map((el) => ({
        key: el.querySelector('Key')?.textContent ?? '',
        size: parseInt(el.querySelector('Size')?.textContent ?? '0', 10),
        lastModified: el.querySelector('LastModified')?.textContent ?? '',
        isFolder: false,
      }))
      .filter((f) => f.key !== prefix && f.key !== '')

    const isTruncated = doc.querySelector('IsTruncated')?.textContent === 'true'
    const nextToken = doc.querySelector('NextContinuationToken')?.textContent || ''

    return { folders, files, isTruncated, nextToken }
  }

  /**
   * Check whether an object exists without issuing a noisy HEAD request.
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  async fileExists(key) {
    const url = new URL(this.#cfg().getBucketUrl())
    url.searchParams.set('list-type', '2')
    url.searchParams.set('max-keys', '1')
    url.searchParams.set('prefix', key)
    const res = await this.#aws().fetch(url.toString())
    if (!res.ok) throw responseError(res)
    const doc = parseXml(await res.text())
    if (doc.querySelector('Error')) throw new Error(xmlErrorMessage(doc) || 'List objects failed')
    return [...doc.querySelectorAll('Contents > Key')].some((el) => el.textContent === key)
  }

  /**
   * Check whether anything exists under a folder prefix.
   * @param {string} prefix
   * @returns {Promise<boolean>}
   */
  async prefixExists(prefix) {
    if (!prefix) return true
    const url = new URL(this.#cfg().getBucketUrl())
    url.searchParams.set('list-type', '2')
    url.searchParams.set('max-keys', '1')
    url.searchParams.set('prefix', prefix)
    const res = await this.#aws().fetch(url.toString())
    if (!res.ok) throw responseError(res)
    const doc = parseXml(await res.text())
    if (doc.querySelector('Error')) throw new Error(xmlErrorMessage(doc) || 'List objects failed')
    return Boolean(doc.querySelector('Contents > Key') ?? doc.querySelector('CommonPrefixes > Prefix'))
  }

  /** @param {string} key @param {string} contentType @param {Blob} body */
  async putObjectSigned(key, contentType, body) {
    const url = `${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`
    const req = await this.#aws().sign(url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body,
    })
    return { url: req.url, headers: Object.fromEntries(req.headers.entries()) }
  }

  /** @param {string} key @param {string} contentType */
  async createMultipartUpload(key, contentType) {
    const url = new URL(`${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`)
    url.searchParams.set('uploads', '')
    const res = await this.#aws().fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': contentType },
    })
    if (!res.ok) throw responseError(res)

    const doc = parseXml(await res.text())
    const uploadId = doc.querySelector('UploadId')?.textContent
    if (!uploadId) throw new Error(xmlErrorMessage(doc) || 'R2 did not return a multipart upload ID')
    return uploadId
  }

  /** @param {string} key @param {string} uploadId @param {number} partNumber @param {Blob} body */
  async uploadPartSigned(key, uploadId, partNumber, body) {
    const url = new URL(`${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`)
    url.searchParams.set('partNumber', String(partNumber))
    url.searchParams.set('uploadId', uploadId)
    const req = await this.#aws().sign(url.toString(), {
      method: 'PUT',
      body,
    })
    return { url: req.url, headers: Object.fromEntries(req.headers.entries()) }
  }

  /** @param {string} key @param {string} uploadId @param {{ partNumber: number; etag: string }[]} parts */
  async completeMultipartUpload(key, uploadId, parts) {
    const url = new URL(`${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`)
    url.searchParams.set('uploadId', uploadId)
    const body = `<CompleteMultipartUpload>${parts
      .map(
        ({ partNumber, etag }) =>
          `<Part><PartNumber>${partNumber}</PartNumber><ETag>${etag
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')}</ETag></Part>`,
      )
      .join('')}</CompleteMultipartUpload>`
    const res = await this.#aws().fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml' },
      body,
    })
    const text = await res.text()
    const doc = parseXml(text)
    if (!res.ok) throw responseError(res)
    // S3-compatible services can return HTTP 200 with an <Error> document.
    if (doc.querySelector('Error')) throw new Error(xmlErrorMessage(doc) || 'Multipart upload completion failed')
  }

  /** @param {string} key @param {string} uploadId */
  async abortMultipartUpload(key, uploadId) {
    const url = new URL(`${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`)
    url.searchParams.set('uploadId', uploadId)
    const res = await this.#aws().fetch(url.toString(), { method: 'DELETE' })
    if (!res.ok && res.status !== 404) throw responseError(res)
  }

  /**
   * @param {string} [keyMarker]
   * @param {string} [uploadIdMarker]
   */
  async listMultipartUploads(keyMarker = '', uploadIdMarker = '') {
    const url = new URL(this.#cfg().getBucketUrl())
    url.searchParams.set('uploads', '')
    url.searchParams.set('max-uploads', '1000')
    if (keyMarker) url.searchParams.set('key-marker', keyMarker)
    if (uploadIdMarker) url.searchParams.set('upload-id-marker', uploadIdMarker)

    const res = await this.#aws().fetch(url.toString())
    if (!res.ok) throw responseError(res)

    const doc = parseXml(await res.text())
    if (doc.querySelector('Error')) throw new Error(xmlErrorMessage(doc) || 'List multipart uploads failed')
    const uploads = [...doc.querySelectorAll('Upload')]
      .map((item) => ({
        key: item.querySelector('Key')?.textContent ?? '',
        uploadId: item.querySelector('UploadId')?.textContent ?? '',
      }))
      .filter((item) => item.key && item.uploadId)

    return {
      uploads,
      isTruncated: doc.querySelector('IsTruncated')?.textContent === 'true',
      nextKeyMarker: doc.querySelector('NextKeyMarker')?.textContent ?? '',
      nextUploadIdMarker: doc.querySelector('NextUploadIdMarker')?.textContent ?? '',
    }
  }

  async abortAllMultipartUploads() {
    /** @type {{ key: string; uploadId: string }[]} */
    const uploads = []
    let keyMarker = ''
    let uploadIdMarker = ''

    while (true) {
      const page = await this.listMultipartUploads(keyMarker, uploadIdMarker)
      uploads.push(...page.uploads)
      if (!page.isTruncated) break
      if (page.nextKeyMarker === keyMarker && page.nextUploadIdMarker === uploadIdMarker) {
        throw new Error('R2 returned invalid multipart upload pagination markers')
      }
      keyMarker = page.nextKeyMarker
      uploadIdMarker = page.nextUploadIdMarker
    }

    let nextIndex = 0
    let succeeded = 0
    let failed = 0
    const worker = async () => {
      while (nextIndex < uploads.length) {
        const upload = uploads[nextIndex++]
        let cleaned = false
        for (let attempt = 0; attempt < 3 && !cleaned; attempt++) {
          try {
            await this.abortMultipartUpload(upload.key, upload.uploadId)
            cleaned = true
          } catch {
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt))
          }
        }
        if (cleaned) succeeded++
        else failed++
      }
    }
    await Promise.all(Array.from({ length: Math.min(5, uploads.length) }, worker))
    return { total: uploads.length, succeeded, failed }
  }

  /** @param {string} key */
  async getObject(key) {
    const url = `${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`
    const res = await this.#aws().fetch(url)
    if (!res.ok) throw responseError(res)
    return res
  }

  /**
   * Reuse signed URLs per object key for an hour. Re-signing on every render
   * produced a different URL each time, defeating the browser's image cache.
   * The optional `version` (e.g. lastModified) makes the cache bust when the
   * object itself changes, without invalidating unchanged thumbnails.
   * @param {string} key
   * @param {string} [version]
   */
  async getPresignedUrl(key, version = '') {
    const cacheKey = version ? `${key}\0${version}` : key
    const cached = this.#presignedUrlCache.get(cacheKey)
    if (cached) {
      if (cached.expiresAt > Date.now()) {
        // Refresh insertion order so the Map behaves as an LRU cache.
        this.#presignedUrlCache.delete(cacheKey)
        this.#presignedUrlCache.set(cacheKey, cached)
        return cached.url
      }
      this.#presignedUrlCache.delete(cacheKey)
    }

    const url = new URL(`${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`)
    if (version) url.searchParams.set('v', version)
    const signed = await this.#aws().sign(url.toString(), {
      method: 'GET',
      aws: { signQuery: true },
    })
    this.#presignedUrlCache.set(cacheKey, {
      url: signed.url,
      expiresAt: Date.now() + PRESIGNED_URL_CACHE_TTL,
    })
    if (this.#presignedUrlCache.size > PRESIGNED_URL_CACHE_MAX) {
      const oldestKey = this.#presignedUrlCache.keys().next().value
      if (oldestKey !== undefined) this.#presignedUrlCache.delete(oldestKey)
    }
    return signed.url
  }

  /** @param {string} key @param {string} filename */
  async getDownloadUrl(key, filename) {
    const base = `${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`
    const url = new URL(base)
    // `filename*` keeps non-ASCII names intact; the ASCII fallback keeps older
    // clients happy and never breaks the header quoting.
    const asciiName = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || 'download'
    const encodedName = encodeURIComponent(filename).replace(/['()*]/g, (c) => {
      return '%' + c.charCodeAt(0).toString(16).toUpperCase()
    })
    url.searchParams.set(
      'response-content-disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    )
    const signed = await this.#aws().sign(url.toString(), {
      method: 'GET',
      aws: { signQuery: true },
    })
    return signed.url
  }

  /** Stable identifier for the current account + bucket, used by client caches. */
  getBucketId() {
    const cfg = this.#cfg().get()
    return `${cfg.accountId}/${cfg.bucket}`
  }

  /** @param {string} key */
  getPublicUrl(key) {
    const cfg = this.#cfg().get()
    if (cfg.customDomain && cfg.bucketAccess !== 'private') {
      return `${cfg.customDomain}/${encodeS3Key(key)}`
    }
    return null
  }

  /** @param {string} key */
  async headObject(key) {
    const url = `${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`
    const res = await this.#aws().fetch(url, { method: 'HEAD' })
    if (!res.ok) throw responseError(res)
    return {
      contentType: res.headers.get('content-type'),
      contentLength: parseInt(res.headers.get('content-length') || '0', 10),
      lastModified: res.headers.get('last-modified'),
      etag: res.headers.get('etag'),
    }
  }

  /** @param {string} key */
  async deleteObject(key) {
    const url = `${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`
    const res = await this.#aws().fetch(url, { method: 'DELETE' })
    if (!res.ok) throw responseError(res)
  }

  /** @param {string} src @param {string} dest */
  async copyObject(src, dest) {
    const cfg = this.#cfg().get()
    const url = `${this.#cfg().getBucketUrl()}/${encodeS3Key(dest)}`
    const res = await this.#aws().fetch(url, {
      method: 'PUT',
      headers: {
        'x-amz-copy-source': `/${cfg.bucket}/${encodeS3Key(src)}`,
      },
    })
    if (!res.ok) throw responseError(res)
    // CopyObject can report failure inside a 200 response.
    const text = await res.text()
    if (/<Error[\s>]/i.test(text)) {
      const doc = parseXml(text)
      throw new Error(xmlErrorMessage(doc) || 'Copy object failed')
    }
  }

  /** @param {string} key @param {string} contentType */
  async updateContentType(key, contentType) {
    const cfg = this.#cfg().get()
    const url = `${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`
    const res = await this.#aws().fetch(url, {
      method: 'PUT',
      headers: {
        'x-amz-copy-source': `/${cfg.bucket}/${encodeS3Key(key)}`,
        'x-amz-metadata-directive': 'REPLACE',
        'Content-Type': contentType,
      },
    })
    if (!res.ok) throw responseError(res)
    const text = await res.text()
    if (/<Error[\s>]/i.test(text)) {
      const doc = parseXml(text)
      throw new Error(xmlErrorMessage(doc) || 'Update content type failed')
    }
  }

  /** @param {string} prefix */
  async createFolder(prefix) {
    const key = prefix.endsWith('/') ? prefix : prefix + '/'
    const url = `${this.#cfg().getBucketUrl()}/${encodeS3Key(key)}`
    const res = await this.#aws().fetch(url, {
      method: 'PUT',
      body: '',
    })
    if (!res.ok) throw responseError(res)
  }
}

export { R2Client }
