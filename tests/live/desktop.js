import { _electron as electron } from 'playwright-core'

// A dead loopback proxy makes the backend unreachable before the packaged process starts.
// The application and its SQLite workers still load from the installed archive.
export async function desktopClient(executablePath, profile, offline, options = {}) {
  const args = ['--user-data-dir=' + profile, ...(options.args ?? [])]
  if (offline) args.push('--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>')
  const app = await electron.launch({ executablePath, args, chromiumSandbox: options.chromiumSandbox, timeout: 30000 })
  try {
    const page = await app.firstWindow()
    const context = app.context()
    await context.setOffline(offline)
    page.setDefaultTimeout(25000)
    return {
      app,
      page,
      context: {
        async setOffline(value) {
          if (!value && offline) {
            await app.evaluate(({ session }) => session.defaultSession.setProxy({ mode: 'direct' }))
          }
          await context.setOffline(value)
        },
        close: () => app.close(),
      },
    }
  } catch (error) {
    await app.close()
    throw error
  }
}
