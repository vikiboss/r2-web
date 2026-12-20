import test from 'node:test'
import assert from 'node:assert/strict'
import { installStorage } from './setup.mjs'

installStorage()
const i18n = await import('../src/js/i18n.js')
const utils = await import('../src/js/utils.js')

i18n.setLang('en')

/** @param {string} name @param {string} [content] */
const fakeFile = (name, content = 'hello') => ({
  name,
  size: content.length,
  async arrayBuffer() {
    return new TextEncoder().encode(content).buffer
  },
})

test('applyFilenameTemplate keeps $ replacement sequences literal', async () => {
  const result = await utils.applyFilenameTemplate('[name]_[hash:6].[ext]', fakeFile('a$&b.png'))
  assert.match(result, /^a\$&b_[0-9a-f]{6}\.png$/)
})

test('applyFilenameTemplate normalizes template paths', async () => {
  const result = await utils.applyFilenameTemplate('/[date:YYYY/MM]//[name].[ext]/', fakeFile('photo.jpg'))
  assert.match(result, /^\d{4}\/\d{2}\/photo\.jpg$/)
  assert.equal(result.includes('//'), false)
})

test('applyFilenameTemplate falls back to the original name', async () => {
  assert.equal(await utils.applyFilenameTemplate('', fakeFile('a.txt')), 'a.txt')
  assert.equal(await utils.applyFilenameTemplate('/', fakeFile('a.txt')), 'a.txt')
})

test('t replaces every placeholder and keeps fallbacks', () => {
  i18n.I18N.en.__repeat = '{a}/{a}'
  assert.equal(i18n.t('__repeat', { a: 'x' }), 'x/x')
  assert.equal(i18n.t('__missing__'), '__missing__')
  delete i18n.I18N.en.__repeat
})

test('invalid languages are rejected', () => {
  assert.equal(i18n.isLang('en'), true)
  assert.equal(i18n.isLang('xx'), false)
  i18n.setLang('en')
  i18n.setLang(/** @type {any} */ ('xx'))
  assert.equal(i18n.getCurrentLang(), 'en')
})

test('getMimeType supports uppercase and dotfiles', () => {
  assert.equal(utils.getMimeType('dir/photo.JPG'), 'image/jpeg')
  assert.equal(utils.getMimeType('.env'), 'text/plain')
  assert.equal(utils.getMimeType('folder/.gitignore'), 'text/plain')
  assert.equal(utils.getMimeType('unknown.zzz'), 'application/octet-stream')
})

test('encodeS3Key encodes each path segment', () => {
  assert.equal(utils.encodeS3Key('a b/中文?.txt'), 'a%20b/%E4%B8%AD%E6%96%87%3F.txt')
})

test('filesystem helpers', () => {
  assert.equal(utils.extractFileName('a/b/name.txt'), 'name.txt')
  assert.equal(utils.extractFileName('a/b/'), 'b')
  assert.equal(utils.getExtension('archive.tar.gz'), 'gz')
  assert.equal(utils.getBaseName('a$&b.png'), 'a$&b')
  assert.equal(utils.getExtension('.env'), '')
})

test('error mapping', () => {
  assert.equal(utils.getErrorMessage(new Error('HTTP_401')), 'http401Error')
  assert.equal(utils.getErrorMessage(new Error('HTTP 500')), 'httpError')
  assert.equal(utils.getErrorMessage(new TypeError('Failed to fetch')), 'corsError')
  assert.equal(utils.getErrorMessage(new Error('boom')), 'networkError')
  assert.match(utils.getErrorText(new Error('HTTP 500')), /500/)
})

test('formatDate handles invalid input and all locales', () => {
  assert.equal(utils.formatDate(''), '—')
  assert.equal(utils.formatDate('not a date'), '—')
  for (const lang of /** @type {const} */ (['zh', 'zh_TW', 'en', 'ja'])) {
    i18n.setLang(lang)
    const value = utils.formatDate('2024-03-15T10:30:00Z')
    assert.equal(value.includes('Invalid Date'), false)
  }
  i18n.setLang('en')
})

test('escapeHtml escapes attribute-breaking characters', () => {
  assert.equal(utils.escapeHtml(`<img alt="a&'b">`), '&lt;img alt=&quot;a&amp;&#39;b&quot;&gt;')
})

test('runWithConcurrency preserves order and respects the limit', async () => {
  let active = 0
  let maxActive = 0
  const tasks = Array.from({ length: 8 }, (_, index) => async () => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, (8 - index) * 2))
    active--
    return index
  })
  const results = await utils.runWithConcurrency(tasks, 3)
  assert.equal(maxActive, 3)
  assert.deepEqual(
    results.map((result) => (result.status === 'fulfilled' ? result.value : null)),
    [0, 1, 2, 3, 4, 5, 6, 7],
  )
})

test('last directory is persisted per bucket and validated', () => {
  localStorage.clear()
  utils.saveLastPrefix('acc/demo', 'photos/2024')
  assert.equal(utils.getLastPrefix('acc/demo'), 'photos/2024/')
  assert.equal(utils.getLastPrefix('acc/other'), '')

  utils.saveLastPrefix('acc/other', 'docs/')
  assert.equal(utils.getLastPrefix('acc/demo'), 'photos/2024/')
  assert.equal(utils.getLastPrefix('acc/other'), 'docs/')

  utils.saveLastPrefix('acc/demo', '')
  assert.equal(utils.getLastPrefix('acc/demo'), '')

  localStorage.setItem('r2-manager-last-dir', '{"a":"/leading-slash/","b":123,"c":"relative"}')
  assert.equal(utils.getLastPrefix('a'), '')
  assert.equal(utils.getLastPrefix('b'), '')
  assert.equal(utils.getLastPrefix('c'), '')

  localStorage.setItem('r2-manager-last-dir', 'not json')
  assert.equal(utils.getLastPrefix('acc/demo'), '')
  localStorage.removeItem('r2-manager-last-dir')
})

test('upload Content-Type prefers known extension mappings', () => {
  assert.equal(utils.getUploadContentType('photo.JPG', ''), 'image/jpeg')
  assert.equal(utils.getUploadContentType('data.json', 'application/octet-stream'), 'application/json')
  assert.equal(utils.getUploadContentType('README', ''), 'text/plain')
  assert.equal(utils.getUploadContentType('unknown.zzz', 'application/x-custom'), 'application/x-custom')
  assert.equal(utils.getUploadContentType('no-extension', ''), 'application/octet-stream')
  assert.equal(utils.getMimeType('Dockerfile'), 'text/plain')
  assert.equal(utils.getMimeType('clip.woff2'), 'font/woff2')
})
