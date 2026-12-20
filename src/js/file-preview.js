import { filesize } from 'filesize'
import { AUDIO_RE, IMAGE_RE, TEXT_RE, VIDEO_RE } from './constants.js'
import { t } from './i18n.js'
import { R2Client } from './r2-client.js'
import { UIManager } from './ui-manager.js'
import { $, formatDate, getErrorText, extractFileName, getMimeType, triggerDownload } from './utils.js'

const TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024 // 2 MiB

class FilePreview {
  /** @type {R2Client} */
  #r2
  /** @type {UIManager} */
  #ui
  #previewToken = 0
  #currentKey = ''
  #currentText = ''
  #currentUrl = ''
  /** @type {HTMLImageElement | null} */
  #currentImage = null
  #currentImageLoaded = false

  /** @param {R2Client} r2 @param {UIManager} ui */
  constructor(r2, ui) {
    this.#r2 = r2
    this.#ui = ui
    const dialog = /** @type {HTMLDialogElement} */ ($('#preview-dialog'))
    dialog.addEventListener('close', () => {
      this.#previewToken++
      dialog.querySelectorAll('video, audio').forEach((el) => {
        const media = /** @type {HTMLMediaElement} */ (el)
        media.pause()
        media.removeAttribute('src')
        media.load()
      })
      // Do not keep the full-resolution preview image/text in a closed dialog:
      // retaining decoded images there was a significant memory leak.
      dialog.querySelectorAll('img').forEach((img) => img.removeAttribute('src'))
      $('#preview-body').replaceChildren()
      $('#preview-footer').replaceChildren()
      this.#currentKey = ''
      this.#currentText = ''
      this.#currentUrl = ''
      this.#currentImage = null
      this.#currentImageLoaded = false
    })
  }

  get currentKey() {
    return this.#currentKey
  }

