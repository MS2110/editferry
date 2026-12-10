import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageRelease } from './native.js'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const expo = path.join(root, 'node_modules/expo/bin/cli')

for (const platform of ['android', 'ios']) {
  const { project, env, close } = await stageRelease({ root, port: 43210, publicKey: 'editferry-loopback-test' })
  const run = (...args) => execFileSync(process.execPath, [expo, ...args], { cwd: project, env, stdio: 'inherit' })
  try {
    run('prebuild', '--no-install', '--platform', platform)
    await access(path.join(project, platform, platform === 'android' ? 'settings.gradle' : 'Podfile'))
    run('export', '--platform', platform, '--max-workers', '2')
    const dist = path.join(project, 'dist')
    const { fileMetadata } = JSON.parse(await readFile(path.join(dist, 'metadata.json'), 'utf8'))
    const bundle = fileMetadata[platform]?.bundle
    assert.match(bundle, /\.hbc$/, `Expected a Hermes bundle for ${platform}.`)
    const bytes = await readFile(path.join(dist, bundle))
    assert.ok(bytes.includes('editferry-loopback-test'), `Expected the test configuration in the ${platform} bundle.`)
    console.log(`PASS ${platform} prebuild and staged Hermes release export`)
  } finally {
    await close()
  }
}
