// A disposable loopback origin, database and Chromium profiles for persistence failure injection.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { PGlite } from '@electric-sql/pglite'

const root = fileURLToPath(new URL('../..', import.meta.url))
const fixture = path.join(root, 'tests/persistence')
const baseline = 'fdd5f9a1bf711dfabed36c0768d73261b3e5f4e7'
const originalModule = execFileSync('git', ['show', baseline + ':packages/editferry/index.js'], {
  cwd: root,
  encoding: 'utf8',
})

test('PowerSync SQLite in a persistent Chromium profile', { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'editferry-persistence-'))
  const cleanup = [() => rm(dir, { recursive: true, force: true })]
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn()
  })
  const dist = path.join(dir, 'dist')
  await build({
    root: fixture,
    configFile: path.join(root, 'examples/web/vite.config.js'),
    logLevel: 'error',
    build: { outDir: dist },
    plugins: [
      {
        name: 'frozen-editferry',
        resolveId(id) {
          if (id === 'editferry-baseline') return path.join(root, 'packages/editferry/frozen.js')
        },
        load(id) {
          if (id === path.join(root, 'packages/editferry/frozen.js')) return originalModule
        },
      },
    ],
  })
  const server = createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname
    const file = path.resolve(dist, '.' + (name === '/' ? '/index.html' : name))
    if (!file.startsWith(dist + path.sep)) return res.writeHead(404).end()
    try {
      const body = await readFile(file)
      const mime = { '.js': 'application/javascript', '.html': 'text/html', '.wasm': 'application/wasm' }
      res.writeHead(200, { 'content-type': mime[path.extname(file)] }).end(body)
    } catch {
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise((resolve) => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const sql = new PGlite()
  cleanup.push(() => sql.close())
  await sql.exec(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;`)
  await sql.exec(
    await readFile(path.join(root, 'supabase/migrations/20261210095940_task_title_pilot.sql'), 'utf8'),
  )
  let browser, page
  const run = (fn, arg) => page.evaluate(fn, arg)
  async function launch(offline = false, profile = 'profile') {
    if (browser) await browser.close()
    browser = await chromium.launchPersistentContext(path.join(dir, profile), {
      executablePath: process.env.EDITFERRY_CHROMIUM || undefined,
      headless: true,
      offline,
    })
    page = await browser.newPage()
    await page.exposeFunction('authorizedRename', async ({ actor, task, workspace }, id, edit) => {
      const result = await sql.query('select public.editferry_rename_task($1,$2,$3,$4,$5,$6) as result', [
        actor,
        workspace,
        task,
        id,
        edit.base,
        edit.title,
      ])
      return result.rows[0].result
    })
    await page.goto(origin)
    await page.waitForFunction(() => !!window.fixture)
  }
  cleanup.push(() => browser?.close())
  await launch()
  const { actor, task, workspace } = await run(() => fixture.scope)
  await sql.query('insert into auth.users values ($1)', [actor])
  await sql.query('insert into editferry_tasks(id,workspace_id,title) values ($1,$2,$3)', [
    task,
    workspace,
    'Server',
  ])
  await sql.query(
    'insert into editferry_task_grants(user_id,task_id,workspace_id,read_title,rename_title) values ($1,$2,$3,true,true)',
    [actor, task, workspace],
  )
  // A non-projected server field can be removed while both pilot client versions are in use.
  await sql.exec('alter table editferry_tasks drop column private_notes; set role authenticated')
  await sql.query("select set_config('request.jwt.claim.sub',$1,false)", [actor])
  let id
  await t.test(
    'fdd5f9a save, interrupted schema replacement, new offline process, one authorized write',
    async () => {
      await page.waitForFunction(() => navigator.serviceWorker.controller)
      await run(async () => {
        await fixture.open(true)
        await fixture.download('Server', 1)
        await fixture.session.verify(true)
        await fixture.session.save('Legacy proposal', 1)
      })
      id = (await run(() => fixture.queue()))[0].id
      await run(() => fixture.interruptMigration())
      await page.waitForFunction(() => fixture.beforeCommit)
      await launch(true)
      await run(async () => {
        fixture.offline = true
        await fixture.open()
      })
      assert.deepEqual(
        await run(async () => {
          const row = await fixture.session.snapshot()
          return [row.access, row.title, row.status, (await fixture.queue())[0].id]
        }),
        ['open', 'Legacy proposal', 'pending', id],
      )
      await assert.rejects(
        run(() => fixture.session.upload()),
        /test outage/,
      )
      await browser.setOffline(false)
      await run(async () => {
        fixture.offline = false
        await fixture.session.verify(true)
        await Promise.all([fixture.session.upload(), fixture.session.upload()])
      })
      assert.deepEqual((await sql.query('select title,title_version from editferry_tasks')).rows, [
        { title: 'Legacy proposal', title_version: 2 },
      ])
      await sql.exec('reset role')
      assert.deepEqual((await sql.query('select operation from editferry_private.rename_receipts')).rows, [
        { operation: id },
      ])
      await sql.exec('set role authenticated')
      assert.equal((await run(() => fixture.queue())).length, 0)
      await run(() => fixture.download('Legacy proposal', 2))
    },
  )

  await t.test('process exit before save commit retains the earlier draft and queue state', async () => {
    await run(() => fixture.interruptSave())
    await page.waitForFunction(() => fixture.beforeCommit)
    await launch(true)
    await run(() => fixture.open())
    assert.deepEqual(
      await run(async () => [
        (await fixture.session.snapshot()).title,
        (await fixture.db.get('SELECT id FROM draft')).id,
        (await fixture.queue()).length,
      ]),
      ['Legacy proposal', id, 0],
    )
    await browser.setOffline(false)
  })

  await t.test(
    'SQLite full and deferred foreign-key COMMIT failure roll back draft replacement and keep the previous edit',
    async () => {
      await run(async () => {
        await fixture.db.execute('CREATE TABLE pressure (data BLOB)')
        await fixture.db.execute('PRAGMA foreign_keys = ON')
        await fixture.db.execute('CREATE TABLE parent (id INTEGER PRIMARY KEY)')
        await fixture.db.execute(
          'CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',
        )
        const { page_count } = await fixture.db.get('PRAGMA page_count')
        await fixture.db.execute('PRAGMA max_page_count = ' + page_count)
      })
      for (const kind of ['full', 'commit']) {
        const result = await run(async (kind) => {
          const { db, session } = fixture
          const write = db.writeTransaction.bind(db)
          db.writeTransaction = (work) =>
            write(async (tx) => {
              await work(tx)
              if (kind === 'full') await tx.execute('INSERT INTO pressure VALUES (zeroblob(8388608))')
              else await tx.execute('INSERT INTO child VALUES (1)')
            })
          try {
            await session.save('Replacement', 2)
          } catch (error) {
            return [error.message, String(error.cause)]
          } finally {
            db.writeTransaction = write
          }
        }, kind)
        assert.match(result[0], /storage could not confirm/)
        assert.match(
          result[1],
          kind === 'full' ? /full|SQLITE_FULL|database or disk/i : /foreign key constraint/i,
        )
        assert.deepEqual(
          await run(async () => [(await fixture.db.get('SELECT id FROM draft')).id, await fixture.queue()]),
          [id, []],
        )
        await run(() => fixture.db.execute('PRAGMA max_page_count = 2147483646'))
      }
    },
  )

  await t.test(
    'five uncertain deliveries across restart, explicit retry keeps the ID, next edit proceeds',
    async () => {
      await run(async () => {
        await fixture.session.save('Lost acknowledgement', 2)
        fixture.rename = async (...args) => {
          await window.authorizedRename(...args)
          throw Error('lost response')
        }
      })
      await assert.rejects(
        run(() => fixture.session.save('Duplicate tap', 2)),
        /finish syncing/,
      )
      const [item] = await run(() => fixture.queue())
      await assert.rejects(
        run(() => fixture.session.upload()),
        /lost response/,
      )
      await run(() => {
        fixture.rename = async (...args) => {
          await window.authorizedRename(...args)
          fixture.serverCommitted = true
          return new Promise(() => {})
        }
        void fixture.session.upload()
      })
      await page.waitForFunction(() => fixture.serverCommitted)
      // End the browser process while the second delivery still awaits its reply.
      await launch()
      await run(async () => {
        await fixture.open()
        fixture.rename = async (...args) => {
          await window.authorizedRename(...args)
          throw Error('lost response')
        }
      })
      for (let i = 0; i < 3; i++)
        await assert.rejects(
          run(() => fixture.session.upload()),
          /lost response/,
        )
      await run(() => fixture.session.upload())
      assert.deepEqual(
        await run(async () => [(await fixture.session.snapshot()).status, await fixture.queue()]),
        ['paused', []],
      )
      await run(() => fixture.session.retry())
      assert.equal((await run(() => fixture.queue()))[0].id, item.id)
      await run(async () => {
        fixture.rename = (...args) => window.authorizedRename(...args)
        await fixture.session.upload()
        await fixture.download('Lost acknowledgement', 3)
      })
      assert.deepEqual((await sql.query('select title,title_version from editferry_tasks')).rows, [
        { title: 'Lost acknowledgement', title_version: 3 },
      ])
      await run(() => fixture.session.save('Next edit', 3))
      assert.notEqual((await run(() => fixture.queue()))[0].id, item.id)
    },
  )

  await t.test(
    'a permanently changed reply stops at five sends and permits discarding the proposal',
    async () => {
      await run(() => {
        fixture.sends = 0
        fixture.rename = async () => {
          fixture.sends++
          return { status: 'new-contract' }
        }
        fixture.offline = true
      })
      for (let i = 0; i < 7; i++)
        await assert.rejects(
          run(() => fixture.session.upload()),
          /outage/,
        )
      assert.equal(await run(() => fixture.sends), 0)
      await run(() => {
        fixture.offline = false
      })
      for (let i = 0; i < 5; i++)
        await assert.rejects(
          run(() => fixture.session.upload()),
          /Unknown server outcome/,
        )
      await run(() => fixture.session.upload())
      await run(() => fixture.session.upload())
      assert.equal(await run(() => fixture.sends), 5)
      assert.equal((await run(() => fixture.session.snapshot())).status, 'paused')
      await run(async () => {
        await fixture.session.discard()
        await fixture.session.save('Next edit', 3)
      })
    },
  )

  await t.test(
    'removed payload field and future contract preserve the proposed title for resolution',
    async () => {
      for (const change of ['missing', 'future']) {
        const [old] = await run(() => fixture.queue())
        await run(async (change) => {
          // Model the exact bytes an older/future producer put in the PowerSync transaction.
          const row = await fixture.db.get('SELECT id,data FROM ps_crud')
          const envelope = JSON.parse(row.data)
          if (change === 'missing') delete envelope.data.title
          else envelope.data.contract = 2
          await fixture.db.execute('UPDATE ps_crud SET data = ? WHERE id = ?', [
            JSON.stringify(envelope),
            row.id,
          ])
          fixture.rename = () => {
            throw Error('Incompatible edit was sent')
          }
          await fixture.session.upload()
        }, change)
        assert.deepEqual(
          await run(async () => {
            const draft = await fixture.session.snapshot()
            return [
              draft.status,
              draft.title,
              (await fixture.db.get('SELECT id FROM draft')).id,
              await fixture.queue(),
            ]
          }),
          ['incompatible', 'Next edit', old.id, []],
        )
        const saved = await run(async () =>
          JSON.parse((await fixture.db.get('SELECT original FROM draft')).original),
        )
        assert.equal(saved.id, old.id)
        if (change === 'future') assert.equal(saved.data.contract, 2)
        else assert.equal(saved.data.title, undefined)
        await run(async () => {
          await fixture.session.discard()
          await fixture.session.save('Next edit', 3)
        })
      }
    },
  )

  await t.test(
    'another scope cannot read or submit, new login needs online access, token expiry locks the proposal',
    async () => {
      const [original] = await run(() => fixture.queue())
      await run(async () => {
        await fixture.session.verify(true)
        await fixture.session.close()
      })
      for (const field of ['workspace', 'actor', 'project', 'task']) {
        await run(async (field) => {
          const selected = { ...fixture.scope, [field]: crypto.randomUUID() }
          fixture.login(undefined, 3600, selected.actor)
          await fixture.open(false, selected)
        }, field)
        assert.equal((await run(() => fixture.session.snapshot())).access, 'locked')
        assert.equal((await run(() => fixture.queue())).length, 0)
        await run(async () => {
          await fixture.session.upload()
          await fixture.session.close()
        })
      }
      await run(async () => {
        fixture.login(crypto.randomUUID())
        await fixture.open()
        fixture.offline = true
      })
      assert.equal((await run(() => fixture.session.snapshot())).access, 'locked')
      await assert.rejects(
        run(() => fixture.session.upload()),
        /outage/,
      )
      assert.equal((await run(() => fixture.queue()))[0].id, original.id)
      await run(async () => {
        fixture.offline = false
        await fixture.session.verify(true)
      })
      assert.equal((await run(() => fixture.session.snapshot())).status, 'pending')
      await run(() => {
        fixture.auth.expires_at = Math.floor(Date.now() / 1000)
      })
      assert.equal((await run(() => fixture.session.snapshot())).access, 'locked')
      await run(async () => {
        fixture.login()
        await fixture.session.verify(true)
      })
      await run(() => {
        fixture.auth.user.id = crypto.randomUUID()
      })
      await assert.rejects(
        run(() => fixture.session.upload()),
        /original account/,
      )
      await run(() => fixture.login())
    },
  )

  await t.test(
    'failed acknowledgement cannot lose the next edit or duplicate a terminal outcome',
    async () => {
      await run(async () => {
        fixture.rename = async () => ({ status: 'rejected' })
        const get = fixture.db.getNextCrudTransaction.bind(fixture.db)
        fixture.db.getNextCrudTransaction = async () => {
          const batch = await get()
          batch.complete = async () => {
            throw Error('interrupted acknowledgement')
          }
          return batch
        }
      })
      await assert.rejects(
        run(() => fixture.session.upload()),
        /interrupted acknowledgement/,
      )
      await assert.rejects(
        run(() => fixture.session.save('Premature', 3)),
        /finish syncing/,
      )
      await launch()
      await run(async () => {
        await fixture.open()
        fixture.rename = () => {
          throw Error('terminal operation sent twice')
        }
        await fixture.session.upload()
        await fixture.session.discard()
        await fixture.session.save('To be purged', 3)
      })
    },
  )

  await t.test(
    'a failed denial-marker commit locks immediately and retries cleanup before regrant',
    async () => {
      await run(() => {
        fixture.allowed = false
        fixture.write = fixture.db.writeTransaction.bind(fixture.db)
        fixture.db.writeTransaction = () => {
          throw Error('marker commit failed')
        }
      })
      await assert.rejects(
        run(() => fixture.session.refresh()),
        /marker commit failed/,
      )
      assert.deepEqual(await run(() => fixture.session.snapshot()), { access: 'denied', purgePending: true })
      await run(async () => {
        fixture.db.writeTransaction = fixture.write
        fixture.allowed = true
        fixture.db.connect = async () => {}
        await fixture.session.refresh()
      })
      assert.deepEqual(
        await run(async () => [(await fixture.session.snapshot()).status, await fixture.queue()]),
        ['loading', []],
      )
      await run(async () => {
        await fixture.download('Lost acknowledgement', 3)
        await fixture.session.save('To be purged', 3)
      })
    },
  )

  await t.test('purge interrupted before and after the engine clear resumes before a regrant', async () => {
    for (const cut of ['before', 'after']) {
      await run(async (cut) => {
        fixture.allowed = false
        const clear = fixture.db.disconnectAndClear.bind(fixture.db)
        fixture.db.disconnectAndClear = async (options) => {
          if (cut === 'after') await clear(options)
          throw Error('interrupted purge')
        }
      }, cut)
      await assert.rejects(
        run(() => fixture.session.refresh()),
        /interrupted purge/,
      )
      assert.deepEqual(
        await run(async () => [
          (await fixture.session.snapshot()).access,
          await fixture.db.getOptional('SELECT * FROM draft'),
          (await fixture.queue()).length,
          (await fixture.db.get('SELECT checked FROM access')).checked,
        ]),
        ['denied', null, cut === 'before' ? 1 : 0, -1],
      )
      await launch()
      await run(() => fixture.open())
      assert.equal((await run(() => fixture.session.snapshot())).access, 'denied')
      assert.equal(await run(() => fixture.session.verify(true)), false)
      await run(async () => {
        fixture.db.connect = async () => {}
        await fixture.session.refresh()
      })
      assert.deepEqual(
        await run(async () => [
          (await fixture.session.snapshot()).status,
          await fixture.queue(),
          await fixture.db.getOptional('SELECT * FROM editferry_tasks'),
        ]),
        ['loading', [], null],
      )
      await run(async () => {
        await fixture.download('Lost acknowledgement', 3)
        await fixture.session.save('To be purged', 3)
      })
    }
  })

  await t.test(
    'restored Chromium profile preserves the edit and enforces the original lease bounds',
    async () => {
      const [queued] = await run(() => fixture.queue())
      await browser.close()
      browser = null
      await cp(path.join(dir, 'profile'), path.join(dir, 'restored'), { recursive: true })
      await launch(true, 'restored')
      await run(() => fixture.open())
      assert.equal((await run(() => fixture.queue()))[0].id, queued.id)
      assert.equal((await run(() => fixture.session.snapshot())).status, 'pending')
      const { until, checked } = await run(() => fixture.db.get('SELECT checked, until FROM access'))
      await page.clock.setFixedTime(new Date(checked - 1000))
      assert.equal((await run(() => fixture.session.snapshot())).access, 'locked')
      await page.clock.setFixedTime(new Date(until))
      assert.equal((await run(() => fixture.session.snapshot())).access, 'locked')
      await launch()
      await run(() => fixture.open())
    },
  )

  await t.test(
    'unreadable store blocks the snapshot and save; recovery reopens the prior pending edit',
    async () => {
      const [queued] = await run(() => fixture.queue())
      await run(() => {
        const unavailable = () => {
          throw Error('SQLITE_CORRUPT: injected unreadable store')
        }
        fixture.db.readTransaction = unavailable
        fixture.db.writeTransaction = unavailable
      })
      await assert.rejects(
        run(() => fixture.session.snapshot()),
        /SQLITE_CORRUPT/,
      )
      await assert.rejects(
        run(() => fixture.session.save('Replacement', 3)),
        /storage could not confirm/,
      )
      await launch()
      await run(() => fixture.open())
      assert.equal((await run(() => fixture.queue()))[0].id, queued.id)
      assert.equal((await run(() => fixture.session.snapshot())).status, 'pending')
    },
  )

  await t.test('origin eviction leaves no local recovery copy of a pending edit', async () => {
    await run(() => fixture.session.close())
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' })
    await launch()
    await run(() => fixture.open())
    assert.deepEqual(
      await run(async () => [
        (await fixture.session.snapshot()).access,
        await fixture.queue(),
        await fixture.db.getOptional('SELECT * FROM draft'),
      ]),
      ['locked', [], null],
    )
  })
  await t.test(
    'original client still writes against the server with a removed non-projected field',
    async () => {
      await run(async () => {
        await fixture.session.close()
        await fixture.open(true)
        await fixture.session.verify(true)
        await fixture.download('Lost acknowledgement', 3)
        await fixture.session.save('Older client', 3)
        await fixture.session.upload()
      })
      assert.deepEqual((await sql.query('select title,title_version from editferry_tasks')).rows, [
        { title: 'Older client', title_version: 4 },
      ])
    },
  )
  await t.test(
    'legacy acknowledgement gap preserves its successor; a discarded orphan requires review',
    async () => {
      await run(async () => {
        await fixture.download('Older client', 4)
        await fixture.session.save('Already rejected', 4)
        const get = fixture.db.getNextCrudTransaction.bind(fixture.db)
        fixture.db.getNextCrudTransaction = async () => {
          const batch = await get()
          batch.complete = async () => {
            throw Error('legacy ack gap')
          }
          return batch
        }
        fixture.rename = async () => ({ status: 'rejected' })
      })
      await assert.rejects(
        run(() => fixture.session.upload()),
        /legacy ack gap/,
      )
      await run(() => fixture.session.save('Newer proposal', 4))
      await launch()
      await run(async () => {
        await fixture.open()
        fixture.rename = () => {
          throw Error('obsolete operation sent')
        }
        await fixture.session.upload()
      })
      const [remaining] = await run(() => fixture.queue())
      assert.equal(remaining.data.title, 'Newer proposal')
      assert.equal((await run(() => fixture.session.snapshot())).title, 'Newer proposal')
      // Old clients could also discard their rejected draft before PowerSync acknowledged it.
      await run(async () => {
        await fixture.session.close()
        await fixture.open(true)
        await fixture.db.execute("UPDATE draft SET status = 'rejected'")
        await fixture.session.discard()
        await fixture.session.close()
        await fixture.open()
        fixture.rename = () => {
          throw Error('discarded operation sent')
        }
        await fixture.session.upload()
      })
      assert.deepEqual(
        await run(async () => [
          (await fixture.session.snapshot()).status,
          (await fixture.session.snapshot()).title,
          await fixture.queue(),
        ]),
        ['incompatible', 'Newer proposal', []],
      )
    },
  )

  await t.test('the screen explains why a synced title is still waiting to become editable', async () => {
    await run(() => fixture.mountScreen('ack-before-download'))
    const editor = page.getByLabel('Task title', { exact: true })
    const waiting = page.getByText('Waiting for the latest copy before you can edit again.', { exact: true })
    try {
      await editor.waitFor()
      await run(() => fixture.screen.db.execute(
        "INSERT INTO draft (id, title, status, version) VALUES ('accepted', 'Accepted title', 'synced', 2)",
      ))
      await waiting.waitFor()
      await page.getByText('Accepted title', { exact: true }).waitFor()
      await page.getByText('Synced', { exact: true }).waitFor()
      assert.equal(await editor.count(), 0)
      await run(() => fixture.screen.db.execute(
        'UPDATE ps_data__editferry_tasks SET data = ?',
        [JSON.stringify({ title: 'Accepted title', title_version: 2 })],
      ))
      await editor.waitFor()
      assert.equal(await editor.inputValue(), 'Accepted title')
      assert.equal(await waiting.count(), 0)
    } finally {
      await run(() => fixture.screen.unmount())
    }
  })

  await t.test('typing survives repeat online events from the native network listener', async () => {
    await run(() => fixture.mountScreen('native-network-fixture', {
      appState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
      netInfo: {
        addEventListener(listener) {
          fixture.networkChanged = listener
          return () => { delete fixture.networkChanged }
        },
      },
    }))
    const editor = page.getByLabel('Task title', { exact: true })
    try {
      await editor.fill('Still typing')
      await run(() => {
        fixture.screen.checkAccess = () => new Promise(resolve => { fixture.screen.resume = resolve })
        fixture.networkChanged({ isConnected: true, isInternetReachable: null })
        fixture.networkChanged({ isConnected: true, isInternetReachable: true })
      })
      assert.equal(await editor.inputValue(), 'Still typing')
      assert.equal(await run(() => Boolean(fixture.screen.resume)), false)
      await run(() => {
        fixture.networkChanged({ isConnected: false, isInternetReachable: false })
        fixture.networkChanged({ isConnected: true, isInternetReachable: true })
      })
      await page.waitForFunction(() => Boolean(fixture.screen.resume))
      await editor.waitFor({ state: 'hidden' })
      await run(() => fixture.screen.resume(true))
      await editor.waitFor()
    } finally {
      await run(() => fixture.screen.unmount())
    }
  })

  await t.test(
    'idle pilot stops snapshot reads and responds to task, draft, access, rollout and auth changes',
    async () => {
      await run(() => fixture.mountScreen('observed-screen-fixture'))
      const see = (text) => page.getByText(text, { exact: true }).waitFor({ timeout: 3000 })
      try {
        await see('Foreground task')
        await run(() =>
          fixture.screen.db.execute('UPDATE ps_data__editferry_tasks SET data = ?', [
            JSON.stringify({ title: 'Downloaded title', title_version: 2 }),
          ]),
        )
        await see('Downloaded title')
        // Let notifications for the preceding download finish before measuring idle reads.
        await page.waitForFunction(() => performance.now() - fixture.screen.lastReadAt >= 250)
        const reads = await run(() => fixture.screen.snapshotReads)
        // Cover several former poll ticks without crossing the app's access revalidation interval.
        await run(() =>
          fixture.screen.db.execute("INSERT INTO sync_health (id, synced_at) VALUES ('scope', ?)", [
            Date.now(),
          ]),
        )
        await delay(1700)
        assert.equal(await run(() => fixture.screen.snapshotReads), reads)

        await run(() =>
          fixture.screen.db.execute(
            "INSERT INTO draft (id, title, status) VALUES ('test-draft', 'Changed draft', 'pending')",
          ),
        )
        await see('Changed draft')
        await see('Saved on this device')
        await run(() => fixture.screen.db.execute('DELETE FROM draft'))
        await see('Downloaded title')

        await run(() => fixture.screen.rollout.update({ enabled: false, revision: 2 }))
        await see('Editing and uploads are paused. Any pending edit stays on this device.')
        await run(() => fixture.screen.rollout.update({ enabled: true, revision: 3 }))
        await see('Reconnect to check access before editing resumes.')
        await page.getByRole('button', { name: 'Check again' }).click()
        await page.getByLabel('Task title', { exact: true }).waitFor({ timeout: 3000 })

        const locked = 'Reconnect to verify this device before opening the task.'
        await run(() =>
          fixture.screen.db.execute('UPDATE access SET until = ?', [Date.now() + 1000]),
        )
        await see(locked)
        await page.getByRole('button', { name: 'Check again' }).click()
        await see('Downloaded title')

        await run(() => {
          fixture.auth = { ...fixture.auth, expires_at: Math.floor(Date.now() / 1000) }
          fixture.screen.authChanged()
        })
        await see(locked)
        await run(() => {
          fixture.auth = { ...fixture.auth, expires_at: Math.floor(Date.now() / 1000) + 3600 }
          fixture.screen.authChanged()
        })
        await see('Downloaded title')
        const editor = page.getByLabel('Task title', { exact: true })
        await editor.fill('Unsaved text for this login')
        await run(() => {
          const previous = fixture.auth
          fixture.auth = {
            ...previous,
            user: { ...previous.user, last_sign_in_at: new Date().toISOString() },
            access_token: previous.access_token + '-refreshed',
          }
          fixture.screen.authChanged()
        })
        assert.equal(await editor.inputValue(), 'Unsaved text for this login')
        await run(() => {
          const user = fixture.auth.user
          fixture.login(crypto.randomUUID())
          fixture.auth.user = user
          fixture.screen.checkAccess = () => new Promise(resolve => { fixture.screen.grantNewLogin = resolve })
          fixture.screen.authChanged()
        })
        await page.waitForFunction(() => Boolean(fixture.screen.grantNewLogin))
        assert.equal(await editor.count(), 0)
        await run(() => fixture.screen.grantNewLogin(true))
        await editor.waitFor()
        assert.notEqual(await editor.inputValue(), 'Unsaved text for this login')
      } finally {
        await run(() => fixture.screen.unmount())
      }
    },
  )

  await t.test(
    'pilot screen retains an uncommitted input, reports a successful save, hides background content',
    async () => {
      await run(() => fixture.mountScreen())
      const title = page.getByLabel('Task title', { exact: true })
      await title.fill('Proposal from the screen')
      await run(() => {
        fixture.failWrites = true
      })
      await page.getByRole('button', { name: 'Save title' }).click()
      await page.getByText('Device storage could not confirm the change.', { exact: false }).waitFor()
      assert.equal(await title.inputValue(), 'Proposal from the screen')
      assert.equal(await page.getByText('Saved on this device', { exact: true }).count(), 0)
      await run(() => {
        fixture.failWrites = false
      })
      await page.getByRole('button', { name: 'Save title' }).click()
      await page.getByText('Saved on this device', { exact: true }).waitFor()
      async function visibility(value) {
        await run((value) => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value })
          document.dispatchEvent(new Event('visibilitychange'))
        }, value)
      }
      await visibility('hidden')
      await page.getByText('Verifying task access…', { exact: true }).waitFor()
      const proposal = page.getByText('Proposal from the screen', { exact: true })
      await proposal.waitFor({ state: 'detached', timeout: 3000 })
      const reads = await run(() => {
        fixture.screen.checkAccess = () => new Promise((resolve) => {
          fixture.screen.allowAccess = () => resolve(true)
        })
        return fixture.screen.snapshotReads
      })
      await visibility('visible')
      await page.waitForFunction(() => Boolean(fixture.screen.allowAccess))
      assert.equal(await run(() => fixture.screen.snapshotReads), reads)
      assert.equal(await proposal.count(), 0)
      await run(() => fixture.screen.allowAccess())
      await proposal.waitFor()
    },
  )

  await t.test('token expiry hides an offline title and its pending edit across a browser restart', async () => {
    const profile = 'token-expiry'
    const proposal = 'Offline title awaiting delivery'
    const lockedMessage = 'Reconnect to verify this device before opening the task.'
    await launch(false, profile)
    await page.waitForFunction(() => !!navigator.serviceWorker.controller)
    await page.clock.install()
    const session = await run(async () => {
      fixture.login(undefined, 60)
      // The client-side expiry estimate is later than the token deadline.
      fixture.auth.expires_at += 300
      await fixture.mountScreen('token-expiry')
      return fixture.auth
    })
    const tokenExpires = session.expires_at - 300
    const editor = page.getByLabel('Task title', { exact: true })
    await editor.waitFor()
    await browser.setOffline(true)
    await editor.fill(proposal)
    await page.getByRole('button', { name: 'Save title' }).click()
    await page.getByText('Saved on this device', { exact: true }).waitFor()
    const stored = () => run(async () => {
      const db = fixture.screen.db
      return {
        row: await db.get('SELECT title, title_version FROM editferry_tasks'),
        draft: await db.get('SELECT id, title, status FROM draft'),
        queued: (await db.getNextCrudTransaction()).crud.map(entry => entry.id),
      }
    })
    const before = await stored()
    assert.deepEqual(before.row, { title: 'Foreground task', title_version: 1 })
    assert.equal(before.draft.title, proposal)
    assert.deepEqual(before.queued, [before.draft.id])
    await page.getByRole('button', { name: 'Show sync details' }).click()
    await page.getByText('Operation ID · ' + before.draft.id, { exact: true }).waitFor()

    async function expectLocked() {
      await page.getByText(lockedMessage, { exact: true }).waitFor({ timeout: 5000 })
      assert.equal(await page.getByLabel('Task title', { exact: true }).count(), 0)
      const visible = await page.locator('body').innerText()
      for (const value of [before.row.title, proposal, before.draft.id]) assert.ok(!visible.includes(value))
      assert.deepEqual(await stored(), before)
    }

    const afterExpiry = (tokenExpires + 1) * 1000
    await page.clock.fastForward(afterExpiry - await run(() => Date.now()))
    await expectLocked()

    await launch(true, profile)
    await page.clock.install({ time: new Date(afterExpiry) })
    await run(async (session) => {
      fixture.auth = session
      await fixture.mountScreen('token-expiry')
    }, session)
    await expectLocked()

    await run(() => {
      fixture.login()
      fixture.screen.authChanged()
    })
    await page.getByRole('button', { name: 'Check again' }).click()
    await expectLocked()
    await browser.setOffline(false)
    await page.getByText(proposal, { exact: true }).waitFor()
    await page.getByText('Saved on this device', { exact: true }).waitFor()
    assert.deepEqual(await stored(), before)
  })
})
