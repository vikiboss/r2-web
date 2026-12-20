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
  /** @type {Array<{ key: string; size?: number; lastModified?: number }>} */
  #items = []
  #index = -1

  /** @param {R2Client} r2 @param {UIManager} ui */
  constructor(r2, ui) {
    this.#r2 = r2
    this.#ui = ui
    const dialog = /** @type {HTMLDialogElement} */ ($('#preview-dialog'))
    dialog.addEventListener('close', () => {
      this.#previewToken++
      this.#stopMedia()
      // Do not keep the full-resolution preview image/text in a closed dialog:
      // retaining decoded images there was a significant memory leak.
      dialog.querySelectorAll('img').forEach((img) => img.removeAttribute('src'))
      $('#preview-body').replaceChildren()
      $('#preview-footer').replaceChildren()
      this.#currentKey = ''
      this.#currentText = ''
      this.#currentUrl = ''
      this.#items = []
      this.#index = -1
      this.#updateNavigation()
    })

    // A mouse click must not leave focus on the arrow: focus-within would keep
    // the arrows visible even after the pointer leaves the image. Move focus
    // to the dialog panel instead so arrow-key navigation keeps working.
    const focusPreviewPanel = () => {
      const panel = /** @type {HTMLElement | null} */ (dialog.querySelector('.dialog-panel'))
      panel?.focus({ preventScroll: true })
    }
    $('#preview-prev').addEventListener('click', (event) => {
      void this.prev()
      if (event.detail > 0) focusPreviewPanel()
    })
    $('#preview-next').addEventListener('click', (event) => {
      void this.next()
      if (event.detail > 0) focusPreviewPanel()
    })

    dialog.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      if (this.#items.length < 2) return
      const target = event.target
      if (
        target instanceof Element &&
        target.closest('input, textarea, select, audio, video, [contenteditable="true"]')
      ) {
        return
      }
      event.preventDefault()
      if (event.key === 'ArrowLeft') void this.prev()
      else void this.next()
    })
  }

  #stopMedia() {
    const dialog = /** @type {HTMLDialogElement} */ ($('#preview-dialog'))
    dialog.querySelectorAll('video, audio').forEach((el) => {
      const media = /** @type {HTMLMediaElement} */ (el)
      media.pause()
      media.removeAttribute('src')
      media.load()
    })
  }

  #updateNavigation() {
    const nav = $('#preview-nav')
    if (!nav) return
    const multiple = this.#items.length > 1 && this.#index >= 0
    nav.hidden = !multiple
    const counter = $('#preview-counter')
    if (counter) counter.textContent = multiple ? `${this.#index + 1} / ${this.#items.length}` : ''
  }

  async next() {
    await this.#step(1)
  }

  async prev() {
    await this.#step(-1)
  }

  /** @param {number} direction */
  async #step(direction) {
    if (this.#items.length < 2 || this.#index < 0) return
    const nextIndex = (this.#index + direction + this.#items.length) % this.#items.length
    this.#index = nextIndex
    await this.preview(this.#items[nextIndex], this.#items)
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

  /**
   * @param {{key: string, size?: number, lastModified?: number}} item
   * @param {Array<{key: string, size?: number, lastModified?: number}>} [items]
   */
  async preview(item, items = []) {
    const key = item.key
    let collection = items.length > 0 ? [...items] : [item]
    let index = collection.findIndex((entry) => entry.key === key)
    if (index < 0) {
      collection = [item]
      index = 0
    }
    this.#items = collection
    this.#index = index
    this.#updateNavigation()
    const token = ++this.#previewToken
    this.#currentKey = key
    this.#currentText = ''
    this.#currentUrl = ''
    const dialog = /** @type {HTMLDialogElement} */ ($('#preview-dialog'))
    const body = $('#preview-body')
    const footer = $('#preview-footer')
    const filename = $('#preview-filename')
    const copyBtn = /** @type {HTMLElement} */ ($('#preview-copy'))
    const copyTextBtn = /** @type {HTMLElement} */ ($('#preview-copy-text'))

    filename.textContent = extractFileName(key)
    this.#stopMedia()
    body.replaceChildren()
    this.#showMessage(t('previewLoading'))
    footer.replaceChildren()
    footer.classList.remove('bordered')
    // The copy-link action is available for every object, including types that
    // cannot be previewed. It only hides if no URL can be generated.
    copyBtn.dataset.tooltip = t('copyLink')
    copyBtn.hidden = false
    copyTextBtn.hidden = true
    if (!dialog.open) dialog.showModal()

    try {
      const url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
      if (token !== this.#previewToken) return
      this.#currentUrl = url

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
        body.replaceChildren()
        const img = document.createElement('img')
        img.decoding = 'async'
        img.addEventListener(
          'error',
          () => {
            if (token !== this.#previewToken) return
            this.#showMessage(t('previewImageFailed'), true)
          },
          { once: true },
        )
        img.src = url
        img.alt = extractFileName(key)
        body.appendChild(img)
      } else if (VIDEO_RE.test(key)) {
        body.replaceChildren()
        const video = document.createElement('video')
        video.src = url
        video.controls = true
        video.playsInline = true
        video.preload = 'metadata'
        body.appendChild(video)
      } else if (AUDIO_RE.test(key)) {
        body.replaceChildren()
        const audio = document.createElement('audio')
        audio.src = url
        audio.controls = true
        audio.preload = 'metadata'
        body.appendChild(audio)
      } else if (TEXT_RE.test(key)) {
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
      if (!this.#currentUrl) copyBtn.hidden = true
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
    let url = this.#currentUrl
    const key = this.#currentKey
    if (!url && key) {
      // The button stays visible while a preview is loading; resolve the URL on
      // demand instead of silently doing nothing.
      try {
        url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
        if (key === this.#currentKey) this.#currentUrl = url
      } catch (/** @type {any} */ err) {
        this.#ui.toast(getErrorText(err), 'error')
        $('#preview-copy').hidden = true
        return
      }
    }
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      this.#ui.toast(t('linkCopied'), 'success')
    } catch {
      await this.#ui.prompt(t('copyLink'), t('copyUrl'), url)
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
