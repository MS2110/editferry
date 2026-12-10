// Bundle the already-built web client so an installed app can cold-start without a web server.
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { packager } from '@electron/packager'

const here = path.dirname(fileURLToPath(import.meta.url))
export async function packageLinux(web, output, { quiet = false } = {}) {
  const metadata = JSON.parse(await readFile(path.join(here, 'package.json'), 'utf8'))
  await readFile(path.join(web, 'index.html'))
  const staging = await mkdtemp(path.join(tmpdir(), 'editferry-package-'))
  try {
    await cp(web, path.join(staging, 'web'), { recursive: true })
    await cp(path.join(here, 'main.cjs'), path.join(staging, 'main.cjs'))
    await writeFile(path.join(staging, 'package.json'), JSON.stringify({
      name: 'editferry-task-pilot', productName: 'Editferry', version: metadata.version, main: 'main.cjs', license: 'Apache-2.0',
    }))
    await cp(path.join(here, '../../LICENSE'), path.join(staging, 'LICENSE'))
    await mkdir(output, { recursive: true })
    const [directory] = await packager({
      dir: staging, out: output, name: 'Editferry', executableName: 'editferry',
      platform: 'linux', arch: 'x64', electronVersion: metadata.devDependencies.electron,
      asar: true, prune: false, overwrite: true, quiet,
    })
    return path.join(directory, 'editferry')
  } finally { await rm(staging, { recursive: true, force: true }) }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  console.log(await packageLinux(path.resolve(here, '../web/dist'), path.join(here, 'dist')))
}
