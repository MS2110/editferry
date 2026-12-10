import { spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ready } from '../live/ready.js'
import { pilot } from '../../examples/shared/workflow.js'

const live = createRequire(new URL('../live/package.json', import.meta.url))
const { default: Postgres } = await import(live.resolve('embedded-postgres'))
const root = fileURLToPath(new URL('../..', import.meta.url))
const host = '127.0.0.1'

async function freePort() {
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise((resolve) => socket.close(resolve))
  return port
}

// A pre-existing signed-in session keeps interactive login out of both startup measurements.
function identity() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const kid = randomUUID()
  const actor = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  const user = { id: actor, email: 'pilot@example.test', last_sign_in_at: new Date().toISOString() }
  const claims = {
    sub: actor,
    role: 'authenticated',
    aud: 'authenticated',
    session_id: randomUUID(),
    iat: now,
    exp: now + 3600,
  }
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const data = encode({ alg: 'ES256', typ: 'JWT', kid }) + '.' + encode(claims)
  const signature = sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return {
    session: {
      user,
      access_token: data + '.' + signature.toString('base64url'),
      refresh_token: randomUUID(),
      expires_at: claims.exp,
      token_type: 'bearer',
    },
    keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'ES256', use: 'sig', kid }],
  }
}

export async function backend(dir, cleanup) {
  const { session, keys } = identity()
  const pgPort = await freePort()
  const password = randomBytes(32).toString('hex')
  const uri = (role, db) => `postgresql://${role}:${password}@${host}:${pgPort}/${db}`
  const postgres = new Postgres({
    databaseDir: path.join(dir, 'pg'),
    port: pgPort,
    user: 'postgres',
    password,
    persistent: false,
    onLog() {},
    onError() {},
    postgresFlags: ['-c', 'wal_level=logical', '-c', 'listen_addresses=' + host, '-k', dir],
  })
  await postgres.initialise()
  await postgres.start()
  cleanup.push(() => postgres.stop())
  const sql = postgres.getPgClient()
  await sql.connect()
  cleanup.push(() => sql.end())
  await sql.query(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE ROLE authenticator LOGIN PASSWORD '${password}';
    GRANT authenticated, anon TO authenticator;
    CREATE ROLE replication_reader LOGIN REPLICATION BYPASSRLS PASSWORD '${password}';
    CREATE ROLE bucket_writer LOGIN PASSWORD '${password}';
    CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT (nullif(current_setting('request.jwt.claims', true),'')::jsonb->>'sub')::uuid $$;
    GRANT USAGE ON SCHEMA auth TO authenticated;
  `)
  await sql.query('CREATE DATABASE buckets OWNER bucket_writer')
  const migrations = path.join(root, 'supabase/migrations')
  for (const file of (await readdir(migrations)).sort())
    await sql.query(await readFile(path.join(migrations, file), 'utf8'))
  await sql.query(`CREATE PUBLICATION powersync FOR TABLE editferry_tasks, editferry_task_grants;
    GRANT SELECT ON editferry_tasks, editferry_task_grants TO replication_reader`)
  await sql.query('INSERT INTO auth.users VALUES ($1)', [session.user.id])
  await sql.query('INSERT INTO editferry_tasks (id,workspace_id,title) VALUES ($1,$2,$3)', [
    pilot.task,
    pilot.workspace,
    'Review task brief',
  ])
  await sql.query(
    'INSERT INTO editferry_task_grants (task_id,workspace_id,user_id,read_title,rename_title) VALUES ($1,$2,$3,true,true)',
    [pilot.task, pilot.workspace, session.user.id],
  )

  function start(bin, args, env) {
    const child = spawn(bin, args, { cwd: dir, env: { ...process.env, ...env }, stdio: 'ignore' })
    child.on('error', () => {})
    cleanup.push(async () => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return
      const stopped = once(child, 'exit')
      const force = setTimeout(() => child.kill('SIGKILL'), 4000)
      child.kill()
      try {
        await stopped
      } finally {
        clearTimeout(force)
      }
    })
    return child
  }

  const restPort = await freePort()
  const rest = start(process.env.EDITFERRY_POSTGREST_BIN || 'postgrest', [], {
    PGRST_DB_URI: uri('authenticator', 'postgres'),
    PGRST_DB_ANON_ROLE: 'anon',
    PGRST_SERVER_HOST: host,
    PGRST_SERVER_PORT: restPort,
    PGRST_JWT_SECRET: JSON.stringify({ keys }),
  })
  await ready('PostgREST', `http://${host}:${restPort}/`, rest)
  const syncPort = await freePort()
  const template = await readFile(path.join(root, 'powersync/service.yaml'), 'utf8')
  await writeFile(
    path.join(dir, 'service.yaml'),
    template
      .replace('port: 8080', 'port: ' + syncPort)
      .replace('jwks_uri: !env PS_SUPABASE_JWKS_URI', 'jwks: ' + JSON.stringify({ keys })) +
      '\ntelemetry:\n  disable_telemetry_sharing: true\n',
  )
  await writeFile(
    path.join(dir, 'sync-config.yaml'),
    await readFile(path.join(root, 'powersync/sync-config.yaml')),
  )
  const service = start(
    process.execPath,
    [
      '--require',
      path.join(root, 'tests/performance/loopback.cjs'),
      path.join(root, 'tests/live/node_modules/@powersync/service-image/lib/entry.js'),
      'start',
      '-c',
      'service.yaml',
    ],
    {
      PS_SOURCE_URI: uri('replication_reader', 'postgres'),
      PS_STORAGE_URI: uri('bucket_writer', 'buckets'),
      PS_DATABASE_SSLMODE: 'disable',
    },
  )
  await ready('PowerSync', `http://${host}:${syncPort}/probes/readiness`, service, undefined, 120000)
  return { session, sql, restPort, syncPort }
}
