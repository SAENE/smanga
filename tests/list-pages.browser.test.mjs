import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'
import { build } from 'vite'

const fixturePath = 'tests/fixtures/list-pages.html'
const fixtureManga = { mangaId: 1, mangaName: 'Shared manga', mangaCover: 'manga.webp', updateTime: '2025-01-01' }
const fixtureChapter = { chapterId: 1, mangaId: 1, chapterName: 'Shared chapter', chapterCover: 'chapter.webp', updateTime: '2025-02-01' }
const tagManga = Array.from({ length: 130 }, (_, index) => {
  const number = index + 1
  const tags = []
  if (number <= 65) tags.push('1')
  if (number >= 10 && number <= 95) tags.push('2')
  if (number >= 96) tags.push('205')
  return { mangaId: 1000 + number, mediaId: 1, mangaName: 'Result ' + number, tags }
})
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWioAAAAASUVORK5CYII=', 'base64')
const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css' }

function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  if (process.platform === 'win32') {
    return [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    ].find(existsSync)
  }
  if (process.platform === 'darwin') return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  return 'chromium'
}

async function eventually(check, message) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await check()) return
    await delay(50)
  }
  assert.fail(message)
}

function fixtureServer(outDir, requests, tagFixture, searchFixture) {
  const config = {
    coverCompress: { enabled: 1, profile: 'balanced', maxWidth: 480, maxHeight: 720, quality: 75, cacheEnabled: 1, cacheMaxMB: 1024, cacheEpoch: 1 },
    imageCompress: { enabled: 1, defaultProfile: 'balanced', customWidth: 1200, customQuality: 75 },
  }
  let operation
  let polled = 0
  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const endpoint = url.pathname.replace(/^\/api\//, '')
    if (url.pathname.startsWith('/api/')) {
      const params = Object.fromEntries(url.searchParams)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
      requests.push({ endpoint, ...params, body, method: request.method })
      const json = (data, status = 200) => response.writeHead(status, {
        'content-type': 'application/json',
      }).end(JSON.stringify({ code: status, data }))
      if (endpoint === 'image' || endpoint.startsWith('image/cover/')) {
        response.writeHead(200, { 'content-type': 'image/png' }).end(pixel)
        return
      }
      if (endpoint === 'serve-config') {
        if (request.method === 'PUT') {
          const [section, field] = body.key.split('.')
          if (field) config[section][field] = body.value
          else Object.assign(config[section], body.value)
        }
        return json(config)
      }
      if (endpoint === 'serve-config/cover-cache/refresh') {
        config.coverCompress.cacheEpoch++
        polled = 0
        operation = {
          running: true, mode: body.mode, total: 3, processed: 0, replaced: 0, skipped: 0, failed: 0,
          startedAt: new Date().toISOString(), finishedAt: null, cacheEpoch: config.coverCompress.cacheEpoch,
        }
        return json(operation, 202)
      }
      if (endpoint === 'serve-config/cover-cache/status') {
        if (operation?.running && ++polled > 1) {
          operation = { ...operation, running: false, processed: 3, replaced: 3, finishedAt: new Date().toISOString() }
        }
        return json(operation || { running: false, mode: null })
      }
      if (endpoint === 'image/cover-preview') {
        const dataUrl = 'data:image/png;base64,' + pixel.toString('base64')
        return json({
          mangaId: body.sampleOffset + 1, mangaName: 'Cover sample ' + (body.sampleOffset + 1),
          total: 2, sampleOffset: body.sampleOffset,
          originalWidth: 800, originalHeight: 1200, originalBytes: 89123, originalFormat: 'png', originalDataUrl: dataUrl,
          compressedWidth: body.maxWidth, compressedHeight: body.maxHeight, compressedBytes: 34012,
          compressedFormat: 'webp', compressedDataUrl: dataUrl, fallbackOriginal: false,
        })
      }
      if (endpoint === 'system-tools/directory-migration/recent') {
        return json([{ sourcePath: '/fixture/source', targetPath: '/fixture/target', lastUsedAt: '2025-01-01' }])
      }
      const page = Number(params.page || 1)
      const size = Number(params.pageSize || 10)
      const offset = (page - 1) * size
      const slice = (count, item) => Array.from(
        { length: Math.max(0, Math.min(size, count - offset)) }, (_, index) => item(offset + index + 1),
      )
      let list = []
      let count = 0
      if (endpoint === 'tag') {
        if (tagFixture.delay) await delay(tagFixture.delay)
        if (tagFixture.failed) return json(null, 503)
        list = Array.from({ length: 205 }, (_, index) => ({
          tagId: index + 1,
          tagName: 'Tag ' + (index + 1),
          mangaCount: tagManga.filter(manga => manga.tags.includes(String(index + 1))).length,
        })).filter(tag => !tagFixture.deleted.has(tag.tagId))
        count = list.length
      } else if (endpoint === 'user') {
        list = [
          { userId: 1, userName: 'Fixture admin', role: 'admin', mediaPermit: 'all' },
          { userId: 2, userName: 'Fixture reader', role: 'user', mediaPermit: 'limit' },
        ]
        count = 25
      } else if (endpoint === 'storage-root') {
        list = [{ storageRootId: 1, rootName: 'Fixture library', rootKey: 'test', rootPath: '/fixture', enabled: 1 }]
        count = 25
      } else if (endpoint === 'task') {
        list = [{ id: 'task-1', name: 'Fixture task', status: 'waiting', canRemove: true }]
        count = 1
      } else if (endpoint === 'p2p/group') {
        return json([{ groupNo: 'fixture', groupName: 'Fixture group', active: true }])
      } else if (endpoint === 'tags-manga') {
        const tags = (params.tagIds || '').split(',')
        const matching = tagManga.filter(manga => tags.every(tag =>
          !tagFixture.deleted.has(Number(tag)) && manga.tags.includes(tag),
        ))
        if (params.order === 'idDesc') matching.reverse()
        const available = matching.slice(0, tagFixture.limit)
        count = available.length
        list = available.slice(offset, offset + size).map(({ tags, ...manga }) => manga)
      } else if (endpoint === 'search-mangas' || endpoint === 'search-chapters') {
        const { searchText, order } = params
        const chapter = endpoint === 'search-chapters'
        await delay(searchFixture.delays.get(searchText) || 0)
        count = searchFixture.limits.get(searchText) ?? 180
        list = slice(count, number => {
          const id = order === 'idDesc' ? count + 1 - number : number
          return {
            mangaId: 3000 + id, mangaName: `${searchText} manga ${id}`, mediaId: 1,
            ...(chapter ? { chapterId: 4000 + id, chapterName: `${searchText} chapter ${id}`, browseType: 'flow' } : {}),
          }
        })
      } else if (endpoint === 'collect-manga') {
        count = 28
        list = slice(count, id => ({
          ...fixtureManga, collectId: id, mangaId: id,
          mangaName: id === 1 ? fixtureManga.mangaName : ('Long manga title '.repeat(10) + id),
          collectTime: '2025-03-01',
        }))
      } else if (endpoint === 'collect-chapter') {
        count = 18
        list = slice(count, id => ({
          ...fixtureChapter, collectId: id, chapterId: id, collectType: 'chapter',
          mangaName: fixtureManga.mangaName,
          chapterName: id === 1 ? fixtureChapter.chapterName : ('Long chapter title '.repeat(10) + id),
          collectTime: '2025-03-01',
        }))
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 200, list, count }))
      return
    }
    try {
      const file = resolve(outDir, '.' + decodeURIComponent(url.pathname))
      if (relative(outDir, file).startsWith('..')) return response.writeHead(404).end()
      const content = await readFile(file)
      response.writeHead(200, { 'content-type': mime[url.pathname.split('.').at(-1)] || 'application/octet-stream' }).end(content)
    } catch {
      response.writeHead(404).end()
    }
  })
}

