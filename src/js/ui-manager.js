import { IMAGE_RE, VIDEO_RE, AUDIO_RE, TOAST_DURATION, THEME_KEY } from './constants.js'
import { t } from './i18n.js'
import { $, extractFileName } from './utils.js'

class UIManager {
  /** @type {Promise<unknown>} */
  #modalChain = Promise.resolve()

  /**
   * Serialize modal dialogs so two concurrent actions can never call
   * showModal() on the same dialog (or stack modal dialogs unexpectedly).
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  #enqueueModal(task) {
    const run = this.#modalChain.then(task, task)
    this.#modalChain = run.catch(() => {})
    return run
  }

  initTheme() {
    const storedTheme = localStorage.getItem(THEME_KEY)
    const saved = storedTheme === 'light' || storedTheme === 'dark' || storedTheme === 'auto' ? storedTheme : 'auto'

    if (saved === 'auto') {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
      document.documentElement.setAttribute('data-theme', prefersDark ? 'dark' : 'light')
    } else {
      document.documentElement.setAttribute('data-theme', saved)
    }

    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
      if ((localStorage.getItem(THEME_KEY) || 'auto') === 'auto') {
        const apply = () => {
          document.documentElement.setAttribute('data-theme', e.matches ? 'dark' : 'light')
        }
        if (document.startViewTransition) {
          document.startViewTransition(apply)
        } else {
          apply()
        }
      }
    })
  }

  toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme')
    const next = current === 'dark' ? 'light' : 'dark'
    const apply = () => {
      document.documentElement.setAttribute('data-theme', next)
      localStorage.setItem(THEME_KEY, next)
    }
    if (document.startViewTransition) {
      document.startViewTransition(apply)
    } else {
      apply()
    }
  }

  /** @param {string} theme - 'light' | 'dark' | 'auto' */
  setTheme(theme) {
    if (theme !== 'light' && theme !== 'dark' && theme !== 'auto') theme = 'auto'
    let effectiveTheme = theme

    if (theme === 'auto') {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
      effectiveTheme = prefersDark ? 'dark' : 'light'
      localStorage.setItem(THEME_KEY, 'auto')
    } else {
      localStorage.setItem(THEME_KEY, theme)
    }

    const apply = () => {
      document.documentElement.setAttribute('data-theme', effectiveTheme)
    }

    if (document.startViewTransition) {
      document.startViewTransition(apply)
    } else {
      apply()
    }
  }

  /**
   * @param {string} message
   * @param {'info' | 'success' | 'error'} [type]
   * @param {{ duration?: number }} [options] - duration in ms; 0 keeps the toast until it is dismissed or updated
   * @returns {{ dismiss: () => void, update: (message: string, type?: 'info' | 'success' | 'error') => void }}
   */
  toast(message, type = 'info', options = {}) {
    const icons = {
      success:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
      error:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
      info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    }

    const openDialogs = document.querySelectorAll('dialog[open]')
    const openDialog = /** @type {HTMLDialogElement | undefined} */ (openDialogs[openDialogs.length - 1])

    let container
    if (openDialog) {
      container = openDialog.querySelector('.toast-container-dialog')
      if (!container) {
        container = document.createElement('div')
        container.className = 'toast-container-dialog'
        container.style.cssText =
          'position:fixed;bottom:16px;right:16px;display:flex;flex-direction:column;gap:8px;z-index:2147483647;pointer-events:none;'
        openDialog.appendChild(container)
      }
    } else {
      container = $('#toast-container')
    }

    const el = document.createElement('div')
    el.className = `toast ${type}`
    const iconSpan = document.createElement('span')
    iconSpan.className = 'toast-icon'
    iconSpan.innerHTML = icons[type]
    const msgSpan = document.createElement('span')
    msgSpan.textContent = message
    el.appendChild(iconSpan)
    el.appendChild(msgSpan)

    container.appendChild(el)
    const autoDuration = (/** @type {string} */ text) => (text.length > 80 ? TOAST_DURATION * 2 : TOAST_DURATION)
    let currentType = type
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let removalTimer
    let dismissed = false
    let removalToken = 0

    const removeEl = (/** @type {number} */ token) => {
      if (token !== removalToken || !dismissed) return
      removalToken++
      el.remove()
      if (container.classList.contains('toast-container-dialog') && !container.children.length) {
        container.remove()
      }
    }
    const scheduleDismiss = (/** @type {number} */ duration) => {
      if (timer !== undefined) clearTimeout(timer)
      timer = duration > 0 ? setTimeout(dismiss, duration) : undefined
    }

    const dismiss = () => {
      if (dismissed) return
      dismissed = true
      if (timer !== undefined) clearTimeout(timer)
      if (removalTimer !== undefined) clearTimeout(removalTimer)
      const token = ++removalToken
      el.classList.add('removing')
      el.addEventListener('animationend', () => removeEl(token), { once: true })
      // Fallback in case animations are disabled or animationend never fires.
      removalTimer = setTimeout(() => removeEl(token), 500)
    }
    const update = (
      /** @type {string} */ nextMessage,
      /** @type {'info' | 'success' | 'error'} */ nextType = currentType,
    ) => {
      if (removalTimer !== undefined) clearTimeout(removalTimer)
      removalTimer = undefined
      removalToken++
      dismissed = false
      el.classList.remove('removing', 'info', 'success', 'error')
      el.classList.add(nextType)
      currentType = nextType
      iconSpan.innerHTML = icons[nextType]
      msgSpan.textContent = nextMessage
      scheduleDismiss(autoDuration(nextMessage))
    }

    scheduleDismiss(options.duration ?? autoDuration(message))
    return { dismiss, update }
  }

