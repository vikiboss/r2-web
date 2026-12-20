import { IMAGE_RE, VIDEO_RE, AUDIO_RE } from './constants.js'
import { t } from './i18n.js'
import { FileExplorer } from './file-explorer.js'
import { R2Client } from './r2-client.js'
import { UIManager } from './ui-manager.js'
import {
  getErrorText,
  extractFileName,
  getBaseName,
  getExtension,
  escapeHtml,
  triggerDownload,
  runWithConcurrency,
} from './utils.js'

const PATH_ILLEGAL_CHARS = /[\\:*?"<>|\x00-\x1F]/g
const NAME_ILLEGAL_CHARS = /[/\\:*?"<>|\x00-\x1F]/g

class FileOperations {
  /** @type {R2Client} */
  #r2
  /** @type {UIManager} */
  #ui
  /** @type {FileExplorer} */
  #explorer

  /**
   * 将用户输入的路径规范化为文件夹前缀。
   * 去除前导斜杠，根目录返回 `''`，否则确保以 `/` 结尾。
   * @param {string} v
   * @returns {string}
   */
  static #toFolderPrefix(v) {
    const norm = v
      .trim()
      .replace(/^\/+/, '')
      .replace(/\/{2,}/g, '/')
    return norm === '' ? '' : norm.endsWith('/') ? norm : norm + '/'
  }

  /** @param {R2Client} r2 @param {UIManager} ui @param {FileExplorer} explorer */
  constructor(r2, ui, explorer) {
    this.#r2 = r2
    this.#ui = ui
    this.#explorer = explorer
  }

  /**
   * @param {unknown} err
   * @param {{ update: (message: string, type: 'info' | 'success' | 'error') => void }} [notice]
   */
  #notifyError(err, notice) {
    const message = getErrorText(err)
    if (notice) notice.update(message, 'error')
    else this.#ui.toast(message, 'error')
  }

  /**
   * @param {string} key @param {boolean} isFolder @param {string} dest
   * @param {string} actionKey
   */
  #validateDestination(key, isFolder, dest, actionKey) {
    if (dest === key) return t(actionKey === 'copy' ? 'copySamePath' : 'moveSamePath')
    if (isFolder && dest.startsWith(key)) {
      return t(actionKey === 'copy' ? 'copyIntoItself' : 'moveIntoItself')
    }
    return null
  }

  /**
   * @param {string} name @param {boolean} isFolder
   * @returns {string}
   */
  #suggestCopyName(name, isFolder) {
    if (isFolder) return `${name}-copy`
    const ext = getExtension(name)
    if (!ext) return `${name}-copy`
    const base = getBaseName(name)
    return `${base}-copy.${ext}`
  }

  /**
   * @param {string} name @returns {Promise<boolean>} true when it is fine to proceed
   */
  async #confirmReplace(name) {
    const choice = await this.#ui.confirmOverwrite(name, false)
    return choice === 'overwrite' || choice === 'overwrite-all'
  }

  /** @param {string} key @param {boolean} isFolder */
  async rename(key, isFolder) {
    const oldName = extractFileName(key)
    const newName = await this.#ui.prompt(t('renameTitle'), t('renameLabel'), oldName, {
      validate: (v) => {
        const trimmed = v.trim()
        if (!trimmed || trimmed === '.' || trimmed === '..') return t('renameInvalidChars', { chars: '/ \\' })
        const illegal = trimmed.match(NAME_ILLEGAL_CHARS)
        if (illegal) return t('renameInvalidChars', { chars: [...new Set(illegal)].join('  ') })
        return null
      },
    })
    if (!newName || newName === oldName) return

    const prefix = key.slice(0, key.length - oldName.length)
    const dest = prefix + newName + (isFolder ? '/' : '')

    const pending = this.#ui.toast(t('renaming', { name: oldName, destName: newName }), 'info', { duration: 0 })
    try {
      const exists = isFolder ? await this.#r2.prefixExists(dest) : await this.#r2.fileExists(dest)
      if (exists && !(await this.#confirmReplace(newName))) {
        pending.dismiss()
        return
      }

      if (isFolder) {
        await this.#recursiveOperation(
          key,
          async (/** @type {string} */ srcKey) => {
            const relative = srcKey.substring(key.length)
            await this.#r2.copyObject(srcKey, dest + relative)
          },
          true,
        )
      } else {
        await this.#r2.copyObject(key, dest)
        await this.#r2.deleteObject(key)
      }
      pending.update(t('renameSuccess', { name: newName }), 'success')
      if (isFolder) this.#explorer.invalidateCache(key)
      await this.#explorer.refresh()
    } catch (/** @type {any} */ err) {
      this.#notifyError(err, pending)
    }
  }

  /** @param {string} key @param {boolean} isFolder */
  async copy(key, isFolder) {
    const name = extractFileName(key)
    const currentPrefix = this.#explorer.currentPrefix

    /** @param {string} v */
    const normalize = (v) => {
      const clean = v.trim().replace(/^\/+/, '')
      return isFolder && clean && !clean.endsWith('/') ? clean + '/' : clean
    }

    const dest = await this.#ui.prompt(
      t('copyTitle'),
      t('copyLabel'),
      currentPrefix + this.#suggestCopyName(name, isFolder) + (isFolder ? '/' : ''),
      {
        hint: isFolder ? t('copyFolderHint') : undefined,
        validate: (v) => {
          const illegal = v.match(PATH_ILLEGAL_CHARS)
          if (illegal) return t('pathInvalidChars', { chars: [...new Set(illegal)].join('  ') })
          return this.#validateDestination(key, isFolder, normalize(v), 'copy')
        },
      },
    )
    if (!dest) return
    const destKey = normalize(dest)

    const pending = this.#ui.toast(t('copying', { name, destName: destKey }), 'info', { duration: 0 })
    try {
      const exists = isFolder ? await this.#r2.prefixExists(destKey) : await this.#r2.fileExists(destKey)
      if (exists && !(await this.#confirmReplace(extractFileName(destKey)))) {
        pending.dismiss()
        return
      }

      if (isFolder) {
        await this.#recursiveOperation(
          key,
          async (/** @type {string} */ srcKey) => {
            const relative = srcKey.substring(key.length)
            const destKeyName = destKey + relative
            await this.#r2.copyObject(srcKey, destKeyName)
          },
          false,
        )
      } else {
        await this.#r2.copyObject(key, destKey)
      }
      pending.update(t('copySuccess', { name: destKey }), 'success')
      const destPrefix = destKey.substring(0, destKey.lastIndexOf('/') + 1)
      if (isFolder) this.#explorer.invalidateCache()
      else this.#explorer.invalidateCache(destPrefix)
      if (destPrefix === currentPrefix || destPrefix.startsWith(currentPrefix)) await this.#explorer.refresh()
    } catch (/** @type {any} */ err) {
      this.#notifyError(err, pending)
    }
  }

  /** @param {string} key @param {boolean} isFolder */
  async move(key, isFolder) {
    const name = extractFileName(key)
    const currentPrefix = this.#explorer.currentPrefix

    /** @param {string} v */
    const resolveDest = (v) => FileOperations.#toFolderPrefix(v) + name + (isFolder ? '/' : '')

    const destFolder = await this.#ui.prompt(t('moveTitle'), t('moveLabel'), currentPrefix, {
      preview: (v) => '→ ' + resolveDest(v),
      validate: (v) => {
        const dest = resolveDest(v)
        if (dest === key) return t('moveSamePath')
        if (isFolder && dest.startsWith(key)) return t('moveIntoItself')
        return null
      },
    })

    if (destFolder === null) return

    const dest = resolveDest(destFolder)
    if (dest === key) return

    const pending = this.#ui.toast(t('moving', { name, destName: dest }), 'info', { duration: 0 })
    try {
      const exists = isFolder ? await this.#r2.prefixExists(dest) : await this.#r2.fileExists(dest)
      if (exists && !(await this.#confirmReplace(extractFileName(dest)))) {
        pending.dismiss()
        return
      }

      if (isFolder) {
        await this.#recursiveOperation(
          key,
          async (/** @type {string} */ srcKey) => {
            const relative = srcKey.substring(key.length)
            await this.#r2.copyObject(srcKey, dest + relative)
          },
          true,
        )
      } else {
        await this.#r2.copyObject(key, dest)
        await this.#r2.deleteObject(key)
      }
      pending.update(t('moveSuccess', { name: dest }), 'success')
      this.#explorer.invalidateCache()
      await this.#explorer.refresh()
    } catch (/** @type {any} */ err) {
      this.#notifyError(err, pending)
    }
  }

  /** @param {string} key @param {boolean} isFolder */
  async delete(key, isFolder) {
    const name = extractFileName(key)
    const msg = isFolder ? t('deleteFolderConfirmMsg', { name }) : t('deleteConfirmMsg', { name })

    const ok = await this.#ui.confirm(t('deleteConfirmTitle'), msg)
    if (!ok) return

    const pending = this.#ui.toast(t('deleting', { name }), 'info', { duration: 0 })
    try {
      if (isFolder) {
        await this.#recursiveOperation(
          key,
          async (srcKey) => {
            await this.#r2.deleteObject(srcKey)
          },
          false,
        )
        try {
          await this.#r2.deleteObject(key)
        } catch {}
      } else {
        await this.#r2.deleteObject(key)
      }
      pending.update(t('deleteSuccess', { name }), 'success')
      if (isFolder) this.#explorer.invalidateCache(key)
      await this.#explorer.refresh()
    } catch (/** @type {any} */ err) {
      this.#notifyError(err, pending)
    }
  }

  /**
   * Confirm overwriting destinations for a batch operation.
   * @param {import('./file-explorer.js').SelectionItem[]} items
   * @param {string} folder
   * @returns {Promise<boolean>}
   */
  async #confirmBatchOverwrite(items, folder) {
    let conflicts = 0
    for (const item of items) {
      const name = extractFileName(item.key)
      const dest = folder + name + (item.isFolder ? '/' : '')
      if (dest === item.key) continue
      const exists = item.isFolder ? await this.#r2.prefixExists(dest) : await this.#r2.fileExists(dest)
      if (exists) conflicts++
    }
    if (conflicts === 0) return true
    return this.#ui.confirm(t('overwriteTitle'), t('batchOverwriteConfirmMsg', { count: conflicts }))
  }

  /**
   * @param {import('./file-explorer.js').SelectionItem[]} items
   *
   * @returns {Promise<boolean>} 用户取消返回 false，实际执行返回 true
   */
  async deleteMany(items) {
    const count = items.length
    const ok = await this.#ui.confirm(t('batchDeleteTitle'), t('batchDeleteConfirmMsg', { count }))
    if (!ok) return false

    const pending = this.#ui.toast(t('batchDeleting', { count }), 'info', { duration: 0 })
    let success = 0
    let fail = 0

    const results = await runWithConcurrency(
      items.map((item) => async () => {
        if (item.isFolder) {
          await this.#recursiveOperation(item.key, async (k) => this.#r2.deleteObject(k), false)
          try {
            await this.#r2.deleteObject(item.key)
          } catch {}
        } else {
          await this.#r2.deleteObject(item.key)
        }
      }),
      3,
    )
    success = results.filter((result) => result.status === 'fulfilled').length
    fail = results.length - success

    pending.update(
      fail === 0 ? t('batchDeleteSuccess', { count: success }) : t('batchDeletePartial', { success, fail }),
      fail === 0 ? 'success' : 'error',
    )
    this.#explorer.invalidateCache()
    await this.#explorer.refresh()
    return true
  }

  /**
   * @param {import('./file-explorer.js').SelectionItem[]} items
   * @param {'move'|'copy'} mode
   * @returns {Promise<boolean>} 用户取消返回 false，实际执行返回 true
   */
  async #transferMany(items, mode) {
    const isMove = mode === 'move'
    const count = items.length
    const currentPrefix = this.#explorer.currentPrefix

    const destFolder = await this.#ui.prompt(
      t(isMove ? 'batchMoveTitle' : 'batchCopyTitle'),
      t(isMove ? 'batchMoveLabel' : 'batchCopyLabel'),
      currentPrefix,
      {
        validate: (v) => {
          const illegal = v.match(PATH_ILLEGAL_CHARS)
          if (illegal) return t('pathInvalidChars', { chars: [...new Set(illegal)].join('  ') })
          const folder = FileOperations.#toFolderPrefix(v)
          const allSame = items.every((item) => {
            const name = extractFileName(item.key)
            return folder + name + (item.isFolder ? '/' : '') === item.key
          })
          if (allSame) return t(isMove ? 'batchMoveSamePath' : 'batchCopySamePath')
          if (items.some((item) => item.isFolder && folder.startsWith(item.key))) {
            return t(isMove ? 'moveIntoItself' : 'copyIntoItself')
          }
          return null
        },
      },
    )
    if (destFolder === null) return false

    const folder = FileOperations.#toFolderPrefix(destFolder)
    try {
      if (!(await this.#confirmBatchOverwrite(items, folder))) return false
    } catch (/** @type {any} */ err) {
      this.#notifyError(err)
      return false
    }

    const pending = this.#ui.toast(t(isMove ? 'batchMoving' : 'batchCopying', { count }), 'info', { duration: 0 })

    const results = await runWithConcurrency(
      items.map((item) => async () => {
        const name = extractFileName(item.key)
        const dest = folder + name + (item.isFolder ? '/' : '')
        if (dest === item.key) return false
        if (item.isFolder) {
          await this.#recursiveOperation(
            item.key,
            async (/** @type {string} */ srcKey) => {
              await this.#r2.copyObject(srcKey, dest + srcKey.substring(item.key.length))
            },
            isMove,
          )
        } else {
          await this.#r2.copyObject(item.key, dest)
          if (isMove) await this.#r2.deleteObject(item.key)
        }
        return true
      }),
      3,
    )

    const success = results.filter((result) => result.status === 'fulfilled' && result.value === true).length
    const fail = results.length - success

    const successKey = isMove ? 'batchMoveSuccess' : 'batchCopySuccess'
    const partialKey = isMove ? 'batchMovePartial' : 'batchCopyPartial'
    pending.update(
      fail === 0 ? t(successKey, { count: success, dest: folder || '/' }) : t(partialKey, { success, fail }),
      fail === 0 ? 'success' : 'error',
    )
    this.#explorer.invalidateCache()
    await this.#explorer.refresh()
    return true
  }

  /**
   * @param {import('./file-explorer.js').SelectionItem[]} items
   * @returns {Promise<boolean>}
   */
  async moveMany(items) {
    return this.#transferMany(items, 'move')
  }

  /**
   * @param {import('./file-explorer.js').SelectionItem[]} items
   * @returns {Promise<boolean>}
   */
  async copyMany(items) {
    return this.#transferMany(items, 'copy')
  }

  /** @param {string} key */
  async editContentType(key) {
    const name = extractFileName(key)
    let currentType = ''
    try {
      const head = await this.#r2.headObject(key)
      currentType = head.contentType ?? ''
    } catch {}

    const newType = await this.#ui.prompt(t('editContentTypeTitle'), t('editContentTypeLabel'), currentType, {
      validate: (v) => {
        const trimmed = v.trim()
        if (!trimmed || !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+(?:\s*;.*)?$/i.test(trimmed)) {
          return t('editContentTypeInvalid')
        }
        return null
      },
    })
    if (newType === null || newType.trim() === currentType.trim()) return

    const pending = this.#ui.toast(t('editingContentType', { name }), 'info', { duration: 0 })
    try {
      await this.#r2.updateContentType(key, newType.trim())
      pending.update(t('editContentTypeSuccess', { name, type: newType.trim() }), 'success')
    } catch (/** @type {any} */ err) {
      this.#notifyError(err, pending)
    }
  }

  /** @param {string} key */
  async download(key) {
    try {
      const url = await this.#r2.getDownloadUrl(key, extractFileName(key))
      triggerDownload(url)
    } catch (/** @type {any} */ err) {
      this.#notifyError(err)
    }
  }

  /** @param {string} key @param {'path'|'url'|'markdown'|'html'|'presigned'} format */
  async copyAs(key, format) {
    const name = extractFileName(key)
    const isImage = IMAGE_RE.test(key)
    const isVideo = VIDEO_RE.test(key)
    const isAudio = AUDIO_RE.test(key)

    if (format === 'path') {
      try {
        await navigator.clipboard.writeText(key)
        this.#ui.toast(t('pathCopied'), 'success')
      } catch {
        await this.#ui.prompt(t('copyLink'), '', key)
      }
      return
    }

    try {
      const url =
        format === 'presigned'
          ? await this.#r2.getPresignedUrl(key)
          : (this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key)))

      const safeName = escapeHtml(name)
      const mdName = name.replace(/[\\[\]]/g, '\\$&')
      let text
      switch (format) {
        case 'markdown':
          text = isImage ? `![${mdName}](${url})` : `[${mdName}](${url})`
          break
        case 'html':
          if (isImage) text = `<img src="${escapeHtml(url)}" alt="${safeName}">`
          else if (isVideo) text = `<video src="${escapeHtml(url)}" controls></video>`
          else if (isAudio) text = `<audio src="${escapeHtml(url)}" controls></audio>`
          else text = `<a href="${escapeHtml(url)}">${safeName}</a>`
          break
        default:
          text = url
          break
      }

      try {
        await navigator.clipboard.writeText(text)
        this.#ui.toast(t('linkCopied'), 'success')
      } catch {
        await this.#ui.prompt(t('copyLink'), '', text)
      }
    } catch (/** @type {any} */ err) {
      this.#notifyError(err)
    }
  }

  /**
   * Convert any browser-decodable image blob to PNG for the clipboard.
   * @param {Blob} blob
   * @returns {Promise<Blob>}
   */
  async #toPngBlob(blob) {
    if (blob.type === 'image/png') return blob
    const objectUrl = URL.createObjectURL(blob)
    try {
      const img = new Image()
      await new Promise((resolve, reject) => {
        img.onload = resolve
        img.onerror = () => reject(new Error('Failed to decode image'))
        img.src = objectUrl
      })
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const context = canvas.getContext('2d')
      if (!context || !canvas.width || !canvas.height) throw new Error('Image is not ready')
      context.drawImage(img, 0, 0)
      const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
      canvas.width = 0
      canvas.height = 0
      if (!png) throw new Error('Failed to convert image')
      return png
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }

  /** @param {string} key */
  async copyImage(key) {
    if (!IMAGE_RE.test(key)) {
      this.#ui.toast(t('copyImageNotSupportedType'), 'error')
      return
    }
    if (!navigator.clipboard || !window.ClipboardItem) {
      this.#ui.toast(t('copyImageNotSupported'), 'error')
      return
    }
    try {
      const url = this.#r2.getPublicUrl(key) ?? (await this.#r2.getPresignedUrl(key))
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      if (blob.type && !blob.type.startsWith('image/')) throw new Error('Not an image')
      // Chromium's clipboard only accepts image/png, so normalize JPEG/WebP/etc.
      const pngBlob = await this.#toPngBlob(blob)
      const item = new ClipboardItem({ 'image/png': pngBlob })
      await navigator.clipboard.write([item])
      this.#ui.toast(t('copyImageSuccess'), 'success')
    } catch {
      this.#ui.toast(t('copyImageFailed'), 'error')
    }
  }

  /** @param {string} key */
  async shareQr(key) {
    const url = this.#r2.getPublicUrl(key)
    if (!url) {
      this.#ui.toast(t('shareQrNeedDomain'), 'error')
      return
    }
    await this.#ui.showFileQrDialog(url, extractFileName(key))
  }

  /**
   * @param {string} prefix @param {(key: string) => Promise<void>} operation @param {boolean} deleteSource
   */
  async #recursiveOperation(prefix, operation, deleteSource) {
    const allKeys = await this.#collectAllKeys(prefix)

    const results = await runWithConcurrency(
      allKeys.map((key) => () => operation(key)),
      6,
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason

    if (deleteSource) {
      const deletions = await runWithConcurrency(
        allKeys.map((key) => () => this.#r2.deleteObject(key)),
        6,
      )
      const deleteFailed = deletions.find((result) => result.status === 'rejected')
      if (deleteFailed?.status === 'rejected') throw deleteFailed.reason
      try {
        await this.#r2.deleteObject(prefix)
      } catch {}
    }
  }

  /**
   * Recursively list all object keys below a prefix using breadth-first,
   * bounded-concurrency pagination (much faster than fully sequential recursion).
   * @param {string} prefix @returns {Promise<string[]>}
   */
  async #collectAllKeys(prefix) {
    /** @type {string[]} */
    const allKeys = []
    /** @type {string[]} */
    const queue = [prefix]

    while (queue.length > 0) {
      const batch = queue.splice(0, 4)
      const listings = await Promise.all(
        batch.map(async (folderPrefix) => {
          /** @type {string[]} */
          const files = []
          /** @type {string[]} */
          const folders = []
          let token = ''
          do {
            const result = await this.#r2.listObjects(folderPrefix, token)
            for (const file of result.files) files.push(file.key)
            for (const folder of result.folders) folders.push(folder.key)
            token = result.isTruncated ? result.nextToken : ''
          } while (token)
          return { files, folders }
        }),
      )
      for (const { files, folders } of listings) {
        allKeys.push(...files, ...folders)
        queue.push(...folders)
      }
    }
    return allKeys
  }
}

export { FileOperations }