async function connectDebugger(browser, profile) {
  let port
  await eventually(async () => {
    if (browser.exitCode !== null) assert.fail('Chrome exited before opening its debugger')
    try {
      port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]
      return Boolean(port)
    } catch { return false }
  }, 'Chrome DevTools port did not open')
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
  const socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl)
  await once(socket, 'open')
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data)
    const waiter = pending.get(reply.id)
    if (!waiter) return
    pending.delete(reply.id)
    if (reply.error) waiter.reject(new Error(reply.error.message))
    else waiter.resolve(reply.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text)
    return reply.result.value
  }
  return { send, evaluate, close: () => socket.close() }
}

test('list pages and image compression in Chrome', { timeout: 180_000 }, async t => {
  const executable = chromePath()
  assert.ok(executable, 'Set CHROME_PATH to Chrome, Chromium, or Edge')
  const temp = await mkdtemp(join(tmpdir(), 'smanga-browser-'))
  const outDir = join(temp, 'site')
  const profile = join(temp, 'browser')
  const requests = []
  const tagFixture = { deleted: new Set(), failed: false, delay: 0, limit: tagManga.length }
  const searchFixture = { limits: new Map(), delays: new Map() }
  const server = fixtureServer(outDir, requests, tagFixture, searchFixture)
  let browser
  let debuggerSession
  try {
    await build({
      configFile: false,
      logLevel: 'error',
      plugins: [
        {
          name: 'test-router',
          resolveId: id => id === '@/router' ? '\0fixture-router' : undefined,
          load: id => id === '\0fixture-router' ? 'export default { currentRoute: { value: {} }, push() {} }' : undefined,
        },
        vue(),
        Components({ dts: false, resolvers: [ElementPlusResolver()] }),
      ],
      resolve: { alias: { '@': resolve('src') } },
      css: { preprocessorOptions: { less: { additionalData: '@import "@/style/public.less";' } } },
      define: { 'import.meta.env.VITE_APP_PATH': JSON.stringify('/api') },
      build: { target: 'esnext', outDir, rollupOptions: { input: fixturePath }, minify: false },
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    browser = spawn(executable, [
      '--headless', '--disable-gpu', '--no-first-run', '--disable-extensions',
      '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' })
    const chromeError = new Promise((_, reject) => browser.once('error', reject))
    debuggerSession = await Promise.race([connectDebugger(browser, profile), chromeError])
    const { send, evaluate } = debuggerSession
    const evaluateUntil = (expression, message) => eventually(() => evaluate(expression), message)
    const show = name => evaluate('window.showPage(' + JSON.stringify(name) + ')')
    const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()')
    const change = (selector, value, event = 'input') => evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)})
      node.value = ${JSON.stringify(value)}
      node.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }))
    })()`)
    const calls = endpoint => requests.filter(request => request.endpoint === endpoint)
    const tagCalls = () => calls('tags-manga')
    const modernManga = '.tm-tag-list-grid .t-manga-card__name'
    const legacyManga = '.manga-list-box .manga-name'
    const nextTagPage = '.media-pager__adjacent:nth-child(3), .media-pager .btn-next'
    const showTags = (theme, mobile = true) => evaluate(`window.showTagRoute('${theme}', ${mobile})`)
    const firstTagManga = (selector, title) => evaluateUntil(
      `document.querySelector(${JSON.stringify(selector)})?.textContent.trim() === ${JSON.stringify(title)}`,
      title + ' did not render as first tag result',
    )
    const nextTagPageSize = async () => {
      const start = tagCalls().length
      await click(nextTagPage)
      await eventually(() => tagCalls().slice(start).some(call => call.page === '2'), 'Tag page two did not load')
      return Number(tagCalls().slice(start).find(call => call.page === '2').pageSize)
    }
    const openTagResult = async (selector, number) => {
      await click(selector)
      await evaluateUntil(
        `document.querySelector('.test-manga-detail')?.dataset.mangaId === '${1000 + number}'`,
        'The selected tag result did not open its detail route',
      )
    }
    const backToTags = () => evaluate('window.backFromDetail()')
    const searchManga = '.touch-dom .t-manga-card__name'
    const searchChapter = '.touch-dom .t-chapter-item__title'
    const searchBar = ':is(.ta-search-bar, .tb-search-bar, .td-search-bar)'
    const searchCalls = () => requests.filter(({ endpoint }) => endpoint === 'search-mangas' || endpoint === 'search-chapters')
    const showSearch = (theme, text, mobile = false) => evaluate(
      `window.showSearchRoute('${theme}', ${JSON.stringify(text)}, ${mobile})`,
    )
    const searchRequestsSince = index => searchCalls().slice(index).map(({ searchText, searchType, page, pageSize }) =>
      [searchText, searchType, Number(page), Number(pageSize)],
    )
    const waitForSearch = async (selector, text, type, page, size) => {
      await firstTagManga(selector, `${text} ${type} ${(page - 1) * size + 1}`)
      await evaluateUntil(
        `(() => {
          const pager = document.querySelector('.media-pager__input, .el-pager .is-active')
          return Number(pager?.value || pager?.textContent) === ${page}
        })()`,
        'Search pager did not show page ' + page,
      )
    }
    const nextSearchPage = async (selector, text, type, size, page = 2) => {
      await click(nextTagPage)
      await waitForSearch(selector, text, type, page, size)
    }
    const chooseSearchPageSize = async () => {
      await click('.el-pagination__sizes .el-select__wrapper')
      const option = '.el-select-dropdown__item:not(.is-selected)'
      await evaluateUntil(`[...document.querySelectorAll('${option}')].some(el => el.getClientRects().length)`, 'Page size picker did not open')
      await evaluate(`[...document.querySelectorAll('${option}')].find(el => el.getClientRects().length).click()`)
    }
    const openSearchResult = async (selector, page, size) => {
      await click(selector)
      const id = 3001 + (page - 1) * size
      await evaluateUntil(`document.querySelector('.test-manga-detail')?.dataset.mangaId === '${id}'`, 'Search result did not open its detail')
    }
    const pressEnter = (selector, event = 'keydown') => evaluate(
      `document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new KeyboardEvent('${event}', { key: 'Enter', bubbles: true }))`,
    )
    const viewport = (width, height) => send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: width < 768,
    })
    await viewport(390, 680)
    await send('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port + '/' + fixturePath })
    await evaluateUntil('document.querySelectorAll(".test-library [style*=blob]").length === 2', 'Library covers never loaded')

    await t.test('shows 205 labels, real paging, and resets the page when the filter changes', async () => {
      await showTags('A')
      await evaluateUntil('document.querySelectorAll(".tm-tag-chip").length === 205', 'Tags did not render')
      assert.equal(calls('tag').at(-1).nopage, 'true')
      assert.equal(calls('tags-manga').length, 0)
      await click('.tm-tag-chip')
      await evaluateUntil('document.querySelector(".media-pager__status")', 'Pager did not render')
      await delay(350)
      assert.equal(calls('tags-manga').length, 1)
      const first = calls('tags-manga')[0]
      assert.equal(first.page, '1')
      assert.notEqual(first.pageSize, '24')
      assert.match(await evaluate('document.querySelector(".tm-tag-list-result-head").textContent'), /65/)
      await click('.media-pager__adjacent:nth-child(3)')
      await evaluateUntil('document.querySelector(".tm-tag-list-grid .t-manga-card__name")?.textContent === "Result ' + (Number(first.pageSize) + 1) + '"', 'Second page did not render')
      assert.equal(calls('tags-manga').at(-1).page, '2')
      await click('.tm-tag-chip:nth-child(205)')
      await evaluateUntil('document.querySelector(".tm-tag-list-empty")?.textContent.includes("暂无漫画")',
        'Disjoint tag selections did not render an empty intersection')
      assert.equal(calls('tags-manga').at(-1).page, '1')
      assert.equal(calls('tags-manga').at(-1).tagIds, '1,205')
      await click('.tm-tag-filter-bar__clear')
    })

    await t.test('modern tag routes restore the intersection, sort and second page in themes A, B and D', async () => {
      for (const [theme, width, height] of [['A', 390, 680], ['B', 1135, 920], ['D', 1200, 870]]) {
        await show('library')
        await viewport(width, height)
        await showTags(theme, width < 768)
        await evaluateUntil('document.querySelectorAll(".tm-tag-chip").length === 205', theme + ' tag route did not render')
        assert.equal(await evaluate('document.querySelectorAll(".tm-tag-chip--active").length'), 0)
        await click('.tm-tag-chip:nth-child(1)')
        await evaluateUntil('Boolean(document.querySelector(".media-pager"))', 'Single tag did not load')
        await click('.tm-tag-chip:nth-child(2)')
        await evaluateUntil('document.querySelector(".tm-tag-list-result-head").textContent.includes("(56)")', 'The two-tag intersection did not render')
        assert.match(await evaluate('document.querySelector(".tm-tag-filter-bar__hint").textContent'), /同时匹配/)

        const order = theme === 'B' ? 'id' : 'idDesc'
        await change('.tm-sort-select', order, 'change')
        await firstTagManga(modernManga, 'Result ' + (order === 'id' ? 10 : 65))
        const pageSize = await nextTagPageSize()
        const secondPageFirst = order === 'id' ? 10 + pageSize : 65 - pageSize
        await firstTagManga(modernManga, 'Result ' + secondPageFirst)
        await openTagResult(modernManga, secondPageFirst)

        const start = tagCalls().length
        tagFixture.delay = 180
        try {
          await backToTags()
          await firstTagManga(modernManga, 'Result ' + secondPageFirst)
        } finally {
          tagFixture.delay = 0
        }
        const restored = tagCalls().slice(start)
        assert.deepEqual(restored.map(({ tagIds, order, page, pageSize }) => ({ tagIds, order, page, pageSize })), [{
          tagIds: '1,2', order, page: '2', pageSize: String(pageSize),
        }])
        assert.equal(await evaluate('document.querySelectorAll(".tm-tag-chip:nth-child(-n+2).tm-tag-chip--active").length'), 2)
        assert.equal(await evaluate('document.querySelector(".tm-sort-select").value'), order)
        assert.equal(await evaluate('document.querySelector(".media-pager__input, .el-pager .is-active").value || document.querySelector(".el-pager .is-active").textContent.trim()'), '2')

        await click('.tm-tag-chip:nth-child(2)')
        await firstTagManga(modernManga, 'Result ' + (order === 'id' ? 1 : 65))
        assert.equal(tagCalls().at(-1).page, '1')
        assert.equal(tagCalls().at(-1).tagIds, '1')
        await click('.tm-tag-filter-bar__clear')
        assert.equal(await evaluate('document.querySelectorAll(".tm-tag-chip--active, .tm-tag-list-grid .t-manga-card").length'), 0)
        await show('library')
        await showTags(theme, width < 768)
        await evaluateUntil('document.querySelectorAll(".tm-tag-chip").length === 205', 'Cleared tag route did not remount')
        assert.equal(await evaluate('document.querySelectorAll(".tm-tag-chip--active").length'), 0)
      }
    })

    await t.test('modern tag restore prunes unavailable IDs after success and retains them on failure', async () => {
      await click('.tm-tag-chip:nth-child(1)')
      await evaluateUntil('Boolean(document.querySelector(".media-pager"))', 'First tag did not load')
      await click('.tm-tag-chip:nth-child(2)')
      await firstTagManga(modernManga, 'Result 65')
      await openTagResult(modernManga, 65)

      tagFixture.failed = true
      const start = tagCalls().length
      try {
        await backToTags()
        await firstTagManga(modernManga, 'Result 65')
        assert.deepEqual(tagCalls().slice(start).map(call => call.tagIds), ['1,2'])
      } finally {
        tagFixture.failed = false
      }

      await openTagResult(modernManga, 65)
      tagFixture.deleted.add(2)
      try {
        const start = tagCalls().length
        await backToTags()
        await firstTagManga(modernManga, 'Result 65')
        assert.deepEqual(tagCalls().slice(start).map(call => call.tagIds), ['1'])
        assert.equal(await evaluate('document.querySelectorAll(".tm-tag-chip--active").length'), 1)

        await openTagResult(modernManga, 65)
        tagFixture.deleted.add(1)
        const emptyStart = tagCalls().length
        await backToTags()
        await evaluateUntil('document.querySelectorAll(".tm-tag-chip").length === 203', 'Remaining tags did not render')
        assert.equal(await evaluate('document.querySelectorAll(".tm-tag-chip--active, .tm-tag-list-grid .t-manga-card, .media-pager").length'), 0)
        assert.equal(tagCalls().length, emptyStart)
      } finally {
        tagFixture.deleted.clear()
      }
    })

    await t.test('loads each collection tab once and reuses the library cover cache', async () => {
      for (const [name, width, height] of [['a', 390, 680], ['b', 1135, 920], ['d', 1200, 870]]) {
        await viewport(width, height)
        const mangaStart = calls('collect-manga').length
        const chapterStart = calls('collect-chapter').length
        await show(name)
        await evaluateUntil('Boolean(document.querySelector(".touch-dom .t-cover[style*=blob]"))', 'Manga collection covers did not render')
        await delay(400)
        assert.equal(calls('collect-manga').length - mangaStart, 1, name + ' manga requests')
        assert.equal(calls('image/cover/manga/1').length, 1, name + ' manga cover cache')
        await click('.t-tab:nth-child(2)')
        await evaluateUntil('Boolean(document.querySelector(".t-chapter-item .t-cover[style*=blob]"))', 'Chapter collection covers did not render')
        await delay(400)
        assert.equal(calls('collect-chapter').length - chapterStart, 1, name + ' chapter requests')
        assert.equal(calls('image/cover/chapter/1').length, 1, name + ' chapter cover cache')
      }
    })

    await t.test('legacy collections recover their own page and reload on chapter sort', async () => {
      await evaluate('window.configureLegacy()')
      let start = calls('collect-manga').length
      await show('legacy')
      await evaluateUntil('Boolean(document.querySelector(".manga-list .media-pager"))', 'Legacy manga collection did not render')
      assert.deepEqual(calls('collect-manga').slice(start).map(call => call.page), ['1'])
      await show('library')
      await evaluate('window.setLegacyRestore(99)')
      start = calls('collect-manga').length
      await show('legacy')
      await evaluateUntil('Boolean(document.querySelector(".manga-list .media-pager"))', 'Legacy restored page did not render')
      assert.deepEqual(calls('collect-manga').slice(start).map(call => call.page), ['99', '3'])
      await click('.tabs-item:nth-child(2)')
      await evaluateUntil('Boolean(document.querySelector(".chapter-list .media-pager"))', 'Legacy chapter collection did not render')
      const chapterStart = calls('collect-chapter').length
      await evaluate('window.reverseChapterOrder()')
      await eventually(() => calls('collect-chapter').length > chapterStart, 'Legacy chapter sort did not reload')
      assert.equal(calls('collect-chapter').at(-1).order, 'nameDesc')
    })

    await t.test('legacy tags restore selected tags and page, clamp a shortened list, and reset on change', async () => {
      await viewport(390, 680)
      await showTags('Legacy')
      await evaluateUntil('document.querySelectorAll(".el-check-tag").length === 205', 'Legacy tags did not render')
      await click('.el-check-tag')
      await evaluateUntil('Boolean(document.querySelector(".media-pager__adjacent"))', 'Legacy tag pager did not render')
      await click('.el-check-tag:nth-child(2)')
      await firstTagManga(legacyManga, 'Result 10')
      const pageSize = await nextTagPageSize()
      const secondPageFirst = 10 + pageSize
      await firstTagManga(legacyManga, 'Result ' + secondPageFirst)
      await openTagResult(legacyManga, secondPageFirst)
      let start = tagCalls().length
      await backToTags()
      await firstTagManga(legacyManga, 'Result ' + secondPageFirst)
      assert.deepEqual(tagCalls().slice(start).map(call => [call.tagIds, call.page, call.pageSize]), [['1,2', '2', String(pageSize)]])
      assert.equal(await evaluate('document.querySelectorAll(".el-check-tag:nth-child(-n+2).is-checked").length'), 2)
      assert.equal(await evaluate('document.querySelector(".media-pager__input").value'), '2')

      await click('.el-check-tag:nth-child(2)')
      await firstTagManga(legacyManga, 'Result 1')
      assert.deepEqual([tagCalls().at(-1).tagIds, tagCalls().at(-1).page], ['1', '1'])
      await click('.el-check-tag:nth-child(2)')
      await firstTagManga(legacyManga, 'Result 10')
      await click(nextTagPage)
      await firstTagManga(legacyManga, 'Result ' + secondPageFirst)
      await openTagResult(legacyManga, secondPageFirst)
      tagFixture.deleted.add(2)
      tagFixture.limit = 1
      try {
        start = tagCalls().length
        await backToTags()
        await firstTagManga(legacyManga, 'Result 1')
        assert.deepEqual(tagCalls().slice(start).map(call => [call.tagIds, call.page, call.pageSize]), [
          ['1', '2', String(pageSize)], ['1', '1', String(pageSize)],
        ])
        assert.equal(await evaluate('document.querySelectorAll(".el-check-tag.is-checked").length'), 1)
        assert.equal(await evaluate('document.querySelector(".media-pager__input").value'), '1')
      } finally {
        tagFixture.deleted.clear()
        tagFixture.limit = tagManga.length
      }
    })

    await t.test('modern search restores manga page two in all themes and preserves a manual page size', async () => {
      for (const [theme, width, height] of [['A', 390, 680], ['B', 1280, 860], ['D', 1280, 860]]) {
        await viewport(width, height)
        const text = 'restored-' + theme
        await showSearch(theme, text, width < 768)
        await firstTagManga(searchManga, text + ' manga 1')
        let size = Number(searchCalls().at(-1).pageSize)
        if (theme === 'B') {
          const start = searchCalls().length
          await chooseSearchPageSize()
          await eventually(() => searchCalls().length > start, 'Manual search page size was not sent')
          const chosen = Number(searchCalls().at(-1).pageSize)
          assert.notEqual(chosen, size)
          size = chosen
          await waitForSearch(searchManga, text, 'manga', 1, size)
        }
        await nextSearchPage(searchManga, text, 'manga', size)
        await openSearchResult(searchManga, 2, size)
        if (theme === 'B') await viewport(1120, 720)
        const start = searchCalls().length
        await backToTags()
        await waitForSearch(searchManga, text, 'manga', 2, size)
        assert.deepEqual(searchRequestsSince(start), [[text, 'manga', 2, size]])

        if (theme === 'B') {
          await openSearchResult(searchManga, 2, size)
          const requestStart = searchCalls().length
          await change('.sb-search input', text)
          await pressEnter('.sb-search input')
          await firstTagManga(searchManga, text + ' manga 1')
          assert.equal(searchRequestsSince(requestStart)[0][2], 1)
        }
      }
    })

    await t.test('modern search anchors resized pages, clamps stale results and restores the chapter tab', async () => {
      await viewport(390, 680)
      const text = 'anchor'
      await showSearch('A', text, true)
      await firstTagManga(searchManga, text + ' manga 1')
      const size = Number(searchCalls().at(-1).pageSize)
      await nextSearchPage(searchManga, text, 'manga', size)
      await nextSearchPage(searchManga, text, 'manga', size, 3)
      await openSearchResult(searchManga, 3, size)
      await viewport(600, 680)
      const start = searchCalls().length
      await backToTags()
      await eventually(() => searchCalls().length > start, 'Resized search did not load')
      const newSize = Number(searchCalls()[start].pageSize)
      assert.notEqual(newSize, size)
      const anchored = Math.floor(2 * size / newSize) + 1
      await waitForSearch(searchManga, text, 'manga', anchored, newSize)
      assert.deepEqual(searchRequestsSince(start), [[text, 'manga', anchored, newSize]])

      const clamp = 'clamp'
      await change(searchBar + ' input', clamp)
      const submit = searchCalls().length
      await click(searchBar + ' button')
      await firstTagManga(searchManga, clamp + ' manga 1')
      assert.deepEqual(searchRequestsSince(submit), [[clamp, 'manga', 1, newSize]])
      await nextSearchPage(searchManga, clamp, 'manga', newSize)
      await nextSearchPage(searchManga, clamp, 'manga', newSize, 3)
      await openSearchResult(searchManga, 3, newSize)
      searchFixture.limits.set(clamp, newSize + 1)
      const clamping = searchCalls().length
      await backToTags()
      await waitForSearch(searchManga, clamp, 'manga', 2, newSize)
      assert.deepEqual(searchRequestsSince(clamping), [[clamp, 'manga', 3, newSize], [clamp, 'manga', 2, newSize]])

      await openSearchResult(searchManga, 2, newSize)
      await evaluate('window.changeMangaSearchOrder("id")')
      await backToTags()
      await waitForSearch(searchManga, clamp, 'manga', 1, newSize)
      assert.equal(searchCalls().at(-1).order, 'id')

      await click('.t-tab:nth-child(2)')
      await firstTagManga(searchChapter, clamp + ' chapter 1')
      const chapterText = 'chapter-results'
      await evaluate(`window.changeSearchKeyword('${chapterText}')`)
      await firstTagManga(searchChapter, chapterText + ' chapter 1')
      const chapterSize = Number(searchCalls().at(-1).pageSize)
      await nextSearchPage(searchChapter, chapterText, 'chapter', chapterSize)
      await click(searchChapter)
      await evaluateUntil('Boolean(document.querySelector(".test-reader"))', 'Reader did not open from chapter search')
      const chapterStart = searchCalls().length
      await backToTags()
      await waitForSearch(searchChapter, chapterText, 'chapter', 2, chapterSize)
      assert.deepEqual(searchRequestsSince(chapterStart), [[chapterText, 'chapter', 2, chapterSize]])

      await backToTags()
      await firstTagManga(searchChapter, clamp + ' chapter 1')
      assert.equal(searchCalls().at(-1).page, '1')
    })

    await t.test('legacy search restores a manual size, clamps old pages, and resets on submit, type change or clear', async () => {
      await viewport(1280, 860)
      const text = 'legacy-search'
      await showSearch('Legacy', text)
      await firstTagManga(legacyManga, text + ' manga 1')
      const start = searchCalls().length
      await chooseSearchPageSize()
      await eventually(() => searchCalls().length > start, 'Legacy manual page size was not sent')
      const size = Number(searchCalls().at(-1).pageSize)
      assert.notEqual(size, Number(searchCalls()[start - 1].pageSize))
      await waitForSearch(legacyManga, text, 'manga', 1, size)
      await nextSearchPage(legacyManga, text, 'manga', size)
      await openSearchResult(legacyManga, 2, size)
      const restored = searchCalls().length
      await backToTags()
      await waitForSearch(legacyManga, text, 'manga', 2, size)
      assert.deepEqual(searchRequestsSince(restored), [[text, 'manga', 2, size]])

      await nextSearchPage(legacyManga, text, 'manga', size, 3)
      await openSearchResult(legacyManga, 3, size)
      searchFixture.limits.set(text, size + 1)
      const clamping = searchCalls().length
      await backToTags()
      await waitForSearch(legacyManga, text, 'manga', 2, size)
      assert.deepEqual(searchRequestsSince(clamping), [[text, 'manga', 3, size], [text, 'manga', 2, size]])
      await openSearchResult(legacyManga, 2, size)
      await change('.test-manga-detail .search-input .el-input__inner', text)
      await click('.test-manga-detail .search-input .el-input-group__append button')
      await firstTagManga(legacyManga, text + ' manga 1')
      assert.equal(searchCalls().at(-1).page, '1')
      const currentSize = Number(searchCalls().at(-1).pageSize)
      await nextSearchPage(legacyManga, text, 'manga', currentSize)
      await click('.search-btn')
      await waitForSearch(legacyManga, text, 'manga', 1, currentSize)
      await nextSearchPage(legacyManga, text, 'manga', currentSize)
      await click('.search-select .el-select__wrapper')
      await evaluateUntil('[...document.querySelectorAll(".el-select-dropdown__item")].some(el => el.textContent.includes("章节") && el.getClientRects().length)', 'Search type menu did not open')
      await evaluate('[...document.querySelectorAll(".el-select-dropdown__item")].find(el => el.textContent.includes("章节") && el.getClientRects().length).click()')
      await evaluateUntil('Boolean(document.querySelector(".search .chapter-list-box > *"))', 'Chapter search did not render')
      assert.deepEqual([searchCalls().at(-1).searchType, searchCalls().at(-1).page], ['chapter', '1'])
      assert.notEqual(Number(searchCalls().at(-1).pageSize), size)

      await change('.search-input input', '   ')
      const beforeEmpty = searchCalls().length
      await pressEnter('.search-input input', 'keyup')
      await evaluateUntil('Boolean(document.querySelector(".search .chapter-list-box")) && !document.querySelector(".search .chapter-list-box > *")', 'Empty search left the page loading')
      assert.equal(searchCalls().length, beforeEmpty)

      searchFixture.delays.set('slow-search', 500)
      await change('.search-input input', 'slow-search')
      await click('.search-btn')
      await eventually(() => searchCalls().at(-1).searchText === 'slow-search', 'Slow search did not start')
      await change('.search-input input', 'fast-search')
      await click('.search-btn')
      await evaluateUntil('document.querySelector(".search .chapter-list-box")?.textContent.includes("fast-search")', 'Latest chapter search did not render')
      await delay(550)
      assert.match(await evaluate('document.querySelector(".search .chapter-list-box").textContent'), /fast-search/)
    })

    await t.test('estimates image size by pixel area and quality in the production module', async () => {
      const balanced = await evaluate('window.estimateCompressionSize(480, 75, 720)')
      const compact = await evaluate('window.estimateCompressionSize(360, 65, 540)')
      const high = await evaluate('window.estimateCompressionSize(600, 85, 900)')
      const reader = await evaluate('window.estimateCompressionSize(1200, 75)')
      const fourfold = await evaluate('window.estimateCompressionSize(960, 75, 1440)')
      assert.ok(compact.maxKB < balanced.maxKB && balanced.maxKB < high.maxKB)
      assert.ok(Math.abs(fourfold.maxKB / balanced.maxKB - 4) < 0.1)
      assert.ok(balanced.minKB >= 25 && balanced.maxKB <= 65)
      assert.ok(reader.minKB >= 90 && reader.maxKB <= 260)
    })

    await t.test('validates custom cover settings, previews unsaved values and polls replacement progress', async () => {
      await show('coverSettings')
      const select = '.cover-compression-settings select'
      await evaluateUntil(`document.querySelector('${select}')?.value === 'balanced' && !document.querySelector('fieldset')?.disabled`, 'Cover settings did not load')
      await change(select, 'custom', 'change')
      const width = '.compression-size-inputs input[min="160"]'
      await change(width, '159')
      assert.ok(await evaluate('document.querySelector(".cover-compression-settings button[type=submit]").disabled'))
      await change(width, '520')
      await click('.cover-actions button:first-child')
      await evaluateUntil('document.querySelectorAll(".cover-preview-grid img").length === 2', 'Cover preview did not render')
      assert.equal(calls('image/cover-preview').at(-1).body.maxWidth, 520)
      assert.equal(calls('serve-config').filter(call => call.method === 'PUT').length, 0)
      await click('.cover-actions button:nth-child(2)')
      await evaluateUntil('document.querySelector(".cover-preview-grid")?.parentElement.getAttribute("aria-label") === "Cover sample 2"', 'Cover sample did not change')
      await click('.cover-compression-settings button[type=submit]')
      await eventually(() => calls('serve-config').some(call => call.method === 'PUT' && call.body.value.maxWidth === 520), 'Cover custom settings were not saved')
      await evaluateUntil('!document.querySelector(".cover-replace").disabled', 'Cover settings did not finish saving')
      await click('.cover-replace')
      await evaluateUntil('document.querySelector(".cover-progress progress")?.value === 3', 'Replacement progress never finished')
      const coversBefore = calls('image/cover/manga/1').length
      await show('library')
      await eventually(() => calls('image/cover/manga/1').length === coversBefore + 1, 'Cover settings did not invalidate the old cache')
      await evaluateUntil('Boolean(document.querySelector(".test-library .t-manga-card__cover[style*=blob]"))', 'New cover did not load')
      await evaluate('window.bumpCoverEpoch()')
      await eventually(() => calls('image/cover/manga/1').length === coversBefore + 2, 'Epoch alone did not invalidate the cache')
    })

    await t.test('applies custom server, user, and temporary reader settings without mixing cache entries', async () => {
      await show('readerAdmin')
      await evaluateUntil('!document.querySelector(".reader-compression-settings").disabled', 'Reader settings did not load')
      await change('.reader-compression-settings select', 'custom', 'change')
      await change('.compression-size-inputs input[min="400"]', '900')
      await click('.reader-custom button')
      await eventually(() => calls('serve-config').some(call => call.method === 'PUT' && call.body.value.customWidth === 900), 'Reader server default was not saved')
      await evaluateUntil('!document.querySelector(".reader-compression-settings").disabled', 'Reader settings did not finish saving')
      await show('readerPreferences')
      await eventually(() => calls('image').at(-1)?.body.width === 900, 'Reader did not inherit server dimensions')
      await change('.reader-quality-select select', 'custom', 'change')
      await change('.compression-size-inputs input[min="400"]', '399')
      assert.ok(await evaluate('document.querySelector(".reader-custom button").disabled'))
      await change('.compression-size-inputs input[min="400"]', '1000')
      await click('.reader-custom button')
      await eventually(() => calls('image').at(-1)?.body.width === 1000, 'Reader did not use the saved preference')
      await show('reader')
      const start = calls('image').length
      await change('.compression-size-inputs input[min="40"]', '90')
      await delay(100)
      assert.equal(calls('image').length, start)
      await click('.reader-custom button')
      await eventually(() => calls('image').at(-1)?.body.quality === 90, 'Reader did not reload on quality-only change')
      assert.equal(calls('image').at(-1).body.width, 1000)
    })

    await t.test('shows selected reader parameters, server inheritance and all custom references', async () => {
      await show('readerAdmin')
      const admin = '.reader-compression-settings select'
      const hint = '.reader-quality-hint'
      const readHint = () => evaluate(`document.querySelector('${hint}').textContent`)
      for (const [profile, width, quality] of [['high', 1600, 85], ['balanced', 1200, 75], ['compact', 800, 65]]) {
        await change(admin, profile, 'change')
        await evaluateUntil(`!document.querySelector('.reader-compression-settings').disabled && document.querySelector('${hint}')?.textContent.includes('${width} px · WebP ${quality}')`, 'Preset hint did not update')
        assert.match(await readHint(), /KB/)
      }
      await change(admin, 'original', 'change')
      await evaluateUntil('!document.querySelector(".reader-compression-settings").disabled', 'Original setting did not save')
      assert.match(await readHint(), /原始尺寸|original dimensions|原始尺寸與格式/)
      await change(admin, 'custom', 'change')
      assert.match(await readHint(), /1600 px.*WebP 85.*1200 px.*WebP 75.*800 px.*WebP 65/s)

      await show('readerPreferences')
      await change('.reader-quality-select select', 'default', 'change')
      for (const [profile, enabled, width, quality, expected] of [
        ['custom', 1, 1060, 77, /1060 px.*WebP 77/s],
        ['balanced', 1, 1060, 77, /1200 px.*WebP 75/s],
        ['original', 1, 1060, 77, /原始尺寸|original dimensions/],
        ['custom', 0, 1060, 77, /原始尺寸|original dimensions/],
      ]) {
        await evaluate(`window.showServerReaderProfile(${JSON.stringify(profile)}, ${enabled}, ${width}, ${quality})`)
        assert.match(await readHint(), expected)
      }
      await change('.reader-quality-select select', 'custom', 'change')
      assert.match(await readHint(), /1600 px.*WebP 85.*1200 px.*WebP 75.*800 px.*WebP 65/s)
    })

    await t.test('legacy server settings show the new cover form without the old poster threshold', async () => {
      await show('legacyServer')
      await evaluateUntil('Boolean(document.querySelector(".setting-card .cover-compression-settings"))', 'Legacy cover settings did not render')
      assert.doesNotMatch(await evaluate('document.querySelector("#app").textContent'), /封面压缩大小|扫描阈值以 KB/)
    })

    await t.test('all management routes have dark, readable surfaces in each desktop and mobile theme', async () => {
      const destinations = {
        users: '.rt-table-wrap, .rt-pager button, .ta-btn-ghost',
        media: '.rt-table-wrap, .ta-btn-ghost',
        manga: '.rt-table-wrap, .ta-search-box input',
        chapters: '.rt-table-wrap, .ta-search-box input',
        paths: '.rt-table-wrap, .ta-search-box input',
        'storage-roots': '.srm-card, .srm-note, .srm-search input, .srm-btn-secondary, .srm-pager button',
        bookmarks: '.rt-table-wrap, .ta-btn-ghost',
        tags: '.rt-table-wrap, .ta-btn-ghost',
        compress: '.rt-table-wrap, .ta-btn-ghost',
        jobs: '.rt-table-wrap, .ta-btn-ghost, .ta-badge-wait',
        'system-tools': '.dmt-card, .dmt-note, .dmt-path-row input, .dmt-btn-secondary, .dmt-mirror, .dmt-recent-list',
        sync: '.rt-table-wrap, .ta-btn-ghost',
        share: '.rt-table-wrap, .ta-btn-ghost',
        p2p: '.rt-table-wrap, .ta-btn-ghost, .ta-tab',
        server: '.ta-card, .ta-form select, .cover-compression-settings select, .reader-compression-settings select',
        wiki: '.ta-content, .ta-tab, .ta-version',
      }
      const assertDark = async (selector, label) => {
        const styles = await evaluate(`(() => {
          const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
            .filter(node => node.getClientRects().length && getComputedStyle(node).visibility !== 'hidden');
          const rgb = color => color.match(/[0-9.]+/g)?.map(Number) || [];
          const lum = raw => [0.2126,0.7152,0.0722].reduce((sum, weight, i) => {
            const n = raw[i]/255;
            return sum + weight * (n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4);
          }, 0);
          return nodes.map(node => {
            const fore = getComputedStyle(node).color;
            let bg = [];
            for (let item = node; item; item = item.parentElement) {
              bg = rgb(getComputedStyle(item).backgroundColor);
              if (bg.length === 3 || bg[3] >= .98) break;
            }
            const text = lum(rgb(fore));
            const background = lum(bg);
            return { node: node.className || node.localName, fore, bg, background, contrast: (Math.max(text, background)+.05)/(Math.min(text, background)+.05) };
          })
        })()`)
        assert.ok(styles.length, label + ' did not render a checked surface')
        for (const style of styles) {
          assert.ok(style.background < 0.25, label + ' light background ' + JSON.stringify(style))
          assert.ok(style.contrast >= 4.5, label + ' weak contrast ' + JSON.stringify(style))
        }
      }

      const errors = []
      for (const theme of ['A', 'B', 'D']) {
        for (const [width, height, mobile] of [[1280, 900, false], [390, 780, true]]) {
          const themeSelector = { A: '.sa-dark', B: '.tb-dark', D: '.sd-dark' }[theme]
          await viewport(width, height)
          const showManagement = async (name, selector) => {
            await evaluate(`window.showManagement('${theme}', '${name}', ${mobile})`)
            await evaluateUntil(`Boolean(document.querySelector('${themeSelector}')) && Boolean(document.querySelector(${JSON.stringify(selector)}))`, theme + ' did not render ' + name)
          }
          for (const [section, selector] of Object.entries(destinations)) {
            try {
              // Wait for the previous route to unmount even though most share the same classes.
              await showManagement(section, selector)
              await delay(90)
              await assertDark(selector, `${theme} ${width} ${section}`)
              if (section === 'server') {
                assert.doesNotMatch(await evaluate('document.querySelector(".ta-manage-page").textContent'), /封面压缩大小|扫描阈值以 KB/)
                await evaluateUntil('Boolean(document.querySelector(".cover-replace + button:enabled"))', 'Cover settings did not load')
                await click('.cover-replace + button')
                await evaluateUntil('Boolean(document.querySelector("body > .el-overlay .el-message-box"))', 'Teleported cover dialog did not render')
                await assertDark('body > .el-overlay .el-message-box', `${theme} ${width} teleported dialog`)
                await click('.el-message-box__btns button:first-child')
              } else if (section === 'storage-roots') {
                await click('.srm-actions .srm-btn-primary')
                await assertDark('.srm-dialog, .srm-preset, .srm-form input:not([type=checkbox])', `${theme} ${width} storage dialog`)
                await click('.srm-close')
              } else if (section === 'wiki') {
                await click('.ta-tabs button:nth-child(5)')
                await assertDark('.storage-root-guide pre, .storage-root-guide figcaption', `${theme} ${width} storage guide`)
              } else if (section === 'jobs') {
                await click('.rt-table .ta-btn-sm')
                await assertDark('.ta-dialog, .ta-code-block', `${theme} ${width} job detail`)
                await click('.ta-dialog-close')
              } else if (section === 'users') {
                await assertDark(mobile ? '.rt-table tbody tr' : '.rt-table th', `${theme} ${width} user rows`)
                await click('.ta-page-actions .ta-btn-primary')
                await assertDark('.ta-dialog, .ta-dialog input:not([type=checkbox])', `${theme} ${width} user dialog`)
                await click('.ta-dialog-close')
              }
            } catch (error) {
              errors.push(`${theme} ${width} ${section}: ${error.message}`)
              await evaluate('document.querySelector(".el-message-box__btns button:first-child")?.click()')
            }
          }
          if (theme === 'D') {
            await showManagement('', '.td-manage-content')
            await assertDark('.td-manage-content, .td-manage-card, .td-tab', `${theme} ${width} management landing`)
          }
        }
      }
      assert.deepEqual(errors, [], errors.join('\n'))
      await evaluate("window.showManagement('D', 'server', false, false)")
      await evaluateUntil('!document.documentElement.classList.contains("smanga-dark-ui")', 'Light mode did not reset the global dialog theme')
    })
  } catch (error) {
    t.diagnostic(String(error.stack || error))
    throw error
  } finally {
    debuggerSession?.close()
    if (browser?.pid && browser.exitCode === null) {
      const done = once(browser, 'close')
      browser.kill()
      await done
    }
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(temp, { recursive: true, force: true, maxRetries: 5 })
  }
})