  showSkeleton() {
    const skeletonGrid = $('#skeleton-grid')
    const browser = $('#file-browser')
    const view = browser.dataset.view
    const density = browser.dataset.density
    const isMobile = window.innerWidth <= 640

    let count
    if (view === 'list' || isMobile) {
      count = density === 'compact' ? 8 : density === 'loose' ? 5 : 6
    } else {
      const gridMin = density === 'compact' ? 120 : density === 'loose' ? 200 : 160
      const availableWidth = Math.max(browser.clientWidth - 32, 320)
      const cols = Math.max(1, Math.floor(availableWidth / (gridMin + 16)))
      const rows = density === 'compact' ? 2 : 1.5
      count = Math.ceil(cols * rows)
    }

    skeletonGrid.innerHTML = Array(count).fill('<div class="skeleton-card"></div>').join('')
    skeletonGrid.hidden = false
    $('#file-grid').hidden = true
    $('#empty-state').hidden = true
    this.hideErrorState()
  }

  hideSkeleton() {
    $('#skeleton-grid').hidden = true
    $('#file-grid').hidden = false
  }

  showEmptyState() {
    $('#empty-state').hidden = false
    $('#file-grid').hidden = true
    this.hideErrorState()
  }

  hideEmptyState() {
    $('#empty-state').hidden = true
  }

  /** @param {string} message */
  showErrorState(message) {
    const state = $('#error-state')
    if (!state) return
    const messageEl = $('#error-state-message')
    if (messageEl) messageEl.textContent = message
    state.hidden = false
    $('#file-grid').hidden = true
    $('#empty-state').hidden = true
  }

  hideErrorState() {
    const state = $('#error-state')
    if (state) state.hidden = true
  }

  /** @type {HTMLElement | null} */
  #contextMenuReturnFocus = null

