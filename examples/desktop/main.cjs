const { app, BrowserWindow, protocol, session } = require('electron')
const { readFile } = require('node:fs/promises')
const path = require('node:path')

const scheme = 'editferry'
const home = 'editferry://app/'
protocol.registerSchemesAsPrivileged([{
  scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}])

app.whenReady().then(async () => {
  const root = path.join(app.getAppPath(), 'web')
  const types = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.wasm': 'application/wasm' }
  protocol.handle(scheme, async (request) => {
    const url = new URL(request.url)
    if (url.host !== 'app' || request.method !== 'GET') return new Response(null, { status: 404 })
    try {
      const file = path.resolve(root, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname))
      if (!file.startsWith(root + path.sep)) return new Response(null, { status: 404 })
      return new Response(await readFile(file), { headers: { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' } })
    } catch { return new Response(null, { status: 404 }) }
  })
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  const window = new BrowserWindow({
    width: 900, height: 720, title: 'Editferry',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => { if (url !== home) event.preventDefault() })
  await window.loadURL(home)
})
app.on('window-all-closed', () => app.quit())
