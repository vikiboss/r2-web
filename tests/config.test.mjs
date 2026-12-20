import test from 'node:test'
import assert from 'node:assert/strict'
import { installBrowserWindow } from './setup.mjs'

const { storage, window: fakeWindow } = installBrowserWindow()
const { ConfigManager, sanitizeConfig } = await import('../src/js/config-manager.js')

const validConfig = {
  accountId: 'acc',
  accessKeyId: 'key',
  secretAccessKey: 'secret',
  bucket: 'bucket',
}

test('sanitizeConfig keeps whitelisted fields and clamps concurrency', () => {
  const config = sanitizeConfig({
    bucket: 'b',
    unknown: 'drop-me',
    uploadConcurrency: 99,
    compressMode: 'bogus',
    bucketAccess: 'public',
  })
  assert.deepEqual(config, { bucket: 'b', uploadConcurrency: 6, bucketAccess: 'public' })
})

test('ConfigManager validates and caches configuration', () => {
  const manager = new ConfigManager()
  assert.equal(manager.isValid(), false)
  manager.save({ ...validConfig, uploadConcurrency: 4, evil: 'x' })
  assert.equal(manager.isValid(), true)
  assert.equal(manager.get().bucket, 'bucket')
  assert.equal('evil' in manager.get(), false)
  assert.equal(manager.get().uploadConcurrency, 4)
  assert.equal(JSON.parse(/** @type {string} */ (storage.getItem('r2-manager-config'))).evil, undefined)

  manager.clear()
  assert.equal(manager.isValid(), false)
})

test('malformed stored JSON does not throw', () => {
  storage.setItem('r2-manager-config', '{broken')
  const manager = new ConfigManager()
  assert.deepEqual(manager.get(), {})
  storage.removeItem('r2-manager-config')
})

test('share payload round-trips config and preferences', () => {
  storage.clear()
  const manager = new ConfigManager()
  manager.save({ ...validConfig, filenameTpl: '[name].[ext]' })
  storage.setItem('r2-manager-theme', 'dark')
  storage.setItem('r2-manager-lang', 'ja')
  storage.setItem('r2-manager-view', 'list')
  storage.setItem('r2-manager-sort-order', 'desc')

  const payload = manager.toBase64()
  storage.clear()
  const restored = new ConfigManager()
  assert.equal(restored.loadFromBase64(payload), true)
  assert.equal(restored.get().bucket, 'bucket')
  assert.equal(storage.getItem('r2-manager-theme'), 'dark')
  assert.equal(storage.getItem('r2-manager-lang'), 'ja')
  assert.equal(storage.getItem('r2-manager-view'), 'list')
  assert.equal(storage.getItem('r2-manager-sort-order'), 'desc')
})

test('invalid stored preferences in a share payload are ignored', () => {
  storage.clear()
  const payload = Buffer.from(
    JSON.stringify({ ...validConfig, theme: 'hacked', lang: 'xx', view: 'nope', density: 'loose' }),
  ).toString('base64')
  const manager = new ConfigManager()
  assert.equal(manager.loadFromBase64(payload), true)
  assert.equal(storage.getItem('r2-manager-theme'), null)
  assert.equal(storage.getItem('r2-manager-lang'), null)
  assert.equal(storage.getItem('r2-manager-view'), null)
  assert.equal(storage.getItem('r2-manager-density'), 'loose')
  assert.equal(manager.get().bucket, 'bucket')
})

test('malformed share payloads return false', () => {
  const manager = new ConfigManager()
  assert.equal(manager.loadFromBase64('not-base64!!!'), false)
  assert.equal(manager.loadFromBase64(btoa('null')), false)
  assert.equal(manager.loadFromBase64(btoa('[]')), false)
  assert.equal(manager.loadFromBase64(btoa('{"unknown":"x"}')), false)
})

test('share URL keeps credentials in the fragment, not the query string', () => {
  storage.clear()
  const manager = new ConfigManager()
  manager.save(validConfig)
  const shareUrl = new URL(manager.getShareUrl())
  assert.equal(shareUrl.searchParams.get('config'), null)
  assert.match(shareUrl.hash, /^#config=/)
  const hashParams = new URLSearchParams(shareUrl.hash.slice(1))
  const encoded = hashParams.get('config') ?? ''
  storage.clear()
  assert.equal(new ConfigManager().loadFromBase64(encoded), true)
  assert.equal(fakeWindow.location.href, shareUrl.toString().replace(/#.*$/, '') + '')
})