  /** @param {number} x @param {number} y @param {string} key @param {boolean} isFolder @param {{size?: number, mod?: number}} [meta] */
  showContextMenu(x, y, key, isFolder, meta = {}) {
    const menu = $('#context-menu')
    this.#contextMenuReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    menu.dataset.key = key
    menu.dataset.isFolder = String(isFolder)
    menu.dataset.size = String(meta.size ?? 0)
    menu.dataset.mod = String(meta.mod ?? 0)

    const previewBtn = $('[data-action="preview"]', menu)
    const downloadBtn = $('[data-action="download"]', menu)
    const shareQrBtn = $('#ctx-share-qr', menu)
    const copyLinkBtn = $('#ctx-copy-link', menu)
    const copyMarkdownBtn = $('#ctx-copy-markdown', menu)
    const copyHtmlBtn = $('#ctx-copy-html', menu)
    const fileSep = $('#ctx-sep-file', menu)
    const editContentTypeBtn = /** @type {HTMLElement} */ ($('#ctx-edit-content-type', menu))
    previewBtn.hidden = isFolder
    downloadBtn.hidden = isFolder
    shareQrBtn.hidden = isFolder
    copyLinkBtn.hidden = isFolder
    const isImage = !isFolder && IMAGE_RE.test(key)
    const isVideo = !isFolder && VIDEO_RE.test(key)
    const isAudio = !isFolder && AUDIO_RE.test(key)
    copyMarkdownBtn.hidden = !isImage
    copyHtmlBtn.hidden = !(isImage || isVideo || isAudio)
    editContentTypeBtn.hidden = isFolder
    fileSep.hidden = isFolder

    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const submenu = $('.context-submenu', menu)
    const trigger = $('.has-submenu', menu)
    if (trigger) {
      trigger.classList.remove('open')
      trigger.setAttribute('aria-expanded', 'false')
      trigger.tabIndex = 0
      trigger.setAttribute('aria-haspopup', 'true')
      trigger.onclick = (/** @type {MouseEvent} */ event) => {
        if (/** @type {HTMLElement} */ (event.target).closest('.context-submenu')) return
        event.stopPropagation()
        const open = !trigger.classList.contains('open')
        trigger.classList.toggle('open', open)
        trigger.setAttribute('aria-expanded', String(open))
        if (open && submenu) {
          const rect = menu.getBoundingClientRect()
          submenu.classList.toggle('flip-left', rect.right + 180 > viewportWidth)
        }
      }
      trigger.onkeydown = (/** @type {KeyboardEvent} */ event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          event.stopPropagation()
          if (trigger instanceof HTMLElement) trigger.click()
        }
      }
    }

    if (menu.matches(':popover-open')) menu.hidePopover()
    menu.style.left = x + 'px'
    menu.style.top = y + 'px'
    menu.showPopover()

    const rect = menu.getBoundingClientRect()
    let left = Math.min(x, viewportWidth - rect.width - 8)
    let top = Math.min(y, viewportHeight - rect.height - 8)
    left = Math.max(8, left)
    top = Math.max(8, top)
    menu.style.left = left + 'px'
    menu.style.top = top + 'px'

    if (submenu) {
      submenu.classList.toggle('flip-left', rect.right + 160 > viewportWidth)
    }

