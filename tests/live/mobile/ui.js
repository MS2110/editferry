import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function mobileUI({ mobileTools, platform, target, appId, freePort, child, stopChild, ready }) {
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const appium = child(path.join(mobileTools, 'node_modules/.bin/appium'), [
    '--address', '127.0.0.1', '--port', String(port), '--log-level', 'error',
  ], { APPIUM_HOME: path.join(mobileTools, 'appium') })

  // Only session setup happens before sign-in. Later driver errors may contain input values.
  async function send(method, route, body, allowMissing = false) {
    const response = await fetch(origin + route, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(route === '/session' ? 300000 : 30000),
    })
    const { value } = await response.json()
    if (allowMissing && ['no such element', 'stale element reference'].includes(value?.error)) return null
    if (!response.ok) {
      const setupMessage = route === '/session' && typeof value?.message === 'string'
        ? value.message.split('\n').slice(0, 3).join(' ').slice(0, 1400)
        : ''
      throw new Error(`Appium ${method} ${route} failed (${response.status}). ${setupMessage}`.trimEnd())
    }
    return value
  }
  const android = platform === 'android'
  let sessionId
  try {
    await ready('Appium', origin + '/status', appium)
    const start = await send('POST', '/session', {
      capabilities: {
        alwaysMatch: {
          platformName: android ? 'Android' : 'iOS',
          'appium:automationName': android ? 'UiAutomator2' : 'XCUITest',
          'appium:udid': target.id,
          'appium:noReset': true,
          ...(android ? {
            'appium:appPackage': appId,
            'appium:appActivity': '.MainActivity',
          } : {
            'appium:bundleId': appId,
            'appium:usePreinstalledWDA': true,
            'appium:prebuiltWDAPath': path.join(mobileTools, 'WebDriverAgentRunner-Runner.app'),
            'appium:wdaLaunchTimeout': 120000,
            'appium:disableAutomaticScreenshots': true,
          }),
        },
      },
    })
    sessionId = start.sessionId
    assert.ok(sessionId, 'Appium did not return a device session.')
  } catch (error) {
    await stopChild(appium)
    throw error
  }
  const session = (method, route, body, allowMissing) => send(method, `/session/${sessionId}${route}`, body, allowMissing)
  async function visible(label) {
    const literal = JSON.stringify(label)
    const value = await session('POST', '/element', {
      using: 'xpath',
      value: android ? `//*[@text=${literal} or @content-desc=${literal}]` : `//*[@label=${literal}]`,
    }, true)
    const id = value?.['element-6066-11e4-a52e-4f735466cecf']
    if (id && await session('GET', `/element/${id}/displayed`, null, true)) return `/element/${id}`
    return null
  }
  async function see(label, timeout = 30000, interval = 500) {
    const deadline = Date.now() + timeout
    do {
      const element = await visible(label)
      if (element) return element
      await delay(interval)
    } while (Date.now() < deadline)
    throw new Error(`Timed out waiting for the installed app to show “${label}”.`)
  }
  return {
    see,
    async absent(label) { assert.equal(await visible(label), null, `The installed app still shows “${label}”.`) },
    async tap(label) { await session('POST', (await see(label)) + '/click', {}) },
    async fill(label, text, replace = false) {
      const element = await see(label)
      if (replace) await session('POST', element + '/clear', {})
      await session('POST', element + '/value', { text })
    },
    async close() {
      try { await session('DELETE', '') } finally { await stopChild(appium) }
    },
  }
}
