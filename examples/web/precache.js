import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'

const dir = path.resolve(process.argv[2] || 'dist')
const assets = (await readdir(dir, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name !== 'sw.js')
  .map(
    (entry) => './' + path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
  )
  .sort()
const hash = createHash('sha256')
for (const path of assets) hash.update(await readFile(dir + '/' + path))
const cacheName = 'editferry-shell-' + hash.digest('hex').slice(0, 16)
await writeFile(
  path.join(dir, 'sw.js'),
  `
const name = ${JSON.stringify(cacheName)};
const urls = ${JSON.stringify(assets)}.map(path => new URL(path, self.registration.scope).href);
self.addEventListener('install', event => event.waitUntil(caches.open(name).then(cache => cache.addAll(urls))));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('editferry-shell-') && key !== name) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const root = self.registration.scope;
  const url = event.request.url === root ? new URL('index.html', root).href : event.request.url;
  if (event.request.method === 'GET' && urls.includes(url))
    event.respondWith(caches.open(name).then(async cache => await cache.match(url) || fetch(event.request)));
});
`,
)
