import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'vite'
import wasm from 'vite-plugin-wasm'
import { editferryWeb } from 'editferry/vite'

test('Vite shell selects built dependencies and named public files at the configured base', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'editferry-web-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'public'))
  const source = {
    'index.html': '<head><title>Shell</title></head><script type="module" src="./main.js"></script>',
    'other.html': '<head><title>Other</title></head><script type="module" src="./other.js"></script>',
    'other.js': 'document.title = "Other page"',
    'main.js': `import label from 'react-native'; import './style.css';
      const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = event => document.title = label + event.data;`,
    'style.css': 'body { color: red }',
    'label.js': 'export default "app alias"',
    'worker.js': 'import("./answer.wasm").then(({ answer }) => postMessage(EDITFERRY_TEST_WORKER + answer()))',
    'answer.wasm': Buffer.from('0061736d010000000105016000017f03020100070a0106616e7377657200000a06010400412a0b', 'hex'),
    'public/label.txt': 'Public shell asset',
    'public/records.json': '[]',
  }
  await Promise.all(Object.entries(source).map(([file, body]) => writeFile(path.join(root, file), body)))
  const options = (base = '/repairs/', outDir = 'output', offline = { entry: 'index.html', publicAssets: ['label.txt'] }) => ({
    root,
    configFile: false,
    base,
    logLevel: 'silent',
    resolve: { alias: [{ find: 'react-native', replacement: path.join(root, 'label.js') }] },
    optimizeDeps: { exclude: ['app-owned-exclude'] },
    build: {
      outDir,
      assetsDir: 'static',
      assetsInlineLimit: 0,
      cssCodeSplit: false,
      sourcemap: true,
      rollupOptions: { input: ['index.html', 'other.html'].map(file => path.join(root, file)) },
    },
    worker: {
      rollupOptions: { output: { entryFileNames: 'workers/[name]-[hash].js' } },
      plugins: () => [{
        name: 'app-worker',
        transform(code, id) {
          if (id.endsWith('/worker.js')) return code.replace('EDITFERRY_TEST_WORKER', '"app worker"')
        },
      }],
    },
    plugins: [{
      name: 'app-build',
      configResolved(config) {
        assert.ok(config.optimizeDeps.exclude.includes('app-owned-exclude'))
        assert.ok(config.optimizeDeps.exclude.includes('@powersync/web'))
      },
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'static/records.json', source: '[]' })
      },
    }, editferryWeb(offline ? { wasm, offline } : { wasm })],
  })
  const output = file => readFile(path.join(root, 'output', file), 'utf8')
  await build(options())
  const html = await output('index.html')
  const shell = await output('sw.js')
  assert.match(html, /src="\/repairs\/editferry-register\.js"/)
  assert.doesNotMatch(await output('other.html'), /editferry-register/)
  assert.match(shell, /\.\/static\/[^"/]+\.css/)
  assert.match(shell, /\.\/static\/answer-[^"/]+\.wasm/)
  assert.match(shell, /\.\/label\.txt/)
  assert.doesNotMatch(shell, /records\.json|other\.html|other-[\w-]+\.js|\.js\.map/)
  const worker = shell.match(/\.\/(workers\/worker-[^"/]+\.js)/)[1]
  assert.match(await output(worker), /app worker/)
  const main = html.match(/src="\/repairs\/(static\/index-[^"/]+\.js)"/)[1]
  assert.match(await output(main), /app alias/)

  // An installed app keeps its own caches when another app on the origin activates.
  const handlers = new Map()
  const scope = 'https://test.example/repairs/'
  const ownOldCache = `editferry-shell:${encodeURIComponent(scope)}:older`
  const siblingCache = `editferry-shell:${encodeURIComponent('https://test.example/repairs/other/')}:older`
  const unrelated = 'app-worker-cache'
  const currentCache = `editferry-shell:${encodeURIComponent(scope)}:${shell.match(/version = '([^']+)'/)[1]}`
  const keys = new Set([ownOldCache, siblingCache, unrelated, currentCache])
  const precached = new Set()
  runInNewContext(shell, {
    URL, Request,
    self: {
      registration: { scope },
      clients: { claim() {} },
      addEventListener(name, fn) { handlers.set(name, fn) },
    },
    caches: {
      keys: () => keys,
      delete: key => keys.delete(key),
      open: async () => ({
        addAll(requests) {
          for (const request of requests) {
            assert.equal(request.credentials, 'omit')
            assert.equal(request.redirect, 'error')
            precached.add(request.url)
          }
        },
        match: url => precached.has(url) ? url : undefined,
      }),
    },
  })
  for (const event of ['install', 'activate']) {
    await new Promise(resolve => handlers.get(event)({ waitUntil: resolve }))
  }
  assert.deepEqual([...keys], [siblingCache, unrelated, currentCache])
  function fetchShell(url, options = {}) {
    let response
    handlers.get('fetch')({
      request: { url, method: 'GET', mode: 'navigate', headers: new Headers(), ...options },
      respondWith: result => { response = result },
    })
    return response
  }
  assert.equal(await fetchShell(scope + '?from=app'), scope + 'index.html')
  assert.equal(await fetchShell(scope + 'index.html'), scope + 'index.html')
  assert.equal(fetchShell(scope + 'records.json'), undefined)
  assert.equal(fetchShell(scope + 'label.txt', { headers: new Headers({ authorization: 'fixture' }) }), undefined)
  assert.equal(fetchShell(scope, { method: 'POST' }), undefined)

  await writeFile(path.join(root, 'public/label.txt'), 'Changed shell asset')
  await build(options())
  assert.notEqual(await output('sw.js'), shell)
  await build(options('./', 'relative'))
  assert.match(await readFile(path.join(root, 'relative/index.html'), 'utf8'), /src="\.\/editferry-register\.js"/)

  await writeFile(path.join(root, 'public/sw.js'), '// App worker')
  await assert.rejects(build(options()), /would overwrite sw.js/)
  await build(options('/repairs/', 'output', false))
  assert.equal(await output('sw.js'), '// App worker')
  assert.doesNotMatch(await output('index.html'), /editferry-register/)
  for (const file of ['../records.json', '.env']) {
    assert.throws(() => editferryWeb({ wasm, offline: { entry: 'index.html', publicAssets: [file] } }), /public files/)
  }
})