    const firstItem = [...menu.querySelectorAll(':scope > .context-menu-item')].find(
      (el) => !(/** @type {HTMLElement} */ (el).hidden),
    )
    if (firstItem instanceof HTMLElement) firstItem.focus({ preventScroll: true })
  }

  /** @param {boolean} [instant=false] Skip animation for instant close @param {boolean} [restoreFocus=false] */
  hideContextMenu(instant = false, restoreFocus = false) {
    const menu = $('#context-menu')
    try {
      if (instant) {
        menu.classList.add('instant')
        menu.offsetHeight
      }
      const trigger = $('.has-submenu', menu)
      trigger?.classList.remove('open')
      trigger?.setAttribute('aria-expanded', 'false')
      menu.hidePopover()
      if (instant) {
        setTimeout(() => menu.classList.remove('instant'), 0)
      }
    } catch {
      /* already hidden */
    }
    if (restoreFocus && this.#contextMenuReturnFocus?.isConnected) {
      this.#contextMenuReturnFocus.focus({ preventScroll: true })
    }
    this.#contextMenuReturnFocus = null
  }

  /**
   * @param {string} title
   * @param {string} label
   * @param {string} [defaultValue]
   * @param {{ validate?: (v: string) => string | null, hint?: string, preview?: (v: string) => string }} [options]
   * @returns {Promise<string | null>}
   */
  prompt(title, label, defaultValue = '', { validate, hint, preview } = {}) {
    return this.#enqueueModal(
      () =>
        new Promise((resolve) => {
          const dialog = /** @type {HTMLDialogElement} */ ($('#prompt-dialog'))
          const form = $('#prompt-form')
          const input = /** @type {HTMLInputElement} */ ($('#prompt-input'))
          const errorEl = $('#prompt-error')
          const hintEl = $('#prompt-hint')
          const previewEl = $('#prompt-preview')
          $('#prompt-title').textContent = title
          $('#prompt-label').textContent = label
          input.value = defaultValue
          errorEl.textContent = ''
          errorEl.hidden = true
          hintEl.textContent = hint ?? ''
          hintEl.hidden = !hint

          const updatePreview = () => {
            if (!preview) {
              previewEl.hidden = true
              return
            }
            previewEl.textContent = preview(input.value)
            previewEl.hidden = false
          }
          updatePreview()

          /** @type {string | null} */
          let result = null

          /** @returns {boolean} */
          const checkValid = () => {
            if (!validate) return true
            const err = validate(input.value)
            errorEl.textContent = err ?? ''
            errorEl.hidden = !err
            return !err
          }

          const onInput = () => {
            checkValid()
            updatePreview()
          }

          /** @param {Event} e */
          const onSubmit = (e) => {
            e.preventDefault()
            if (!checkValid()) {
              input.focus()
              return
            }
            result = input.value.trim() || null
            dialog.close()
          }

          const onCancel = () => dialog.close()

          /** @param {Event} e */
          const onBackdropClick = (e) => {
            if (e.target === dialog) dialog.close()
          }

          const onClose = () => {
            form.removeEventListener('submit', onSubmit)
            input.removeEventListener('input', onInput)
            $('#prompt-cancel').removeEventListener('click', onCancel)
            dialog.removeEventListener('click', onBackdropClick)
            previewEl.hidden = true
            resolve(result)
          }

          form.addEventListener('submit', onSubmit)
          input.addEventListener('input', onInput)
          $('#prompt-cancel').addEventListener('click', onCancel)
          dialog.addEventListener('click', onBackdropClick)
          dialog.addEventListener('close', onClose, { once: true })
          dialog.showModal()
          input.focus()
          input.select()
        }),
    )
  }

  /** @param {string} title @param {string} message @returns {Promise<boolean>} */
  confirm(title, message) {
    return this.#enqueueModal(
      () =>
        new Promise((resolve) => {
          const dialog = /** @type {HTMLDialogElement} */ ($('#confirm-dialog'))
          const form = $('#confirm-form')
          $('#confirm-title').textContent = title
          $('#confirm-message').textContent = message

          let result = false

          /** @param {Event} e */
          const onSubmit = (e) => {
            e.preventDefault()
            result = true
            dialog.close()
          }

          const onCancel = () => dialog.close()

          /** @param {Event} e */
          const onBackdropClick = (e) => {
            if (e.target === dialog) dialog.close()
          }

          const onClose = () => {
            form.removeEventListener('submit', onSubmit)
            $('#confirm-cancel').removeEventListener('click', onCancel)
            dialog.removeEventListener('click', onBackdropClick)
            resolve(result)
          }

          form.addEventListener('submit', onSubmit)
          $('#confirm-cancel').addEventListener('click', onCancel)
          dialog.addEventListener('click', onBackdropClick)
          dialog.addEventListener('close', onClose, { once: true })
          dialog.showModal()
        }),
    )
  }

  /**
   * Show overwrite confirmation dialog when a file already exists.
   * @param {string} name - Filename to display
   * @param {boolean} [showApplyAll] - Whether to show "Apply to all" buttons (batch upload)
   * @returns {Promise<'overwrite' | 'skip' | 'overwrite-all' | 'skip-all'>}
   */
  confirmOverwrite(name, showApplyAll = false) {
    return this.#enqueueModal(
      () =>
        new Promise((resolve) => {
          const dialog = /** @type {HTMLDialogElement} */ ($('#overwrite-dialog'))
          $('#overwrite-title').textContent = t('overwriteTitle')
          $('#overwrite-message').textContent = t('overwriteMsg', { name })
          $('#overwrite-skip').textContent = t('overwriteSkip')
          $('#overwrite-skip-all').textContent = t('overwriteSkipAll')
          $('#overwrite-ok').textContent = t('overwriteConfirm')
          $('#overwrite-ok-all').textContent = t('overwriteAll')
          $('#overwrite-skip-all').hidden = !showApplyAll
          $('#overwrite-ok-all').hidden = !showApplyAll

          /** @type {'overwrite' | 'skip' | 'overwrite-all' | 'skip-all'} */
          let result = 'skip'

          const onSkip = () => {
            result = 'skip'
            dialog.close()
          }
          const onSkipAll = () => {
            result = 'skip-all'
            dialog.close()
          }
          const onOverwrite = () => {
            result = 'overwrite'
            dialog.close()
          }
          const onOverwriteAll = () => {
            result = 'overwrite-all'
            dialog.close()
          }

          /** @param {Event} e */
          const onBackdropClick = (e) => {
            if (e.target === dialog) dialog.close()
          }

          const onClose = () => {
            $('#overwrite-skip').removeEventListener('click', onSkip)
            $('#overwrite-skip-all').removeEventListener('click', onSkipAll)
            $('#overwrite-ok').removeEventListener('click', onOverwrite)
            $('#overwrite-ok-all').removeEventListener('click', onOverwriteAll)
            dialog.removeEventListener('click', onBackdropClick)
            resolve(result)
          }

          $('#overwrite-skip').addEventListener('click', onSkip)
          $('#overwrite-skip-all').addEventListener('click', onSkipAll)
          $('#overwrite-ok').addEventListener('click', onOverwrite)
          $('#overwrite-ok-all').addEventListener('click', onOverwriteAll)
          dialog.addEventListener('click', onBackdropClick)
          dialog.addEventListener('close', onClose, { once: true })
          dialog.showModal()
        }),
    )
  }

  /** @param {string} shareUrl */
  showShareDialog(shareUrl) {
    return this.#enqueueModal(() => this.#showShareDialog(shareUrl))
  }

  /** @param {string} shareUrl */
  async #showShareDialog(shareUrl) {
    const dialog = /** @type {HTMLDialogElement} */ ($('#share-dialog'))
    const urlInput = /** @type {HTMLInputElement} */ ($('#share-url-input'))
    const qrCanvas = /** @type {HTMLCanvasElement} */ ($('#share-qr-canvas'))

    urlInput.value = shareUrl
    await this.#renderQrCode(qrCanvas, shareUrl)

    const onCopy = async () => {
      try {
        await navigator.clipboard.writeText(shareUrl)
        this.toast(t('shareConfigCopied'), 'success')
      } catch {
        urlInput.select()
      }
    }

    const onClose = () => dialog.close()

    /** @param {Event} e */
    const onBackdropClick = (e) => {
      if (e.target === dialog) dialog.close()
    }

    const onDialogClose = () => {
      $('#copy-share-url-btn').removeEventListener('click', onCopy)
      $('#share-dialog-close').removeEventListener('click', onClose)
      dialog.removeEventListener('click', onBackdropClick)
    }

    $('#copy-share-url-btn').addEventListener('click', onCopy)
    $('#share-dialog-close').addEventListener('click', onClose)
    dialog.addEventListener('click', onBackdropClick)
    dialog.addEventListener('close', onDialogClose, { once: true })

    dialog.showModal()
  }

  /** @param {string} fileUrl @param {string} fileName */
  showFileQrDialog(fileUrl, fileName) {
    return this.#enqueueModal(() => this.#showFileQrDialog(fileUrl, fileName))
  }

  /** @param {string} fileUrl @param {string} fileName */
  async #showFileQrDialog(fileUrl, fileName) {
    const dialog = /** @type {HTMLDialogElement} */ ($('#file-qr-dialog'))
    const urlInput = /** @type {HTMLInputElement} */ ($('#file-qr-url'))
    const qrCanvas = /** @type {HTMLCanvasElement} */ ($('#file-qr-canvas'))
    const nameEl = $('#file-qr-filename')
    const copyBtn = $('#file-qr-copy')

    urlInput.value = fileUrl
    nameEl.textContent = fileName
    await this.#renderQrCode(qrCanvas, fileUrl)

    const onCopy = async () => {
      try {
        await navigator.clipboard.writeText(fileUrl)
        this.toast(t('linkCopied'), 'success')
      } catch {
        urlInput.select()
      }
    }

    const onClose = () => dialog.close()

    /** @param {Event} e */
    const onBackdropClick = (e) => {
      if (e.target === dialog) dialog.close()
    }

    const onDialogClose = () => {
      $('#file-qr-close').removeEventListener('click', onClose)
      copyBtn.removeEventListener('click', onCopy)
      dialog.removeEventListener('click', onBackdropClick)
    }

    copyBtn.addEventListener('click', onCopy)
    $('#file-qr-close').addEventListener('click', onClose)
    dialog.addEventListener('click', onBackdropClick)
    dialog.addEventListener('close', onDialogClose, { once: true })

    dialog.showModal()
  }

  /**
   * Lazily load the QR library only when a QR dialog is actually opened.
   * @param {HTMLCanvasElement} canvas
   * @param {string} text
   */
  async #renderQrCode(canvas, text) {
    const context = canvas.getContext('2d')
    context?.clearRect(0, 0, canvas.width, canvas.height)
    try {
      const { default: QRCode } = await import('qrcode')
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark'
      await QRCode.toCanvas(canvas, text, {
        width: 168,
        margin: 0,
        color: {
          dark: isDark ? '#FFFFFF' : '#000000',
          light: isDark ? '#0a0a0a' : '#ffffff',
        },
        errorCorrectionLevel: 'M',
      })
    } catch (err) {
      console.error('Failed to generate QR code:', err)
    }
  }

  /**
   * Choose how to apply a template path when current directory isn't root.
   * @param {string} currentPrefix
   * @param {string} processedName
   * @param {string} template
   * @returns {Promise<'template'|'prefix-template'|'prefix-basename'|null>}
   */
  chooseFilenameTemplatePath(currentPrefix, processedName, template) {
    return this.#enqueueModal(
      () =>
        new Promise((resolve) => {
          const dialog = /** @type {HTMLDialogElement} */ ($('#filename-path-dialog'))
          const form = $('#filename-path-form')
          const optionTemplate = $('#filename-path-option-template')
          const optionPrefixTemplate = $('#filename-path-option-prefix-template')
          const optionPrefixBasename = $('#filename-path-option-prefix-basename')
          const choicePrefixTemplate = /** @type {HTMLInputElement} */ ($('#filename-path-choice-prefix-template'))

          /** @param {string} str */
          const trimSlashes = (str) => str.replace(/^\/+|\/+$/g, '')
          const prefixClean = trimSlashes(currentPrefix)
          const nameClean = processedName.replace(/^\/+/, '')
          const baseName = extractFileName(processedName).replace(/^\/+/, '')
          const prefixLabel = prefixClean ? `/${prefixClean}` : '/'

          const templatePath = '/' + nameClean
          const prefixTemplatePath = prefixClean ? `/${prefixClean}/${nameClean}` : `/${nameClean}`
          const prefixBasenamePath = prefixClean ? `/${prefixClean}/${baseName}` : `/${baseName}`

          $('#filename-path-title').textContent = t('filenameTplPathTitle')
          $('#filename-path-desc').textContent = t('filenameTplPathDescWithTpl', {
            prefix: prefixLabel,
            template: template || '-',
          })
          optionTemplate.textContent = templatePath
          optionPrefixTemplate.textContent = prefixTemplatePath
          optionPrefixBasename.textContent = prefixBasenamePath

          // Default choice: current directory + template path
          choicePrefixTemplate.checked = true

          /** @type {'template'|'prefix-template'|'prefix-basename'|null} */
          let result = null

          /** @param {Event} e */
          const onSubmit = (e) => {
            e.preventDefault()
            const selected = dialog.querySelector('input[name=\"filenamePathChoice\"]:checked')
            result = /** @type {any} */ (selected)?.value || 'prefix-template'
            dialog.close()
          }

          const onCancel = () => dialog.close()

          /** @param {Event} e */
          const onBackdropClick = (e) => {
            if (e.target === dialog) dialog.close()
          }

          const onClose = () => {
            form.removeEventListener('submit', onSubmit)
            $('#filename-path-cancel').removeEventListener('click', onCancel)
            dialog.removeEventListener('click', onBackdropClick)
            resolve(result)
          }

          form.addEventListener('submit', onSubmit)
          $('#filename-path-cancel').addEventListener('click', onCancel)
          dialog.addEventListener('click', onBackdropClick)
          dialog.addEventListener('close', onClose, { once: true })
          dialog.showModal()
          // Keep keyboard focus on the default (current folder) option so
          // pressing Space/Enter cannot silently switch to the root-only path.
          choicePrefixTemplate.focus()
        }),
    )
  }

  initTooltip() {
    if (this.tooltipInitialized) return
    this.tooltipInitialized = true

    const tip = /** @type {HTMLElement} */ ($('#tooltip'))
    /** @type {number | null} */
    let showTimer = null
    /** @type {HTMLElement | null} */
    let currentTarget = null

    const show = (/** @type {HTMLElement} */ target) => {
      const text = target.dataset.tooltip
      if (!text) return
      tip.textContent = text

      const parentDialog = target.closest('dialog[open]')
      if (parentDialog && tip.parentElement !== parentDialog) {
        parentDialog.appendChild(tip)
      } else if (!parentDialog && tip.parentElement !== document.body) {
        document.body.appendChild(tip)
      }

      tip.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:1;z-index:2147483647'
      const tipRect = tip.getBoundingClientRect()

      const rect = target.getBoundingClientRect()
      const GAP = 8

      let top = rect.bottom + GAP
      let left = rect.left + rect.width / 2

      if (top + tipRect.height > window.innerHeight) {
        top = rect.top - GAP - tipRect.height
      }

      left = Math.max(GAP, Math.min(left - tipRect.width / 2, window.innerWidth - tipRect.width - GAP))

      tip.style.cssText = `position:fixed;left:${left}px;top:${top}px;z-index:2147483647;pointer-events:none`
      tip.offsetHeight
      tip.classList.add('visible')
    }

    const hide = () => {
      if (showTimer) {
        clearTimeout(showTimer)
        showTimer = null
      }
      currentTarget = null
      tip.classList.remove('visible')

      if (tip.parentElement !== document.body) {
        document.body.appendChild(tip)
      }
    }

    document.addEventListener('mouseover', (e) => {
      const eventTarget = e.target
      const target = /** @type {HTMLElement | null} */ (
        eventTarget instanceof Element ? eventTarget.closest('[data-tooltip]') : null
      )

      if (target) {
        if (target !== currentTarget) {
          if (showTimer) clearTimeout(showTimer)
          currentTarget = target
          const delay = tip.classList.contains('visible') ? 0 : 100
          showTimer = /** @type {any} */ (setTimeout(() => show(target), delay))
        }
      } else if (currentTarget) {
        hide()
      }
    })

    document.addEventListener('mouseout', (e) => {
      const eventTarget = e.target
      const target = /** @type {HTMLElement | null} */ (
        eventTarget instanceof Element ? eventTarget.closest('[data-tooltip]') : null
      )

      if (target === currentTarget && target) {
        const relatedTarget = e.relatedTarget

        const movingToTooltip = relatedTarget instanceof Element && relatedTarget.closest('[data-tooltip]')

        const stillInside = relatedTarget instanceof Node && target.contains(relatedTarget)

        if (!movingToTooltip && !stillInside) {
          hide()
        }
      }
    })

    document.addEventListener('pointerdown', hide)
    document.addEventListener('scroll', hide, true)
  }

  /** Provide accessible names for icon-only controls from their tooltip text. */
  syncTooltipLabels() {
    document.querySelectorAll('[data-tooltip]').forEach((el) => {
      if (!(el instanceof HTMLElement)) return
      const text = el.getAttribute('data-tooltip')
      if (!text) return
      if (el.hasAttribute('aria-label') && el.dataset.autoTooltipAria !== 'true') return
      el.dataset.autoTooltipAria = 'true'
      el.setAttribute('aria-label', text)
    })
  }
}

export { UIManager }