  /** @param {string} message @param {boolean} [isError] */
  #showMessage(message, isError = false) {
    const body = $('#preview-body')
    const p = document.createElement('p')
    p.className = 'preview-message' + (isError ? ' error' : '')
    p.textContent = message
    body.replaceChildren(p)
  }

  /** @param {string} label @param {string} value */
  #metaSpan(label, value) {
    const span = document.createElement('span')
    span.textContent = `${label}: ${value}`
    return span
  }

  /** @param {{key: string, size?: number, lastModified?: number}} item */
  async preview(item) {
    const key = item.key
    const token = ++this.#previewToken
    this.#currentKey = key
    this.#currentText = ''
    this.#currentUrl = ''
    this.#currentImage = null
    this.#currentImageLoaded = false
    const dialog = /** @type {HTMLDialogElement} */ ($('#preview-dialog'))
    const body = $('#preview-body')
    const footer = $('#preview-footer')
    const filename = $('#preview-filename')
    const copyBtn = /** @type {HTMLElement} */ ($('#preview-copy'))
    const copyTextBtn = /** @type {HTMLElement} */ ($('#preview-copy-text'))
    const copyImageBtn = /** @type {HTMLElement} */ ($('#preview-copy-image'))

    filename.textContent = extractFileName(key)
    body.replaceChildren()
    this.#showMessage(t('previewLoading'))
    footer.replaceChildren()
    footer.classList.remove('bordered')
    copyBtn.hidden = true
    copyTextBtn.hidden = true
    copyImageBtn.hidden = true
    if (!dialog.open) dialog.showModal()

    try {
      let head = null
      try {
        head = await this.#r2.headObject(key)
      } catch {}
      if (token !== this.#previewToken) return

      const contentType = head?.contentType || getMimeType(key)
      const contentLength = Number(head?.contentLength) || item.size || 0
      const lastModified = head?.lastModified
        ? new Date(head.lastModified)
        : item.lastModified
          ? new Date(item.lastModified)
          : undefined

      footer.classList.add('bordered')
      footer.replaceChildren(
        this.#metaSpan(t('size'), filesize(contentLength)),
        this.#metaSpan(t('contentType'), contentType || t('unknownType')),
      )
      if (lastModified && !Number.isNaN(lastModified.getTime())) {
        footer.appendChild(this.#metaSpan(t('lastModified'), formatDate(lastModified)))
      }

      if (IMAGE_RE.test(key)) {
        const url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
        if (token !== this.#previewToken) return
        this.#currentUrl = url
        body.replaceChildren()
        const img = document.createElement('img')
        this.#currentImage = img
        img.decoding = 'async'
        img.addEventListener(
          'load',
          () => {
            if (this.#currentImage === img) this.#currentImageLoaded = true
          },
          { once: true },
        )
        img.addEventListener(
          'error',
          () => {
            if (this.#currentImage !== img) return
            this.#currentImageLoaded = false
            this.#showMessage(t('previewImageFailed'), true)
          },
          { once: true },
        )
        img.src = url
        img.alt = extractFileName(key)
        body.appendChild(img)
        copyImageBtn.dataset.tooltip = t('copyImage')
        copyImageBtn.hidden = false
        copyBtn.dataset.tooltip = t('copyLink')
        copyBtn.hidden = false
      } else if (VIDEO_RE.test(key)) {
        const url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
        if (token !== this.#previewToken) return
        this.#currentUrl = url
        body.replaceChildren()
        const video = document.createElement('video')
        video.src = url
        video.controls = true
        video.playsInline = true
        video.preload = 'metadata'
        body.appendChild(video)
        copyBtn.dataset.tooltip = t('copyLink')
        copyBtn.hidden = false
      } else if (AUDIO_RE.test(key)) {
        const url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
        if (token !== this.#previewToken) return
        this.#currentUrl = url
        body.replaceChildren()
        const audio = document.createElement('audio')
        audio.src = url
        audio.controls = true
        audio.preload = 'metadata'
        body.appendChild(audio)
        copyBtn.dataset.tooltip = t('copyLink')
        copyBtn.hidden = false
      } else if (TEXT_RE.test(key)) {
        const url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
        if (token !== this.#previewToken) return
        this.#currentUrl = url
        copyBtn.dataset.tooltip = t('copyLink')
        copyBtn.hidden = false

        if (contentLength > TEXT_PREVIEW_LIMIT) {
          this.#showMessage(t('previewTooLarge', { size: filesize(TEXT_PREVIEW_LIMIT, { standard: 'iec' }) }))
          return
        }

        const res = await this.#r2.getObject(key)
        if (token !== this.#previewToken) return
        const headerLength = Number(res.headers.get('content-length') || 0)
        if (headerLength > TEXT_PREVIEW_LIMIT) {
          this.#showMessage(t('previewTooLarge', { size: filesize(TEXT_PREVIEW_LIMIT, { standard: 'iec' }) }))
          return
        }
        const text = await res.text()
        if (token !== this.#previewToken) return
        if (text.length > TEXT_PREVIEW_LIMIT * 1.5) {
          this.#showMessage(t('previewTooLarge', { size: filesize(TEXT_PREVIEW_LIMIT, { standard: 'iec' }) }))
          return
        }
        this.#currentText = text
        body.replaceChildren()
        const pre = document.createElement('pre')
        pre.textContent = text
        body.appendChild(pre)
        copyTextBtn.dataset.tooltip = t('copyText')
        copyTextBtn.hidden = false
      } else {
        this.#showMessage(t('previewNotAvailable'))
      }
    } catch (/** @type {any} */ err) {
      if (token !== this.#previewToken) return
      this.#showMessage(getErrorText(err), true)
    }
  }

  async downloadCurrent() {
    if (!this.#currentKey) return
    try {
      const filename = extractFileName(this.#currentKey)
      const url = await this.#r2.getDownloadUrl(this.#currentKey, filename)
      triggerDownload(url)
    } catch (/** @type {any} */ err) {
      this.#ui.toast(getErrorText(err), 'error')
    }
  }

  async copyCurrentLink() {
    if (!this.#currentUrl) return
    try {
      await navigator.clipboard.writeText(this.#currentUrl)
      this.#ui.toast(t('linkCopied'), 'success')
    } catch {
      await this.#ui.prompt(t('copyLink'), t('copyUrl'), this.#currentUrl)
    }
  }

  /** @param {HTMLImageElement} img @returns {Promise<Blob>} */
  #imageToPng(img) {
    return new Promise((resolve, reject) => {
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const context = canvas.getContext('2d')
      if (!context || !canvas.width || !canvas.height) {
        reject(new Error('Image is not ready'))
        return
      }
      try {
        context.drawImage(img, 0, 0)
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Failed to convert image'))), 'image/png')
      } catch (err) {
        reject(err)
      }
    })
  }

  /** @param {string} key @returns {Promise<Blob>} */
  async #fetchImageAsPng(key) {
    const url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to fetch image: ${res.status}`)
    const blob = await res.blob()
    const objectUrl = URL.createObjectURL(blob)
    try {
      const img = new Image()
      await new Promise((resolve, reject) => {
        img.addEventListener('load', resolve, { once: true })
        img.addEventListener('error', reject, { once: true })
        img.src = objectUrl
      })
      return await this.#imageToPng(img)
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }

  async copyCurrentImage() {
    const key = this.#currentKey
    const image = this.#currentImage
    if (!key || !image) return
    if (!navigator.clipboard?.write) {
      this.#ui.toast(t('copyImageNotSupported'), 'error')
      return
    }
    try {
      let pngBlob
      if (this.#currentImageLoaded) {
        try {
          pngBlob = await this.#imageToPng(image)
        } catch {
          pngBlob = await this.#fetchImageAsPng(key)
        }
      } else {
        pngBlob = await this.#fetchImageAsPng(key)
      }
      if (key !== this.#currentKey) return
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
      this.#ui.toast(t('copyImageSuccess'), 'success')
    } catch {
      this.#ui.toast(t('copyImageFailed'), 'error')
    }
  }

  async copyCurrentText() {
    const text = this.#currentText
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      this.#ui.toast(t('copyTextSuccess'), 'success')
    } catch {
      await this.#ui.prompt(t('copyTextTitle'), t('copyTextLabel'), text)
    }
  }
}

export { FilePreview }
