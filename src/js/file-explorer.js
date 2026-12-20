import { filesize } from 'filesize'
import { IMAGE_RE } from './constants.js'
import { t } from './i18n.js'
import { R2Client } from './r2-client.js'
import { ThumbnailCache } from './thumbnail-cache.js'
import { UIManager } from './ui-manager.js'
import { $, formatDate, getErrorText, getErrorMessage, getFileIconSvg, extractFileName, getFileType } from './utils.js'

/** @typedef {{ key: string; isFolder: boolean; size?: number; lastModified?: string }} FileItem */
/** @typedef {{ data: { folders: FileItem[], files: FileItem[], isTruncated: boolean, nextToken: string }, ts: number }} CacheEntry */
/** @typedef {{ key: string; isFolder: boolean }} SelectionItem */

const CACHE_TTL = 5 * 60 * 1000 // 5 minutes
const CACHE_MAX_ENTRIES = 100
// Very large folders are still browsable, but we stop auto-loading and let the
// user explicitly request more instead of blocking the UI on thousands of DOM nodes.
const AUTO_LOAD_LIMIT = 2000
const MAX_SEEN_THUMBNAIL_KEYS = 3000
const FILE_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

class FileExplorer {
  /** @type {R2Client} */
  #r2
  /** @type {UIManager} */
  #ui
  #prefix = ''
  #continuationToken = ''
  /** @type {IntersectionObserver} */
  #thumbnailObserver
  #sortBy = 'name'
  #sortOrder = /** @type {'asc' | 'desc'} */ ('asc')
  /** @type {Map<string, CacheEntry>} */
  #cache = new Map()
  /** @type {FileItem[]} */
  #loadedItems = []
  /** @type {Map<string, SelectionItem>} */
  #selection = new Map()
  /** @type {((count: number) => void) | null} */
  #onSelectionChange = null
  /** @type {((error: unknown) => void) | null} */
  #onAuthError = null
  /** @type {((prefix: string) => void) | null} */
  #onNavigate = null
  #loadGen = 0
  #isLoading = false
  /** @type {Set<string>} Thumbnail cache keys already shown in this session. */
  #seenThumbnailKeys = new Set()
  #thumbnailCache = new ThumbnailCache()
  #thumbnailAbort = new AbortController()

