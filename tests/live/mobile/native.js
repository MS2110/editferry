import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const shell = async (bin, args, timeout = 60000) => (await exec(bin, args, { timeout })).stdout.trim()

export async function mobileTarget(platform, id, run = shell) {
  if (platform === 'android') {
    const devices = await run('adb', ['devices'])
    const connected = devices.split('\n').some(line => {
      const [serial, state] = line.trim().split(/\s+/)
      return serial === id && state === 'device'
    })
    assert.ok(connected, 'Choose an Android target listed as “device” by adb devices.')
    const adb = (...args) => run('adb', ['-s', id, ...args])
    assert.equal(await adb('shell', 'getprop', 'sys.boot_completed'), '1', 'Wait for the Android target to finish booting.')
    const abi = await adb('shell', 'getprop', 'ro.product.cpu.abi')
    assert.ok(['x86_64', 'arm64-v8a'].includes(abi), 'Choose a 64-bit Android test phone or emulator.')
    return { id, adb, abi }
  }
  assert.match(id, /^[\da-f-]{36}$/i, 'Choose an available iPhone simulator UDID from simctl list.')
  const sim = (...args) => run('xcrun', ['simctl', ...args], args[0] === 'bootstatus' ? 600_000 : 180_000)
  const { devices } = JSON.parse(await sim('list', 'devices', 'available', '--json'))
  assert.ok(Object.values(devices).flat().some((d) => d.udid === id), 'The selected iOS simulator is unavailable.')
  return { id, sim }
}

async function build(bin, args, cwd, env) {
  const child = spawn(bin, args, { cwd, env, stdio: 'inherit' })
  assert.equal((await once(child, 'exit'))[0], 0, `${path.basename(bin)} failed in the mobile release build.`)
}

export async function stageRelease({ root, port, publicKey }) {
  const appId = 'org.editferry.taskpilot.restart.r' + randomBytes(5).toString('hex')
  const source = await realpath(path.join(root, 'examples/mobile'))
  // Use tracked source paths so local configuration and generated files stay out of the release.
  const { stdout } = await exec('git', ['ls-files', '-z', '--deduplicate', '--', '.'], { cwd: source })
  const modules = stdout.split('\0').filter((file) => /\.(?:[cm]?js|jsx)$/.test(file))
  const url = `http://127.0.0.1:${port}`
  const env = {
    ...process.env,
    CI: '1',
    EXPO_NO_TELEMETRY: '1',
    EXPO_NO_DOTENV: '1',
    EXPO_PUBLIC_SUPABASE_URL: url,
    EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY: publicKey,
    EXPO_PUBLIC_POWERSYNC_URL: url + '/powersync',
  }
  // Keep the staged app at the same depth as examples/mobile for Metro, imports and autolinking.
  const project = await mkdtemp(path.join(root, 'examples/.mobile-restart-'))
  const close = () => rm(project, { recursive: true, force: true })
  try {
    for (const file of ['package.json', 'app.json', ...modules]) {
      const from = path.join(source, file)
      const to = path.join(project, file)
      assert.equal(await realpath(from), from, 'Expected example app files without symlinks.')
      await mkdir(path.dirname(to), { recursive: true })
      await copyFile(from, to)
    }
    const configPath = path.join(project, 'app.json')
    const config = JSON.parse(await readFile(configPath, 'utf8'))
    config.expo.android.package = appId
    config.expo.ios.bundleIdentifier = appId
    config.expo.ios.infoPlist = {
      NSAppTransportSecurity: {
        NSExceptionDomains: { '127.0.0.1': { NSExceptionAllowsInsecureHTTPLoads: true } },
      },
    }
    await writeFile(configPath, JSON.stringify(config))
    return { appId, project, env, close }
  } catch (error) {
    await close()
    throw error
  }
}

export async function installRelease({ root, dir, platform, target, port, publicKey }) {
  const { appId, project, env, close } = await stageRelease({ root, port, publicKey })
  const tcp = `tcp:${port}`
  let uninstall, removeForward
  try {
    await build(process.execPath, [path.join(root, 'node_modules/expo/bin/cli'), 'prebuild', '--no-install', '--platform', platform], project, env)
    if (platform === 'android') {
      const android = path.join(project, 'android')
      const manifest = path.join(android, 'app/src/main/AndroidManifest.xml')
      const xml = await readFile(manifest, 'utf8')
      assert.match(xml, /<application\s/)
      await writeFile(manifest, xml.replace(/<application\s/, '<application android:usesCleartextTraffic="true" '))
      await build('./gradlew', [':app:assembleRelease', '-PreactNativeArchitectures=' + target.abi, '--max-workers=2', '--no-daemon'], android, env)
      const apk = path.join(android, 'app/build/outputs/apk/release/app-release.apk')
      await shell('unzip', ['-t', apk, 'assets/index.android.bundle'])
      uninstall = () => target.adb('uninstall', appId)
      await target.adb('install', apk)
      // The Android target reaches this one host listener through adb.
      await target.adb('reverse', '--no-rebind', tcp, tcp)
      removeForward = () => target.adb('reverse', '--remove', tcp)
    } else {
      const ios = path.join(project, 'ios')
      const products = path.join(dir, 'xcode')
      await build('pod', ['install'], ios, env)
      await build('xcodebuild', [
        '-workspace', 'Editferry.xcworkspace', '-scheme', 'Editferry', '-configuration', 'Release',
        '-sdk', 'iphonesimulator', '-destination', `platform=iOS Simulator,id=${target.id}`,
        '-derivedDataPath', products, '-jobs', '2', 'CODE_SIGNING_ALLOWED=NO', '-quiet', 'build',
      ], ios, env)
      // Keep just the standalone release before the simulator and WebDriver need disk space.
      const app = path.join(dir, 'Editferry.app')
      await rename(path.join(products, 'Build/Products/Release-iphonesimulator/Editferry.app'), app)
      await access(path.join(app, 'main.jsbundle'))
      await rm(products, { recursive: true })
      console.log('Release built. Waiting for the iOS simulator before installation.')
      await target.sim('bootstatus', target.id, '-b')
      await target.sim('install', target.id, app)
      uninstall = () => target.sim('uninstall', target.id, appId)
    }
    return {
      appId,
      launch: () => platform === 'android'
        ? target.adb('shell', 'am', 'start', '-W', '-n', `${appId}/.MainActivity`)
        : target.sim('launch', target.id, appId),
      async stop() {
        if (platform === 'ios') {
          await target.sim('terminate', target.id, appId)
          return
        }
        const pid = () => target.adb('shell', 'pidof', appId).catch((error) => {
          if (error.code === 1 && !error.stderr) return ''
          throw error
        })
        assert.ok(await pid(), 'Expected the installed Android app process to be running.')
        await target.adb('shell', 'am', 'force-stop', appId)
        assert.equal(await pid(), '', 'The Android app process is still running after force-stop.')
      },
      close: async () => {
        try { await uninstall() } finally { await removeForward?.() }
      },
    }
  } catch (error) {
    await Promise.allSettled([uninstall?.(), removeForward?.()])
    throw error
  } finally {
    await close()
  }
}
