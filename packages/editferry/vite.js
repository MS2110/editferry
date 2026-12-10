import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

const workerName = 'sw.js'
const registerName = 'editferry-register.js'
const register = `
if (isSecureContext && /^https?:$/.test(location.protocol) && 'serviceWorker' in navigator) {
  const url = new URL(${JSON.stringify(workerName)}, document.currentScript.src);
  navigator.serviceWorker.register(url).catch(error => {
    if (navigator.onLine) console.warn('Editferry could not register its offline shell:', error);
  });
}
`

export function editferryWeb({ wasm, offline }) {
  const workerFiles = new Set()
  return [
    wasm(),
    {
      name: 'editferry:web',
      enforce: 'post',
      config(config) {
        const alias = config.resolve?.alias
        config.resolve = {
          ...config.resolve,
          alias: Array.isArray(alias)
            ? [...alias, { find: 'react-native', replacement: 'react-native-web' }]
            : { ...alias, 'react-native': alias?.['react-native'] ?? 'react-native-web' },
        }
        const worker = config.worker
        const plugins = worker?.plugins
        config.worker = {
          format: 'es',
          ...worker,
          plugins: () => [
            ...(typeof plugins === 'function' ? plugins() : plugins ?? []),
            wasm(),
            offline && {
              name: 'editferry:worker-files',
              generateBundle: {
                order: 'post',
                handler(_options, bundle) {
                  for (const output of Object.values(bundle)) {
                    if (output.type === 'chunk') {
                      workerFiles.add(output.fileName)
                      for (const file of dependencies(output)) if (bundle[file]) workerFiles.add(file)
                    }
                  }
                },
              },
            },
          ],
        }
        const optimizeDeps = config.optimizeDeps
        config.optimizeDeps = {
          ...optimizeDeps,
          exclude: [...new Set([...(optimizeDeps?.exclude ?? []), '@journeyapps/wa-sqlite', '@powersync/web'])],
        }
      },
    },
    offline && offlineShell(offline, workerFiles),
  ]
}

function dependencies(chunk) {
  return [
    ...chunk.imports,
    ...chunk.dynamicImports,
    ...chunk.referencedFiles,
    ...chunk.viteMetadata.importedCss,
    ...chunk.viteMetadata.importedAssets,
  ]
}

function urlPath(file) {
  return file.split('/').map(encodeURIComponent).join('/')
}

function checkPath(file) {
  if (typeof file !== 'string' || /[\\%?#:]/.test(file) || file.split('/').some(part => !part || part.startsWith('.'))) {
    throw new Error('Editferry offline shell paths must name public files relative to the build root')
  }
}

function offlineShell({ entry, publicAssets = [] }, workerFiles) {
  checkPath(entry)
  if (!entry.endsWith('.html')) throw new Error('Editferry offline shell entry must be an HTML file')
  for (const file of publicAssets) checkPath(file)
  let config, entryChunk, base
  return {
    name: 'editferry:offline-shell',
    enforce: 'post',
    apply: (config, env) => env.command === 'build' && !config.build?.ssr,
    configResolved(resolved) {
      config = resolved
      if (config.base !== './' && (!config.base.startsWith('/') || config.base.startsWith('//'))) {
        throw new Error('Editferry offline shell requires a same-origin Vite base such as /app/ or ./')
      }
      const relative = path.posix.relative(path.posix.dirname(entry), '.')
      base = config.base === './' && relative ? relative + '/' : config.base
    },
    buildStart() {
      entryChunk = undefined
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, { path, chunk }) {
        if (path !== '/' + entry) return
        entryChunk = chunk
        return [{ tag: 'script', attrs: { src: base + registerName, defer: true } }]
      },
    },
    generateBundle: {
      order: 'post',
      async handler(_options, bundle) {
        const html = bundle[entry]
        if (html?.type !== 'asset') this.error(`Editferry offline shell entry was not built: ${entry}`)
        const publicDir = config.build.copyPublicDir && config.publicDir
        for (const file of [workerName, registerName]) {
          if (bundle[file] || (publicDir && existsSync(path.join(publicDir, file)))) {
            this.error(`Editferry offline shell would overwrite ${file}. Omit the offline option to use your own worker.`)
          }
        }

        const files = new Map([[entry, html.source], [registerName, register]])
        function add(output) {
          if (!output || files.has(output.fileName)) return
          files.set(output.fileName, output.type === 'chunk' ? output.code : output.source)
          if (output.type === 'chunk') for (const file of dependencies(output)) add(bundle[file])
        }
        // Vite can inline an HTML entry chunk into the page and remove it from the bundle.
        if (entryChunk) for (const file of [entryChunk.fileName, ...dependencies(entryChunk)]) add(bundle[file])
        for (const file of workerFiles) add(bundle[file])
        // Include direct HTML asset references such as the stylesheet with cssCodeSplit disabled.
        const htmlSource = String(html.source)
        for (const output of Object.values(bundle)) {
          const url = base + urlPath(output.fileName)
          if (output.type === 'asset' && (htmlSource.includes(`"${url}"`) || htmlSource.includes(`'${url}'`))) {
            add(output)
          }
        }
        for (const file of publicAssets) {
          if (!publicDir || files.has(file) || bundle[file] || file === workerName) {
            this.error(`Editferry offline shell expected a separate Vite publicDir file: ${file}`)
          }
          files.set(file, await readFile(path.join(publicDir, file)))
        }

        const names = [...files.keys()].sort()
        const script = workerSource(urlPath(entry), names.map(urlPath))
        const hash = createHash('sha256').update(script)
        for (const name of names) hash.update(createHash('sha256').update(files.get(name)).digest())
        this.emitFile({ type: 'asset', fileName: workerName, source: `const version = '${hash.digest('hex')}';\n` + script })
        this.emitFile({ type: 'asset', fileName: registerName, source: register })
      },
    },
  }
}

function workerSource(entry, files) {
  return `
const root = self.registration.scope;
const prefix = 'editferry-shell:' + encodeURIComponent(root) + ':';
const name = prefix + version;
const entry = new URL(${JSON.stringify('./' + entry)}, root).href;
const index = entry.endsWith('/index.html') ? entry.slice(0, -'index.html'.length) : entry;
const urls = new Set(${JSON.stringify(files.map(file => './' + file))}.map(file => new URL(file, root).href));
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(name);
  await cache.addAll([...urls].map(url => new Request(url, { credentials: 'omit', cache: 'reload', redirect: 'error' })));
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith(prefix) && key !== name) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('authorization') || request.headers.has('range')) return;
  let url = request.url;
  if (request.mode === 'navigate') {
    const page = new URL(url);
    page.search = '';
    if (page.href === index || page.href === entry) url = entry;
  }
  if (urls.has(url)) {
    event.respondWith(caches.open(name).then(async cache => await cache.match(url) || fetch(request)));
  }
});
`
}