  /** @param {R2Client} r2 @param {UIManager} ui */
  constructor(r2, ui) {
    this.#r2 = r2
    this.#ui = ui

    this.#thumbnailObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const card = /** @type {HTMLElement} */ (entry.target)
            const key = card.dataset.key ?? ''
            this.#thumbnailObserver.unobserve(card)
            this.#lazyLoadThumbnail(card, key)
          }
        }
      },
      { rootMargin: '160px' },
    )
  }

  get currentPrefix() {
    return this.#prefix
  }

  get itemCount() {
    return this.#loadedItems.length
  }

  get currentSortBy() {
    return this.#sortBy
  }

  get currentSortOrder() {
    return this.#sortOrder
  }

  /** @param {(count: number) => void} cb */
  setOnSelectionChange(cb) {
    this.#onSelectionChange = cb
  }

  /** @param {(error: unknown) => void} cb */
  setOnAuthError(cb) {
    this.#onAuthError = cb
  }

  /** @param {(prefix: string) => void} cb */
  setOnNavigate(cb) {
    this.#onNavigate = cb
  }

  /** @returns {SelectionItem[]} */
  getSelection() {
    return [...this.#selection.values()]
  }

  get selectionCount() {
    return this.#selection.size
  }

  clearSelection() {
    if (this.#selection.size === 0) return
    this.#selection.clear()
    document.querySelectorAll('#file-grid .file-card.selected').forEach((el) => {
      el.classList.remove('selected')
      const cb = /** @type {HTMLInputElement|null} */ (el.querySelector('.file-card-checkbox-wrap input'))
      if (cb) cb.checked = false
    })
    this.#onSelectionChange?.(0)
  }

  /**
   * @param {string} key
   * @param {boolean} isFolder
   */
  toggleSelect(key, isFolder) {
    if (this.#selection.has(key)) {
      this.#selection.delete(key)
    } else {
      this.#selection.set(key, { key, isFolder })
    }
    const card = /** @type {HTMLElement|null} */ (
      document.querySelector(`#file-grid .file-card[data-key="${CSS.escape(key)}"]`)
    )
    const selected = this.#selection.has(key)
    card?.classList.toggle('selected', selected)
    const cb = /** @type {HTMLInputElement|null} */ (card?.querySelector('.file-card-checkbox-wrap input'))
    if (cb) cb.checked = selected
    this.#onSelectionChange?.(this.#selection.size)
  }

  selectAll() {
    const cards = /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#file-grid .file-card'))
    cards.forEach((card) => {
      const key = card.dataset.key ?? ''
      const isFolder = card.dataset.isFolder === 'true'
      this.#selection.set(key, { key, isFolder })
      card.classList.add('selected')
      const cb = /** @type {HTMLInputElement|null} */ (card.querySelector('.file-card-checkbox-wrap input'))
      if (cb) cb.checked = true
    })
    this.#onSelectionChange?.(this.#selection.size)
  }

  /** @param {string} sortBy */
  setSortBy(sortBy) {
    this.#sortBy = sortBy
    this.#resortAndRender()
  }

  /** @param {'asc' | 'desc'} order */
  setSortOrder(order) {
    this.#sortOrder = order
    this.#resortAndRender()
  }

  #resortAndRender() {
    if (this.#loadedItems.length === 0) return
    this.#clearGrid()
    this.#renderItems(this.#sortItems(this.#loadedItems))
    this.#restoreSelectionUI()
  }

  #restoreSelectionUI() {
    if (this.#selection.size === 0) return
    this.#selection.forEach((_, key) => {
      const card = /** @type {HTMLElement|null} */ (
        document.querySelector(`#file-grid .file-card[data-key="${CSS.escape(key)}"]`)
      )
      if (!card) return
      card.classList.add('selected')
      const cb = /** @type {HTMLInputElement|null} */ (card.querySelector('.file-card-checkbox-wrap input'))
      if (cb) cb.checked = true
    })
  }

  #clearGrid() {
    this.#thumbnailObserver.disconnect()
    const grid = $('#file-grid')
    if (grid) grid.innerHTML = ''
  }

  /** Start a new listing generation and abort in-flight thumbnail work. */
  #bumpLoadGeneration() {
    this.#loadGen++
    this.#thumbnailAbort.abort()
    this.#thumbnailAbort = new AbortController()
  }

  /** @param {string} prefix */
  async navigate(prefix) {
    this.clearSelection()
    this.#prefix = prefix
    this.#continuationToken = ''
    this.#loadedItems = []
    this.#bumpLoadGeneration()
    this.#clearGrid()
    $('#load-more').hidden = true
    $('#item-count').hidden = true
    $('#empty-state').hidden = true
    this.#ui.hideErrorState()
    this.#updateBreadcrumb()
    this.#onNavigate?.(prefix)
    await this.#loadAllPages(true)
  }

  async loadMore() {
    if (!this.#continuationToken || this.#isLoading) return
    await this.#loadAllPages(false)
  }

  /** @param {boolean} isInitial @param {boolean} [bypassCache] */
  async #loadAllPages(isInitial, bypassCache = false) {
    const gen = this.#loadGen
    this.#isLoading = true
    if (isInitial) {
      this.#ui.showSkeleton()
      this.#ui.hideErrorState()
    }

    let loadError = /** @type {unknown} */ (null)
    const startCount = this.#loadedItems.length

    try {
      do {
        const cacheKey = `${this.#prefix}::${this.#continuationToken}`
        const cached = this.#cache.get(cacheKey)
        let result

        if (!bypassCache && cached && Date.now() - cached.ts < CACHE_TTL) {
          result = cached.data
        } else {
          result = await this.#r2.listObjects(this.#prefix, this.#continuationToken)
          if (gen !== this.#loadGen) return
          this.#cache.set(cacheKey, { data: result, ts: Date.now() })
          if (this.#cache.size > CACHE_MAX_ENTRIES) {
            const oldestKey = this.#cache.keys().next().value
            if (oldestKey !== undefined) this.#cache.delete(oldestKey)
          }
        }

        if (gen !== this.#loadGen) return

        this.#continuationToken = result.isTruncated ? result.nextToken : ''
        this.#loadedItems.push(...result.folders, ...result.files)
        if (this.#loadedItems.length - startCount >= AUTO_LOAD_LIMIT) break
      } while (this.#continuationToken)
    } catch (/** @type {any} */ err) {
      if (gen !== this.#loadGen) return
      const errorKey = getErrorMessage(err)
      if (errorKey === 'http401Error' || errorKey === 'http403Error') {
        this.#ui.hideSkeleton()
        this.#onAuthError?.(err)
        return
      }
      loadError = err
      this.#ui.toast(getErrorText(err), 'error')
    } finally {
      if (gen === this.#loadGen) this.#isLoading = false
    }

    if (gen !== this.#loadGen) return

    if (isInitial) this.#ui.hideSkeleton()

    const sorted = this.#sortItems(this.#loadedItems)
    if (sorted.length > 0) {
      this.#ui.hideEmptyState()
      this.#ui.hideErrorState()
      $('#file-grid').hidden = false
      this.#clearGrid()
      this.#renderItems(sorted)
      this.#restoreSelectionUI()
    } else if (loadError) {
      $('#file-grid').hidden = true
      this.#ui.showErrorState(getErrorText(loadError))
    } else {
      this.#ui.showEmptyState()
    }

    const countEl = $('#item-count')
    countEl.hidden = this.#loadedItems.length === 0
    this.updateCountDisplay()
    $('#load-more').hidden = !this.#continuationToken || this.#loadedItems.length === 0
  }

  /** Retry the last failed listing without discarding what was already loaded. */
  async retry() {
    if (this.#isLoading) return
    await this.#loadAllPages(this.#loadedItems.length === 0, true)
  }

  /** Re-render the current items (e.g. after a language change). */
  rerender() {
    if (this.#loadedItems.length === 0) return
    this.#clearGrid()
    this.#renderItems(this.#sortItems(this.#loadedItems))
    this.#restoreSelectionUI()
    this.updateCountDisplay()
  }

  /** Reset the explorer state when switching to another bucket/config. */
  reset() {
    this.clearSelection()
    this.#cache.clear()
    this.#prefix = ''
    this.#continuationToken = ''
    this.#loadedItems = []
    this.#bumpLoadGeneration()
    this.#isLoading = false
    this.#seenThumbnailKeys.clear()
    this.#clearGrid()
    this.#ui.hideSkeleton()
    this.#ui.hideErrorState()
    this.#ui.hideEmptyState()
    $('#file-grid').hidden = false
    $('#load-more').hidden = true
    $('#item-count').hidden = true
    $('#dropzone').hidden = true
    this.#updateBreadcrumb()
  }

  invalidateCache(prefix = '') {
    if (!prefix) {
      this.#cache.clear()
      return
    }
    for (const key of this.#cache.keys()) {
      if (key.startsWith(prefix)) this.#cache.delete(key)
    }
  }

  updateCountDisplay() {
    const countEl = $('#item-count')
    if (this.#loadedItems.length === 0) {
      countEl.hidden = true
      countEl.textContent = ''
      return
    }
    const totalSize = this.#loadedItems.reduce((total, item) => total + (item.isFolder ? 0 : (item.size ?? 0)), 0)
    countEl.hidden = false
    const countText = this.#continuationToken
      ? t('itemsPartial', { count: this.#loadedItems.length })
      : t('itemsTotal', { count: this.#loadedItems.length })
    // Folders have no size information; don't append a meaningless "0 B".
    countEl.textContent = totalSize > 0 ? `${countText} · ${filesize(totalSize)}` : countText
  }

  /**
   * Files in the exact order shown in the grid, used by the preview pager.
   * @returns {Array<{ key: string; size?: number; lastModified?: number }>}
   */
  getPreviewItems() {
    return this.#sortItems(this.#loadedItems)
      .filter((item) => !item.isFolder)
      .map((item) => ({
        key: item.key,
        size: item.size ?? 0,
        lastModified: item.lastModified ? new Date(item.lastModified).getTime() : 0,
      }))
  }

  /** @param {FileItem[]} items @returns {FileItem[]} */
  #sortItems(items) {
    const names = new Map(items.map((item) => [item.key, extractFileName(item.key)]))
    const nameOf = (/** @type {FileItem} */ item) => names.get(item.key) ?? ''

    /** @type {(a: FileItem, b: FileItem) => number} */
    const byName = (a, b) => FILE_NAME_COLLATOR.compare(nameOf(a), nameOf(b))

    /** @type {Record<string, (a: FileItem, b: FileItem) => number>} */
    const comparators = {
      name: byName,
      date: (a, b) => (Date.parse(a.lastModified ?? '') || 0) - (Date.parse(b.lastModified ?? '') || 0) || byName(a, b),
      size: (a, b) => (a.size ?? 0) - (b.size ?? 0) || byName(a, b),
    }

    const cmp = comparators[this.#sortBy] ?? byName
    const directedCmp =
      this.#sortOrder === 'asc' ? cmp : (/** @type {FileItem} */ a, /** @type {FileItem} */ b) => cmp(b, a)
    const directedByName =
      this.#sortOrder === 'asc' ? byName : (/** @type {FileItem} */ a, /** @type {FileItem} */ b) => byName(b, a)

    // GroupBy returns { true: folders, false: files }.
    const groups = /** @type {Record<string, FileItem[]>} */ (Object.groupBy(items, (i) => String(i.isFolder)))
    const folders = groups.true ?? []
    const files = groups.false ?? []
    return [...folders.toSorted(directedByName), ...files.toSorted(directedCmp)]
  }

  /** @param {FileItem[]} items */
  #renderItems(items) {
    const grid = $('#file-grid')
    const frag = document.createDocumentFragment()

    for (const item of items) {
      const card = this.#createFileCard(item)
      frag.appendChild(card)
    }

    grid.appendChild(frag)
  }

  /** @param {FileItem} item @returns {HTMLDivElement} */
  #createFileCard(item) {
    const card = document.createElement('div')
    card.className = 'file-card'
    card.tabIndex = 0
    card.setAttribute('role', 'button')
    card.dataset.key = item.key
    card.dataset.isFolder = String(item.isFolder)
    if (!item.isFolder) {
      card.dataset.size = String(item.size ?? 0)
      if (item.lastModified) {
        card.dataset.mod = String(new Date(item.lastModified).getTime())
      }
    }

    const name = extractFileName(item.key)
    const isImage = !item.isFolder && IMAGE_RE.test(item.key)
    card.setAttribute('aria-label', name)

    let iconHtml
    if (item.isFolder) {
      iconHtml = `<div class="file-card-icon folder">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
      </div>`
    } else if (isImage) {
      iconHtml = `<span class="file-card-thumb-wrap"><img class="file-card-thumb" alt="" loading="lazy" decoding="async"></span>`
    } else {
      const fileType = getFileType(item.key)
      iconHtml = `<div class="file-card-icon ${fileType}">
        ${getFileIconSvg(fileType)}
      </div>`
    }

    const checkboxLabel = t('selectFile')
    const moreLabel = t('moreActions')
    card.innerHTML = `
      <span class="file-card-checkbox-wrap" title="${checkboxLabel}">
        <input type="checkbox" aria-label="${checkboxLabel}">
      </span>
      ${iconHtml}
      <span class="file-card-name"></span>
      ${
        !item.isFolder
          ? `
        <span class="file-card-size">${filesize(item.size ?? 0)}</span>
        <span class="file-card-date">${formatDate(item.lastModified ?? '')}</span>
      `
          : ''
      }
      <div class="file-card-actions">
        <button type="button" class="icon-btn sm file-card-menu" title="${moreLabel}" aria-label="${moreLabel}">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/></svg>
        </button>
      </div>
    `
    const nameEl = /** @type {HTMLElement} */ (card.querySelector('.file-card-name'))
    nameEl.textContent = name
    nameEl.setAttribute('title', name)

    if (isImage) {
      this.#thumbnailObserver.observe(card)
    }

    return card
  }

  /** @param {HTMLElement} card @param {string} key */
  async #lazyLoadThumbnail(card, key) {
    const version = card.dataset.mod ?? ''
    const cacheKey = `${this.#r2.getBucketId()}|${key}|${version}`
    const generation = this.#loadGen
    const signal = this.#thumbnailAbort.signal
    try {
      const url = await this.#thumbnailCache.get(
        cacheKey,
        async () => {
          if (signal.aborted || generation !== this.#loadGen) throw new Error('THUMBNAIL_STALE')

          /** @type {string[]} */
          const sources = []
          const publicUrl = this.#r2.getPublicUrl(key)
          if (publicUrl) sources.push(publicUrl)
          sources.push(await this.#r2.getPresignedUrl(key, version))

          for (const sourceUrl of sources) {
            if (signal.aborted || generation !== this.#loadGen) throw new Error('THUMBNAIL_STALE')
            try {
              const response = await fetch(sourceUrl, { signal })
              if (signal.aborted || generation !== this.#loadGen) throw new Error('THUMBNAIL_STALE')
              if (!response.ok) continue
              const blob = await response.blob()
              if (signal.aborted || generation !== this.#loadGen) throw new Error('THUMBNAIL_STALE')
              if (blob.size > 0 && (!blob.type || blob.type.startsWith('image/'))) return blob
            } catch (error) {
              if (signal.aborted || generation !== this.#loadGen) throw new Error('THUMBNAIL_STALE')
              if (error instanceof Error && error.message === 'THUMBNAIL_STALE') throw error
              /* try the next source URL (e.g. public domain CORS is not configured) */
            }
          }
          throw new Error('Failed to load image')
        },
        String(generation),
      )

      if (!card.isConnected) return
      const img = /** @type {HTMLImageElement | null} */ (card.querySelector('img.file-card-thumb'))
      if (!img) return

      if (this.#seenThumbnailKeys.has(cacheKey)) {
        // Already generated in this session: do not replay the fade animation
        // on refresh/sort/render.
        img.classList.add('no-fade', 'loaded')
      }
      img.onload = () => {
        img.classList.add('loaded')
        this.#seenThumbnailKeys.add(cacheKey)
        if (this.#seenThumbnailKeys.size > MAX_SEEN_THUMBNAIL_KEYS) {
          const oldest = this.#seenThumbnailKeys.values().next().value
          if (oldest !== undefined) this.#seenThumbnailKeys.delete(oldest)
        }
      }
      img.onerror = () => {
        void this.#thumbnailCache.remove(cacheKey)
        this.#showThumbnailFallback(img)
      }
      img.src = url
    } catch (error) {
      if (error instanceof Error && error.message === 'THUMBNAIL_STALE') return
      if (!card.isConnected) return
      const img = /** @type {HTMLImageElement | null} */ (card.querySelector('img.file-card-thumb'))
      if (!img) return

      // Client-side thumbnail generation failed (for example a bucket whose
      // CORS blocks fetch). Fall back to the original image as a last resort.
      try {
        const fallbackUrl = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key, version))
        if (!card.isConnected) return
        img.onload = () => img.classList.add('loaded')
        img.onerror = () => this.#showThumbnailFallback(img)
        img.src = fallbackUrl
      } catch {
        this.#showThumbnailFallback(img)
      }
    }
  }

  /** @param {HTMLImageElement} img */
  #showThumbnailFallback(img) {
    const fallback = document.createElement('div')
    fallback.className = 'file-card-icon image'
    fallback.innerHTML = getFileIconSvg('image')
    const target = img.closest('.file-card-thumb-wrap') ?? img
    target.replaceWith(fallback)
  }

  #updateBreadcrumb() {
    const ol = $('#breadcrumb')
    ol.innerHTML = ''

    const rootLi = document.createElement('li')
    const rootBtn = document.createElement('button')
    rootBtn.type = 'button'
    rootBtn.className = 'breadcrumb-btn'
    rootBtn.dataset.prefix = ''
    rootBtn.textContent = t('root')
    rootLi.appendChild(rootBtn)
    ol.appendChild(rootLi)

    if (this.#prefix) {
      const parts = this.#prefix.replace(/\/$/, '').split('/')
      let accumulated = ''
      for (const part of parts) {
        accumulated += part + '/'
        const li = document.createElement('li')
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'breadcrumb-btn'
        btn.dataset.prefix = accumulated
        btn.textContent = part
        li.appendChild(btn)
        ol.appendChild(li)
      }
    }
  }

  async refresh() {
    this.clearSelection()
    this.invalidateCache(this.#prefix)
    this.#continuationToken = ''
    this.#loadedItems = []
    this.#bumpLoadGeneration()
    this.#isLoading = false
    this.#clearGrid()
    $('#load-more').hidden = true
    $('#item-count').hidden = true
    this.#ui.hideErrorState()
    this.#updateBreadcrumb()
    await this.#loadAllPages(true, true)
  }
}

export { FileExplorer }
