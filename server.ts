/**
 * Crowi for Dopame OS.
 *
 * One app backend owns the whole stack:
 *   - Redis 8.8.0 (bundled, loopback port picked at start)
 *   - Crowi API + Hocuspocus collab server (loopback port picked at start)
 *   - Crowi web, Next.js standalone (loopback port picked at start)
 *
 * The page only ever talks to this backend (same origin, `http://acde.local`).
 * HTTP and WebSocket upgrades are proxied to the child that owns the path.
 * When MongoDB is not reachable the backend serves a setup page instead of
 * crashing, and retries in the background.
 */
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as netConnect } from 'node:net'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promises as dns } from 'node:dns'
import { homedir, tmpdir } from 'node:os'
import { MongoClient } from 'mongodb'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUNTIME = join(HERE, 'runtime')
const DATA = process.env.ACDE_APP_DATA || join(HERE, '.crowi-data')
const CONFIG_FILE = join(DATA, 'config.json')
const TEMP_LOG = join(tmpdir(), `crowi-backend-${process.pid}.log`)
const DEFAULT_MONGO_URI = 'mongodb://127.0.0.1:27017/crowi'

const API_PREFIXES = ['/api', '/files', '/.well-known', '/mcp', '/collab', '/presence', '/notifications']
const WS_PREFIXES = ['/collab', '/presence', '/notifications']

type Config = {
  mongoUri: string
  secretToken: string
  encryptionKey: string
  passwordSeed: string
}

type Phase = 'starting' | 'ready' | 'mongo-down' | 'failed'

let phase: Phase = 'starting'
let lastError = ''
let starting: Promise<void> | null = null
let stopping = false

const children: { redis?: ChildProcess; api?: ChildProcess; web?: ChildProcess } = {}
let ports = { redis: 0, api: 0, web: 0 }
let logTail: string[] = []
const usedPorts = new Set<number>()
let activeRedisUrl: string | null = null
const restarting: { api: Promise<void> | null; web: Promise<void> | null } = { api: null, web: null }

function log(message: string): void {
  const line = `[${new Date().toISOString()}] [crowi] ${message}`
  process.stdout.write(`${line}\n`)
  try {
    appendFileSync(join(DATA, 'crowi.log'), `${line}\n`)
  } catch {
    // The app data directory may not exist yet on the very first line.
  }
  try {
    appendFileSync(TEMP_LOG, `${line}\n`)
  } catch {
    // Diagnostics only; a read-only temp directory must not stop the app.
  }
}

function remember(line: string): void {
  logTail.push(line.replace(/\s+$/, ''))
  if (logTail.length > 80) logTail.shift()
}

function loadConfig(): Config {
  mkdirSync(DATA, { recursive: true })
  let saved: Partial<Config> = {}
  try {
    saved = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as Partial<Config>
  } catch {
    saved = {}
  }
  return {
    mongoUri: process.env.CROWI_MONGO_URI || saved.mongoUri || DEFAULT_MONGO_URI,
    secretToken: saved.secretToken || '',
    encryptionKey: saved.encryptionKey || '',
    passwordSeed: saved.passwordSeed || '',
  }
}

function saveConfig(config: Config): void {
  mkdirSync(DATA, { recursive: true })
  writeFileSync(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
}

function configForPage(): Config {
  return loadConfig()
}

/**
 * The app data directory can be recreated (reinstall, fresh test session),
 * while MongoDB keeps the wiki. The crypto keys must survive that too, or
 * every stored user secret becomes undecryptable. Keep them in the wiki's
 * own database: the file wins when it already has keys, otherwise adopt the
 * database copy, and seed the database on first install.
 */
async function hydrateSecrets(config: Config): Promise<Config> {
  if (process.env.CROWI_MONGO_URI) {
    if (!config.secretToken || !config.encryptionKey || !config.passwordSeed) {
      config = {
        ...config,
        secretToken: randomBytes(32).toString('base64'),
        encryptionKey: randomBytes(32).toString('base64'),
        passwordSeed: randomBytes(32).toString('hex'),
      }
      saveConfig(config)
    }
    const client = new MongoClient(config.mongoUri, { serverSelectionTimeoutMS: 5000 })
    try {
      await client
        .db()
        .collection('app_settings')
        .updateOne(
          { _id: 'crowi:secrets' as never },
          {
            $setOnInsert: {
              secretToken: config.secretToken,
              encryptionKey: config.encryptionKey,
              passwordSeed: config.passwordSeed,
            },
          },
          { upsert: true },
        )
    } finally {
      await client.close().catch(() => {})
    }
    return config
  }
  const client = new MongoClient(config.mongoUri, { serverSelectionTimeoutMS: 5000 })
  try {
    await client.connect()
    const settings = client.db().collection('app_settings')
    const saved = (await settings.findOne({ _id: 'crowi:secrets' as never })) as Partial<Config> | null
    const fromDb =
      saved?.secretToken && saved?.encryptionKey && saved?.passwordSeed
        ? {
            secretToken: saved.secretToken,
            encryptionKey: saved.encryptionKey,
            passwordSeed: saved.passwordSeed,
          }
        : null

    if (fromDb) {
      if (
        config.secretToken !== fromDb.secretToken ||
        config.encryptionKey !== fromDb.encryptionKey ||
        config.passwordSeed !== fromDb.passwordSeed
      ) {
        config = { ...config, ...fromDb }
        saveConfig(config)
      }
      return config
    }

    if (!config.secretToken || !config.encryptionKey || !config.passwordSeed) {
      config = {
        ...config,
        secretToken: randomBytes(32).toString('base64'),
        encryptionKey: randomBytes(32).toString('base64'),
        passwordSeed: randomBytes(32).toString('hex'),
      }
      saveConfig(config)
    }
    await settings.updateOne(
      { _id: 'crowi:secrets' as never },
      {
        $setOnInsert: {
          secretToken: config.secretToken,
          encryptionKey: config.encryptionKey,
          passwordSeed: config.passwordSeed,
        },
      },
      { upsert: true },
    )
    return config
  } finally {
    await client.close().catch(() => {})
  }
}

function currentMongoUri(): string {
  return process.env.CROWI_MONGO_URI || configForPage().mongoUri
}

async function mongoEndpoint(uri: string): Promise<{ host: string; port: number } | null> {
  try {
    if (uri.startsWith('mongodb+srv://')) {
      const url = new URL(uri)
      const records = await dns.resolveSrv(`_mongodb._tcp.${url.hostname}`)
      if (!records.length) return null
      return { host: records[0].name, port: records[0].port }
    }
    if (!uri.startsWith('mongodb://')) return null
    const body = uri.slice('mongodb://'.length).split('/')[0]
    const first = body.split(',')[0]
    const at = first.lastIndexOf('@')
    const hostPort = at >= 0 ? first.slice(at + 1) : first
    const [host, port] = hostPort.split(':')
    if (!host) return null
    return { host, port: Number(port) || 27017 }
  } catch {
    return null
  }
}

function probeTcp(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port })
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function mongoReachable(uri: string): Promise<boolean> {
  const endpoint = await mongoEndpoint(uri)
  if (!endpoint) return false
  return probeTcp(endpoint.host, endpoint.port)
}

/**
 * acdev's preload rewrites every listen() in this process to a private
 * socket, so a "bind port 0 and read the port" probe returns 0. Pick a high
 * port and check that nothing is listening there instead.
 */
async function freePort(used: Set<number>): Promise<number> {
  for (;;) {
    // Stay below the Windows ephemeral range (49152+): a client socket can
    // take a port there between this probe and the child's later bind.
    const port = 20000 + Math.floor(Math.random() * 10000)
    if (used.has(port)) continue
    if (await probeTcp('127.0.0.1', port, 300)) continue
    used.add(port)
    return port
  }
}

async function waitTcp(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probeTcp('127.0.0.1', port, 800)) return
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error(`127.0.0.1:${port} 在 ${timeoutMs}ms 内没有就绪`)
}

function httpStatus(port: number, path: string, timeoutMs = 2000): Promise<number> {
  return new Promise((resolve) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { connection: 'close' }, timeout: timeoutMs },
      (res) => {
        res.resume()
        resolve(res.statusCode || 0)
      },
    )
    req.on('timeout', () => {
      req.destroy()
      resolve(0)
    })
    req.on('error', () => resolve(0))
    req.end()
  })
}

async function waitHttp(port: number, path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = await httpStatus(port, path)
    if (status >= 200 && status < 500) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`${path} 在 ${timeoutMs}ms 内没有就绪`)
}

async function waitHttpOrExit(
  port: number,
  path: string,
  timeoutMs: number,
  child: ChildProcess,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`子进程在 ${path} 就绪前退出（${child.exitCode ?? child.signalCode ?? '未知'}）`)
    }
    const status = await httpStatus(port, path)
    if (status >= 200 && status < 500) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`${path} 在 ${timeoutMs}ms 内没有就绪`)
}

function pipeChild(name: 'redis' | 'api' | 'web', child: ChildProcess): void {
  const write = (chunk: Buffer): void => {
    const text = chunk.toString()
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue
      remember(line)
      process.stdout.write(`[crowi:${name}] ${line}\n`)
    }
  }
  child.stdout?.on('data', write)
  child.stderr?.on('data', write)
}

/**
 * Children write straight to this backend's stdout. Piping them through an
 * intermediate `child.stdout.on('data')` stalls Bun's child startup when
 * this backend itself runs behind acdev's preload; inheriting the handle
 * keeps the log lines (without the `[crowi:api]` prefix) and always works.
 */
const CHILD_STDIO: ('ignore' | 'inherit')[] = ['ignore', 'inherit', 'inherit']

function onExit(name: 'redis' | 'api' | 'web', child: ChildProcess): void {
  child.once('exit', (code, signal) => {
    if (stopping) return
    if (children[name] !== child) return
    children[name] = undefined
    if (phase === 'ready') {
      lastError = `${name} 进程已退出（${code ?? signal ?? '未知'}）`
      log(lastError)
      if (name !== 'redis') {
        // Keep the rest of the stack (and the page) alive: replacing only the
        // dead child avoids dropping open documents and in-flight requests.
        void restartChild(name)
      } else {
        phase = 'failed'
      }
    } else if (phase === 'starting') {
      lastError = `${name} 进程启动时退出（${code ?? signal ?? '未知'}），详见上方日志`
      log(lastError)
    }
  })
}

function restartChild(name: 'api' | 'web'): Promise<void> {
  if (restarting[name]) return restarting[name]
  const task = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const port = await freePort(usedPorts)
      try {
        if (name === 'api') {
          children.api = startApi(port, loadConfig(), activeRedisUrl)
          await waitHttpOrExit(port, '/api/app/info', 90000, children.api)
          ports = { ...ports, api: port }
        } else {
          children.web = startWeb(port)
          await waitHttpOrExit(port, '/', 60000, children.web)
          ports = { ...ports, web: port }
        }
        log(`${name} 已在 127.0.0.1:${port} 重新启动`)
        return
      } catch (error) {
        log(`${name} 重启失败：${(error as Error).message}`)
        children[name]?.kill('SIGKILL')
        children[name] = undefined
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
    phase = 'failed'
    lastError = `${name} 无法重新启动，详见上方日志`
    log(lastError)
  })().finally(() => {
    restarting[name] = null
  })
  restarting[name] = task
  return task
}

function startRedis(port: number): ChildProcess {
  const dir = join(RUNTIME, 'redis')
  const server = join(dir, 'redis-server')
  let loader = join(dir, 'ld-musl-x86_64.so.1')
  const dataDir = join(DATA, 'redis')
  mkdirSync(dataDir, { recursive: true })
  try {
    chmodSync(server, 0o755)
    chmodSync(loader, 0o755)
  } catch {
    // Windows: executable bits do not exist; the package is built on Linux.
    // Installed package: the folder is read-only, see below.
  }
  if (process.platform !== 'win32') {
    try {
      accessSync(loader, constants.X_OK)
    } catch {
      // The installed package folder is read-only and its files carry no executable bit, so the chmod above
      // cannot help. Run a copy of the loader from the writable app data directory (as with bun); the loader
      // only reads redis-server, which stays in the package.
      const copy = join(DATA, 'bin', 'redis', 'ld-musl-x86_64.so.1')
      if (!existsSync(copy) || statSync(copy).size !== statSync(loader).size) {
        mkdirSync(dirname(copy), { recursive: true })
        copyFileSync(loader, copy)
      }
      chmodSync(copy, 0o755)
      loader = copy
    }
  }
  const child = spawn(
    loader,
    [
      '--library-path',
      dir,
      server,
      '--port',
      String(port),
      '--bind',
      '127.0.0.1',
      '--protected-mode',
      'no',
      '--save',
      '',
      '--appendonly',
      'no',
      '--daemonize',
      'no',
      '--dir',
      dataDir,
    ],
    { cwd: dataDir, stdio: CHILD_STDIO },
  )
  pipeChild('redis', child)
  onExit('redis', child)
  return child
}

function apiEntry(): string {
  return join(RUNTIME, 'api', 'node_modules', '@crowi', 'api', 'dist', 'app.js')
}

/**
 * Children need a real JavaScript runtime. Under `acdev dev`/`acdev test`
 * `process.execPath` is acdev's own launcher (a Bun host that takes app
 * commands, not a script path), so it cannot run the API or Next.
 * Dopame OS gets the bundled Linux Bun; Windows development asks PATH for
 * bun and only falls back to `process.execPath` when that is bun itself.
 */
function childRuntime(): string {
  const override = process.env.CROWI_CHILD_RUNTIME
  if (override) return override

  if (process.platform !== 'win32') {
    return bundledBun() ?? 'bun'
  }

  const which = typeof Bun !== 'undefined' ? Bun.which('bun') : null
  if (which) return which
  const local = join(homedir(), '.bun', 'bin', 'bun.exe')
  if (existsSync(local)) return local
  return process.execPath
}

/**
 * The Linux Bun binary is ~102 MiB, over GitHub's 100 MiB per-file limit, so
 * the repository ships `runtime/bun/bun.gz` instead. Unpack it once into the
 * writable app data directory and reuse that copy afterwards. The cached size
 * marker makes a rebuilt package replace a stale copy.
 */
function bundledBun(): string | null {
  const direct = join(RUNTIME, 'bun', 'bun')
  if (existsSync(direct)) {
    try {
      chmodSync(direct, 0o755)
    } catch {
      // packaged read-only: the build already made it executable
    }
    return direct
  }

  const packed = join(RUNTIME, 'bun', 'bun.gz')
  if (!existsSync(packed)) return null

  const cached = join(DATA, 'bin', 'bun')
  const stamp = join(DATA, 'bin', 'bun.gz.size')
  const packedSize = String(statSync(packed).size)
  let cachedSize = ''
  try {
    cachedSize = readFileSync(stamp, 'utf8').trim()
  } catch {
    cachedSize = ''
  }

  try {
    if (!existsSync(cached) || cachedSize !== packedSize) {
      mkdirSync(dirname(cached), { recursive: true })
      log(`unpacking bundled bun (${packedSize} bytes) to ${cached}`)
      writeFileSync(cached, gunzipSync(readFileSync(packed)), { mode: 0o755 })
      writeFileSync(stamp, packedSize)
    }
    chmodSync(cached, 0o755)
    return cached
  } catch (error) {
    lastError = `无法解压随包 Bun：${error instanceof Error ? error.message : String(error)}`
    log(lastError)
    return null
  }
}

/**
 * acdev runs this backend through its own preload: the process may carry
 * `BUN_OPTIONS=--preload …acde-listen.js` and the ACDE_APP_CHANNEL /
 * ACDE_APP_SOCKETS handshake. Children must not inherit that: with the
 * preload they rewrite `listen()` to a socket path that the parent never
 * connects to, and boot stalls forever. Keep only the data directory.
 */
function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key === 'BUN_OPTIONS' || key === 'NODE_OPTIONS') continue
    if (key.startsWith('ACDE_APP_') && key !== 'ACDE_APP_DATA') continue
    env[key] = value
  }
  return { ...env, ...extra }
}

/**
 * The API resolves plugins from `crowi.config.json` relative to its working
 * directory (the writable app data dir). Without a local `node_modules`,
 * Bun falls back to its global install cache / registry, which can hang on a
 * clean machine. Link the packaged runtime modules into the data dir.
 */
function ensurePluginModulesLink(): void {
  const link = join(DATA, 'node_modules')
  if (existsSync(link)) return
  try {
    lstatSync(link)
    unlinkSync(link)
  } catch {
    // Missing, or a real directory that we must not replace.
  }
  try {
    symlinkSync(
      join(RUNTIME, 'api', 'node_modules'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
  } catch (error) {
    console.warn(`[crowi] could not link runtime node_modules: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function startApi(port: number, config: Config, redisUrl: string | null): ChildProcess {
  // The API resolves `crowi.config.json` from its working directory. Keep
  // that directory inside the writable app data (storage defaults to
  // ./uploads there) and refresh the plugin list from the package.
  ensurePluginModulesLink()
  copyFileSync(join(RUNTIME, 'api', 'crowi.config.json'), join(DATA, 'crowi.config.json'))
  const env = childEnv({
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    NODE_ENV: 'production',
    CLIENT_URL: process.env.CROWI_CLIENT_URL || 'http://acde.local',
    MONGO_URI: currentMongoUri(),
    ...(redisUrl ? { REDIS_URL: redisUrl } : {}),
    REDIS_KEY_PREFIX: 'crowi',
    SECRET_TOKEN: config.secretToken,
    CROWI_ENCRYPTION_KEY: config.encryptionKey,
    PASSWORD_SEED: config.passwordSeed,
    ENABLE_DNSCACHE: 'false',
  })
  const child = spawn(childRuntime(), [apiEntry()], {
    cwd: DATA,
    env,
    stdio: CHILD_STDIO,
  })
  pipeChild('api', child)
  onExit('api', child)
  return child
}

function startWeb(port: number): ChildProcess {
  const dir = join(RUNTIME, 'web')
  const child = spawn(childRuntime(), [join(dir, 'server.js')], {
    cwd: dir,
    env: childEnv({
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
    }),
    stdio: CHILD_STDIO,
  })
  pipeChild('web', child)
  onExit('web', child)
  return child
}

async function stopStack(): Promise<void> {
  stopping = true
  const list = [children.web, children.api, children.redis].filter(Boolean) as ChildProcess[]
  children.web = undefined
  children.api = undefined
  children.redis = undefined
  await Promise.all(
    list.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null) return resolve()
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL')
            } catch {
              // already gone
            }
            resolve()
          }, 4000)
          child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
          try {
            child.kill('SIGTERM')
          } catch {
            clearTimeout(timer)
            resolve()
          }
        }),
    ),
  )
  stopping = false
}

async function startStack(config: Config): Promise<void> {
  await stopStack()
  logTail = []
  const windows = process.platform === 'win32'
  usedPorts.clear()
  let redisPort = windows ? 6379 : await freePort(usedPorts)
  usedPorts.add(redisPort)
  let redisUrl: string | null = `redis://127.0.0.1:${redisPort}`
  let apiPort = await freePort(usedPorts)
  let webPort = await freePort(usedPorts)
  ports = { redis: redisPort, api: apiPort, web: webPort }
  log(`starting redis=127.0.0.1:${redisPort} api=127.0.0.1:${apiPort} web=127.0.0.1:${webPort}`)

  if (windows) {
    // acdev dev on Windows runs this backend for Windows, so the bundled
    // Linux redis-server cannot start. Use a local Redis for development;
    // on Dopame OS (Linux) the bundled Redis is always started below.
    if (await probeTcp('127.0.0.1', redisPort)) {
      log('using local development Redis on 127.0.0.1:6379')
    } else {
      redisUrl = null
      log('no local development Redis; continuing without Redis')
    }
  } else {
    children.redis = startRedis(redisPort)
    await waitTcp(redisPort, 20000)
    log('redis ready')
  }
  activeRedisUrl = redisUrl

  let apiError: unknown = null
  for (let attempt = 0; attempt < 3; attempt++) {
    children.api = startApi(apiPort, config, redisUrl)
    try {
      await waitHttpOrExit(apiPort, '/api/app/info', 90000, children.api)
      apiError = null
      break
    } catch (error) {
      apiError = error
      log(`api did not come up on 127.0.0.1:${apiPort}；retrying on another port`)
      children.api?.kill('SIGKILL')
      children.api = undefined
      apiPort = await freePort(usedPorts)
      ports = { ...ports, api: apiPort }
    }
  }
  if (apiError) throw apiError

  try {
    // A random loopback port can still be taken by a process that is still
    // shutting down (Next exits with EADDRINUSE). Retry the web child on a
    // fresh port instead of failing the whole stack.
    let webError: unknown = null
    for (let attempt = 0; attempt < 3; attempt++) {
      children.web = startWeb(webPort)
      try {
        await waitHttp(webPort, '/', 60000)
        webError = null
        break
      } catch (error) {
        webError = error
        log(`web did not come up on 127.0.0.1:${webPort}; retrying on another port`)
        children.web?.kill('SIGKILL')
        children.web = undefined
        webPort = await freePort(usedPorts)
        ports = { ...ports, web: webPort }
      }
    }
    if (webError) throw webError

    // Warm the two entry pages before the setup page sends the browser
    // there, so the first navigation does not race a cold Next route.
    await Promise.all([waitHttp(webPort, '/installer', 60000), waitHttp(webPort, '/login', 60000)])
  } catch (error) {
    const detail = logTail.slice(-12).join('\n')
    throw new Error(`${(error as Error).message}${detail ? `\n${detail}` : ''}`)
  }
  log('api and web ready')
}

async function ensureStack(): Promise<void> {
  if (starting) return starting
  if (phase === 'ready') return
  starting = (async () => {
    phase = 'starting'
    lastError = ''
    const config = loadConfig()
    try {
      if (!(await mongoReachable(currentMongoUri()))) {
        phase = 'mongo-down'
        log(`MongoDB 未连接：${currentMongoUri()}`)
        return
      }
      const ready = await hydrateSecrets(config)
      if (ready.secretToken !== config.secretToken) log('已沿用 MongoDB 中已有的安全密钥')
      await startStack(ready)
      phase = 'ready'
    } catch (error) {
      phase = 'failed'
      lastError = (error as Error).message
      log(`启动失败：${lastError}`)
    } finally {
      starting = null
    }
  })()
  return starting
}

async function waitReady(maxMs = 180_000): Promise<boolean> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (phase === 'ready') return true
    if (phase === 'mongo-down' || phase === 'failed') return false
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return phase === 'ready'
}

async function waitApiRestart(maxMs = 60_000): Promise<boolean> {
  const task = restarting.api
  if (!task) return phase === 'ready'
  await Promise.race([
    task.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, maxMs)),
  ])
  return !restarting.api && phase === 'ready'
}

function isApiPath(url: string): boolean {
  const path = url.split('?')[0]
  return API_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}

function isApiUpgrade(url: string): boolean {
  const path = url.split('?')[0]
  return WS_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}

/**
 * Bun's `Request` cannot be rebuilt from another `Request` that carries a
 * streaming body, so the API's own `/api` prefix stripper (which does
 * `new Request(url, request)`) answers every non-GET request with an empty
 * 500. Strip the prefix here instead and hand the API an already-final path;
 * its stripper then sees no prefix and returns the request untouched.
 */
function apiUpstreamPath(url: string): string {
  const query = url.indexOf('?')
  const path = query === -1 ? url : url.slice(0, query)
  const search = query === -1 ? '' : url.slice(query)
  if (path === '/api') return `/${search}`
  if (path.startsWith('/api/')) return `${path.slice('/api'.length)}${search}`
  return url
}

function proxyHttp(req: IncomingMessage, res: ServerResponse, port: number, upstreamPath?: string): void {
  const upstream = httpRequest(
    {
      host: '127.0.0.1',
      port,
      method: req.method,
      path: upstreamPath || req.url,
      headers: req.headers,
    },
    (response) => {
      const contentType = String(response.headers['content-type'] || '')
      const inject =
        port === ports.web &&
        response.statusCode === 200 &&
        contentType.includes('text/html') &&
        !/^\/(installer|login)(\/|\?|$)/.test(req.url || '/')
      if (inject) {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const original = Buffer.concat(chunks).toString('utf8')
          const body = injectUi(original)
          const headers = { ...response.headers }
          delete headers['transfer-encoding']
          headers['content-length'] = String(Buffer.byteLength(body))
          res.writeHead(response.statusCode || 502, headers)
          res.end(body)
        })
        return
      }
      res.writeHead(response.statusCode || 502, response.headers)
      response.pipe(res)
    },
  )
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    }
    res.end(`Crowi upstream error: ${error.message}`)
  })
  req.pipe(upstream)
}

function proxyUpgrade(req: IncomingMessage, socket: NodeJS.ReadWriteStream, head: Buffer): void {
  const upstream = netConnect(ports.api, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      lines.push(`${req.rawHeaders[index]}: ${req.rawHeaders[index + 1]}`)
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (head.length) upstream.write(head)
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
}

function htmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function setupPage(): string {
  const config = configForPage()
  const details =
    phase === 'mongo-down'
      ? 'MongoDB 没有在监听。请在 Dopame OS 上安装并启动 MongoDB，再点“重试”。'
      : phase === 'starting'
        ? `正在启动 Crowi 的 Redis、API 和 Web 进程，请稍候。（child runtime: ${childRuntime()}）`
        : `启动失败：${lastError || '未知错误'}`
  const title =
    phase === 'mongo-down' ? 'MongoDB 未连接' : phase === 'starting' ? 'Crowi 正在启动' : 'Crowi 启动失败'
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Crowi · ${title}</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", sans-serif; background: #f5f6f8; color: #1f2328; }
main { max-width: 640px; margin: 12vh auto; background: #fff; border: 1px solid #e4e7ec; border-radius: 14px; padding: 32px 36px; box-shadow: 0 12px 40px rgb(16 24 40 / 8%); }
h1 { margin: 0 0 8px; font-size: 22px; }
p { margin: 0 0 14px; color: #475467; }
code { background: #f2f4f7; padding: 1px 6px; border-radius: 5px; }
label { display: block; margin: 20px 0 6px; font-weight: 600; }
input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #d0d5dd; border-radius: 8px; font: inherit; }
button { margin-top: 14px; padding: 9px 18px; border: 0; border-radius: 8px; background: #1f6feb; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
button.secondary { background: #eef2f6; color: #344054; margin-left: 8px; }
.state { margin-top: 18px; padding: 12px 14px; border-radius: 8px; background: #fff7e6; border: 1px solid #ffe0a3; color: #7a4d00; white-space: pre-wrap; }
@media (prefers-color-scheme: dark) {
  body { background: #0d1117; color: #e6edf3; }
  main { background: #161b22; border-color: #30363d; }
  p { color: #9aa4af; }
  code { background: #21262d; }
  input { background: #0d1117; color: #e6edf3; border-color: #30363d; }
  button.secondary { background: #21262d; color: #e6edf3; }
  .state { background: #2b2111; border-color: #5c4413; color: #e3b341; }
}
</style>
</head>
<body>
<main>
  <h1>${title}</h1>
  <p>Crowi 的页面、历史和配置保存在 MongoDB 中。MongoDB 由 Dopame OS 现场安装，不随应用打包。</p>
  <p>当前地址：<code>${htmlEscape(currentMongoUri())}</code></p>
  <p>配置文件：<code>${htmlEscape(CONFIG_FILE)}</code></p>
  <div class="state">${htmlEscape(details)}</div>
  <form method="post" action="/__crowi/config">
    <label for="mongoUri">MongoDB 地址</label>
    <input id="mongoUri" name="mongoUri" value="${htmlEscape(config.mongoUri)}" placeholder="mongodb://127.0.0.1:27017/crowi" spellcheck="false">
    <button type="submit">保存并重试</button>
    <button class="secondary" type="button" onclick="location.href='/__crowi/retry'">只重试</button>
  </form>
  <p style="margin-top:22px;font-size:13px">安装示例（Arch 系）：<code>sudo pacman -S mongodb-bin &amp;&amp; sudo systemctl enable --now mongod</code></p>
</main>
<script>
(() => {
  const tick = async () => {
    try {
      const res = await fetch('/__crowi/status', { cache: 'no-store' })
      const status = await res.json()
      if (status.phase === 'ready') {
        location.reload()
        return
      }
    } catch {}
    setTimeout(tick, 2000)
  }
  setTimeout(tick, 2000)
})()
</script>
</body>
</html>`
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

type Json = Record<string, unknown>

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let value = 0xffffffff
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function dosDateTime(date: Date): { time: number; date: number } {
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  }
}

function zipStored(files: { name: string; content: Buffer }[]): Buffer {
  const entries: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  const stamp = dosDateTime(new Date())
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const checksum = crc32(file.content)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(stamp.time, 10)
    local.writeUInt16LE(stamp.date, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(file.content.length, 18)
    local.writeUInt32LE(file.content.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    entries.push(local, name, file.content)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(0, 10)
    header.writeUInt16LE(stamp.time, 12)
    header.writeUInt16LE(stamp.date, 14)
    header.writeUInt32LE(checksum, 16)
    header.writeUInt32LE(file.content.length, 20)
    header.writeUInt32LE(file.content.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0, 38)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += local.length + name.length + file.content.length
  }
  const centralSize = central.reduce((sum, buffer) => sum + buffer.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...entries, ...central, end])
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

function sendDownload(
  res: ServerResponse,
  filename: string,
  contentType: string,
  body: Buffer,
): void {
  res.writeHead(200, {
    'content-type': contentType,
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

const CROWI_UI_SCRIPT = `<script>
(() => {
  if (window.__crowiUiInstalled) return
  window.__crowiUiInstalled = true
  const state = { tag: '' }
  const style = document.createElement('style')
  style.textContent = '[data-crowi-ui]{position:fixed;right:18px;bottom:18px;z-index:2147483000;display:flex;flex-direction:column;gap:6px;align-items:flex-end;font:13px/1.4 system-ui,sans-serif}[data-crowi-ui] button,[data-crowi-ui] input,[data-crowi-ui] select{font:inherit;padding:6px 10px;border:1px solid #d0d5dd;border-radius:7px;background:#fff;color:#1f2328;cursor:pointer}[data-crowi-ui] button:hover{background:#eef4ff}[data-crowi-ui] .panel{background:#fff;border:1px solid #d0d5dd;border-radius:9px;padding:10px;box-shadow:0 8px 28px #10204022;max-width:340px;color:#1f2328}[data-crowi-ui] .row{display:flex;gap:6px;margin-top:6px}[data-crowi-ui] input{flex:1;min-width:150px;cursor:text}'
  document.head.appendChild(style)
  const root = document.createElement('div')
  root.setAttribute('data-crowi-ui', '')
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', 'Crowi 扩展工具栏')
  root.innerHTML = '<div class="panel" role="status" aria-live="polite" aria-label="操作结果" hidden></div><button type="button" data-act="export" data-crowi-action="export-page" aria-label="导出本页 Markdown">导出本页 Markdown</button><button type="button" data-act="tree" data-crowi-action="export-tree" aria-label="导出子树 ZIP">导出子树 ZIP</button><button type="button" data-act="health" data-crowi-action="health-report" aria-label="站点体检">站点体检</button><button type="button" data-act="tags" data-crowi-action="tags" aria-label="标签浏览">标签浏览</button>'
  document.body.appendChild(root)
  const panel = root.querySelector('.panel')
  const notify = (text) => {
    panel.hidden = false
    panel.textContent = text
    setTimeout(() => { panel.hidden = true }, 8000)
  }
  const currentPath = () => {
    const match = location.pathname.match(/^\\/(_edit\\?path=)?(.+)$/)
    if (match) return decodeURIComponent(match[2]).replace(/\\/$/, '')
    return '/'
  }
  const withCredential = (url) => {
    const token = localStorage.getItem('accessToken') || ''
    if (!token) return url
    return url + (url.includes('?') ? '&' : '?') + 'credential=' + encodeURIComponent(token)
  }
  const download = async (url, name) => {
    const response = await fetch(withCredential(url))
    if (!response.ok) throw new Error(await response.text())
    const blob = await response.blob()
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = name
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(link.href)
  }
  root.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-act]')
    if (!button) return
    try {
      const path = currentPath()
      if (button.dataset.act === 'export') {
        await download('/__crowi/api/export?path=' + encodeURIComponent(path), path.replace(/^\\//, '').replace(/\\//g, '--') + '.md')
        notify('已导出：' + path)
      } else if (button.dataset.act === 'tree') {
        await download('/__crowi/api/export-tree?path=' + encodeURIComponent(path), path.replace(/^\\//, '').replace(/\\//g, '--') + '-pages.zip')
        notify('已导出页面树：' + path)
      } else if (button.dataset.act === 'health') {
        const report = await fetch(withCredential('/__crowi/api/health-report')).then(r => r.json())
        panel.hidden = false
        panel.textContent = '站点体检：共 ' + report.totalPages + ' 页；空页 ' + report.emptyPages.length + '；重复标题 ' + report.duplicateTitles.length + '；断链 ' + report.brokenLinks.length
      } else if (button.dataset.act === 'tags') {
        const data = await fetch(withCredential('/__crowi/api/tags')).then(r => r.json())
        panel.hidden = false
        panel.textContent = '标签：' + (data.tags.length ? data.tags.join('、') : '暂无；在页面正文加“## 标签”小节，每行写一个 - 标签名')
      }
    } catch (error) {
      notify('操作失败：' + error.message)
    }
  })
  const registerActions = () => {
    if (window.__crowiActionsRegistered) return
    window.__crowiActionsRegistered = true
    import('acde:actions').then(({ actions }) => {
      const run = (name, args) => fetch(withCredential('/__crowi/api/action'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args }) }).then(async r => {
        const body = await r.json()
        if (body?.ok) return { ok: true, output: body.output }
        return { ok: false, error: { code: body?.error?.code || 'crowi_action_failed', message: body?.error?.message || ('action failed: ' + r.status) } }
      })
      actions.handle('create_page', (args) => run('create_page', args))
      actions.handle('append_to_page', (args) => run('append_to_page', args))
      actions.handle('list_page_revisions', (args) => run('list_page_revisions', args))
      window.__crowiActionsReady = true
    }).catch(() => {
      window.__crowiActionsRegistered = false
    })
  }
  registerActions()
  setInterval(registerActions, 1000)
})()
</script>`

function injectUi(html: string): string {
  if (html.includes('__crowiUiInstalled')) return html
  if (html.includes('</body>')) return html.replace('</body>', `${CROWI_UI_SCRIPT}</body>`)
  return `${html}${CROWI_UI_SCRIPT}`
}

function parseBearer(req: IncomingMessage): string {
  const header = req.headers.authorization || ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

function credential(req: IncomingMessage): string {
  const fromHeader = parseBearer(req)
  const fromQuery = new URL(req.url || '/', 'http://acde.local').searchParams.get('credential')
  return fromHeader || fromQuery || ''
}

async function callApi(
  req: IncomingMessage,
  path: string,
  method = 'GET',
  body?: Json,
): Promise<{ status: number; value: Json }> {
  const token = parseBearer(req)
  const headers: Record<string, string> = { accept: 'application/json' }
  const fromQuery = new URL(req.url || '/', 'http://acde.local').searchParams.get('credential')
  const authToken = token || fromQuery
  if (authToken) headers.authorization = `Bearer ${authToken}`
  if (body) headers['content-type'] = 'application/json'
  const response = await fetch(`http://127.0.0.1:${ports.api}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let value: Json = {}
  try {
    value = text ? (JSON.parse(text) as Json) : {}
  } catch {
    value = { detail: text.slice(0, 500) }
  }
  return { status: response.status, value }
}

async function apiIdentity(req: IncomingMessage): Promise<string> {
  return credential(req)
}

function bodyText(value: Json): string {
  for (const key of ['body', 'markdown', 'content']) {
    const candidate = value[key]
    if (typeof candidate === 'string') return candidate
  }
  const revision = value.revision
  if (revision && typeof revision === 'object') {
    const candidate = (revision as Json).body
    if (typeof candidate === 'string') return candidate
  }
  return ''
}

function pagePath(value: Json): string {
  for (const key of ['path', 'pagePath']) {
    const candidate = value[key]
    if (typeof candidate === 'string') return candidate
  }
  return ''
}

function pageId(value: Json): string {
  const candidate = value._id || value.id || value.page_id
  return typeof candidate === 'string' ? candidate : ''
}

async function getPage(req: IncomingMessage, path: string): Promise<Json | null> {
  const result = await callApi(req, `/pages?path=${encodeURIComponent(path)}`)
  if (result.status !== 200) return null
  const page = result.value.page
  return page && typeof page === 'object' ? (page as Json) : null
}

async function getPageBody(req: IncomingMessage, path: string): Promise<string> {
  const page = await getPage(req, path)
  if (!page) throw new Error(`找不到页面：${path}`)
  const body = bodyText(page)
  if (body) return body
  const id = pageId(page)
  if (!id) throw new Error(`页面没有正文：${path}`)
  const detail = await callApi(req, `/pages?page_id=${encodeURIComponent(id)}`)
  return bodyText(detail.value.page as Json || {})
}

async function listPages(req: IncomingMessage, prefix = ''): Promise<Json[]> {
  const pages: Json[] = []
  for (let offset = 0; offset < 2000; offset += 100) {
    const query = new URLSearchParams({ limit: '100', offset: String(offset), sort: 'path', order: 'asc' })
    if (prefix) query.set('path_prefix', prefix)
    const result = await callApi(req, `/pages/list?${query}`)
    if (result.status !== 200) throw new Error(`列出页面失败：${result.status}`)
    const rows = result.value.pages
    if (!Array.isArray(rows) || rows.length === 0) break
    pages.push(...(rows as Json[]))
    if (rows.length < 100) break
  }
  return pages
}

async function collectBodyText(req: IncomingMessage, page: Json): Promise<string> {
  const body = bodyText(page)
  if (body) return body
  const id = pageId(page)
  if (!id) return ''
  const detail = await callApi(req, `/pages?page_id=${encodeURIComponent(id)}`)
  return bodyText((detail.value.page as Json) || {})
}

async function listWikiPages(req: IncomingMessage): Promise<{ path: string; id: string; body: string }[]> {
  const result: { path: string; id: string; body: string }[] = []
  for (const page of await listPages(req)) {
    const path = pagePathValue(page)
    if (!path) continue
    result.push({ path, id: pageId(page), body: await collectBodyText(req, page) })
  }
  return result
}

function normalizePagePath(path: string): string {
  if (!path.startsWith('/')) return `/${path}`
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

function tagsFromBody(body: string): string[] {
  const tags = new Set<string>()
  for (const line of body.split(/\r?\n/)) {
    if (/^##\s+标签\s*$/i.test(line.trim())) continue
    const match = line.match(/^\s*[-*]\s+([^\s#][^#]*?)\s*(?:#\S+)?\s*$/)
    if (!match) continue
    const tag = match[1].trim()
    if (tag && tag.length <= 60 && !tag.includes('/')) tags.add(tag)
  }
  return [...tags]
}

function safeFilename(path: string): string {
  const cleaned = path.replace(/^\/+/, '').replace(/[\\?%*:|"<>]/g, '_').replace(/\//g, '--')
  return cleaned || 'page'
}

async function handleFeatureApi(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (!path.startsWith('/__crowi/')) return false

  if (path === '/__crowi/status' || path === '/__crowi/retry' || path === '/__crowi/config') {
    return false
  }

  if (
    path !== '/__crowi/status' &&
    path !== '/__crowi/retry' &&
    path !== '/__crowi/config' &&
    phase !== 'ready'
  ) {
    sendJson(res, 503, { error: 'crowi_not_ready', phase })
    return true
  }

  const query = new URL(req.url || '/', 'http://acde.local').searchParams
  const method = req.method || 'GET'

  try {
    if (path === '/__crowi/actions' && method === 'GET') {
      sendJson(res, 200, { ok: true, actions: ['create_page', 'append_to_page', 'list_page_revisions'] })
      return true
    }

    if (path === '/__crowi/api/export' && method === 'GET') {
      const pagePath = normalizePagePath(query.get('path') || '')
      if (!pagePath || pagePath === '/') throw new Error('缺少 path 参数')
      const body = await getPageBody(req, pagePath)
      sendDownload(res, `${safeFilename(pagePath)}.md`, 'text/markdown; charset=utf-8', Buffer.from(body, 'utf8'))
      return true
    }

    if (path === '/__crowi/api/export-tree' && method === 'GET') {
      const root = normalizePagePath(query.get('path') || '')
      if (!root || root === '/') throw new Error('缺少 path 参数')
      const pages = await listWikiPages(req)
      const scoped = pages.filter((page) => page.path === root || page.path.startsWith(`${root}/`))
      if (!scoped.length) throw new Error(`页面树为空：${root}`)
      const files: { name: string; content: Buffer }[] = []
      const usedNames = new Set<string>()
      for (const page of scoped) {
        let filename = `${page.path.replace(/^\/+/, '').replace(/[\\?%*:|"<>]/g, '_')}.md`
        if (usedNames.has(filename)) filename = `${filename}.${page.id || 'dup'}`
        usedNames.add(filename)
        files.push({ name: filename, content: Buffer.from(page.body, 'utf8') })
      }
      const archive = zipStored(files)
      sendDownload(res, `${safeFilename(root)}-pages.zip`, 'application/zip', archive)
      return true
    }

    if (path === '/__crowi/api/health-report' && method === 'GET') {
      const pages = await listWikiPages(req)
      const paths = new Set<string>()
      const bodies = new Map<string, string>()
      for (const page of pages) {
        paths.add(page.path)
        bodies.set(page.path, page.body)
      }
      const emptyPages: string[] = []
      const duplicateTitles: string[] = []
      const brokenLinks: { from: string; to: string }[] = []
      const titleCounts = new Map<string, number>()
      for (const page of pages) {
        const pagePath = page.path
        const body = bodies.get(pagePath) || ''
        if (!body.trim()) emptyPages.push(pagePath)
        const title = body.match(/^#\s+(.+)$/m)?.[1]?.trim()
        if (title) titleCounts.set(title, (titleCounts.get(title) || 0) + 1)
        for (const match of body.matchAll(/\[[^\]]*\]\((\/[^)\s]+)\)/g)) {
          const target = normalizePagePath(match[1].split('#')[0])
          if (target && !paths.has(target)) brokenLinks.push({ from: pagePath, to: target })
        }
      }
      for (const [title, count] of titleCounts) {
        if (count > 1) duplicateTitles.push(`${title} (${count})`)
      }
      sendJson(res, 200, {
        ok: true,
        totalPages: pages.length,
        emptyPages,
        duplicateTitles: duplicateTitles.sort(),
        brokenLinks: brokenLinks.slice(0, 100),
      })
      return true
    }

    if (path === '/__crowi/api/tags' && method === 'GET') {
      const tag = query.get('tag') || ''
      const index: Record<string, string[]> = {}
      for (const page of await listWikiPages(req)) {
        for (const item of tagsFromBody(page.body)) {
          index[item] = index[item] || []
          index[item].push(page.path)
        }
      }
      if (tag) {
        sendJson(res, 200, { ok: true, tag, pages: index[tag] || [] })
      } else {
        sendJson(res, 200, {
          ok: true,
          tags: Object.keys(index).sort((left, right) => index[right].length - index[left].length || left.localeCompare(right)),
          index,
        })
      }
      return true
    }

    if (path === '/__crowi/api/action' && method === 'POST') {
      const raw = await readBody(req)
      const input = raw ? (JSON.parse(raw) as Json) : {}
      const name = typeof input.name === 'string' ? input.name : ''
      const args = input.args && typeof input.args === 'object' ? (input.args as Json) : {}
      if (name === 'create_page') {
        const target = normalizePagePath(String(args.path || ''))
        const body = String(args.body || '')
        if (!target || target === '/' || !body.trim()) throw new Error('create_page 需要 path 和 body')
        const result = await callApi(req, '/pages', 'POST', { path: target, body })
        if (result.status >= 400) throw new Error(`create_page 失败：${result.status} ${JSON.stringify(result.value)}`)
        sendJson(res, 200, { ok: true, output: { path: target, pageId: pageId(result.value.page as Json || {}) } })
        return true
      }
      if (name === 'append_to_page') {
        const target = normalizePagePath(String(args.path || ''))
        const text = String(args.text || '')
        if (!target || target === '/' || !text.trim()) throw new Error('append_to_page 需要 path 和 text')
        const page = await getPage(req, target)
        if (!page) throw new Error(`找不到页面：${target}`)
        const body = `${bodyText(page).replace(/\s+$/, '')}\n\n${text}\n`
        const id = pageId(page)
        const result = await callApi(req, '/pages', 'PUT', { page_id: id, body })
        if (result.status >= 400) throw new Error(`append_to_page 失败：${result.status} ${JSON.stringify(result.value)}`)
        sendJson(res, 200, { ok: true, output: { path: target, pageId: id } })
        return true
      }
      if (name === 'list_page_revisions') {
        const target = normalizePagePath(String(args.path || ''))
        const limit = Math.max(1, Math.min(50, Number(args.limit) || 10))
        if (!target || target === '/') throw new Error('list_page_revisions 需要 path')
        const page = await getPage(req, target)
        if (!page) throw new Error(`找不到页面：${target}`)
        const id = pageId(page)
        const result = await callApi(req, `/pages/${encodeURIComponent(id)}/revisions?limit=${limit}`)
        if (result.status >= 400) throw new Error(`list_page_revisions 失败：${result.status}`)
        const revisions = Array.isArray(result.value.revisions) ? result.value.revisions : []
        sendJson(res, 200, {
          ok: true,
          output: {
            path: target,
            count: revisions.length,
            revisions: revisions.map((item) => {
              const revision = item as Json
              return { id: revision._id || revision.id, createdAt: revision.createdAt }
            }),
          },
        })
        return true
      }
      throw new Error(`未知 action：${name}`)
    }
  } catch (error) {
    sendJson(res, 400, { error: { code: 'crowi_feature_error', message: (error as Error).message } })
    return true
  }

  return false
}

function pagePathValue(page: Json): string {
  const value = page.path
  return typeof value === 'string' ? normalizePagePath(value) : ''
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url || '/'
  const path = url.split('?')[0]

  if (await handleFeatureApi(req, res, path)) return

  if (path === '/__crowi/status') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ phase, error: lastError, ports }))
    return
  }

  if (path === '/__crowi/retry') {
    void ensureStack()
    res.writeHead(303, { location: '/' })
    res.end()
    return
  }

  if (path === '/__crowi/config' && req.method === 'POST') {
    try {
      const body = await readBody(req)
      const form = new URLSearchParams(body)
      const mongoUri = (form.get('mongoUri') || '').trim()
      if (!/^mongodb(\+srv)?:\/\//.test(mongoUri)) {
        throw new Error('地址必须以 mongodb:// 或 mongodb+srv:// 开头')
      }
      const config = loadConfig()
      saveConfig({ ...config, mongoUri })
      lastError = ''
      phase = 'starting'
      void ensureStack()
      res.writeHead(303, { location: '/' })
      res.end()
    } catch (error) {
      const message = htmlEscape((error as Error).message)
      sendHtml(res, 400, setupPage().replace('</main>', `<div class="state">保存失败：${message}</div></main>`))
    }
    return
  }

  if (phase !== 'ready') {
    const wantsJson = (req.headers.accept || '').includes('application/json')
    // While the stack is booting, hold a document request instead of
    // returning a placeholder. acdev restarts the backend whenever the
    // document navigates or reloads, so a "poll and redirect" page can loop
    // forever. The first document simply arrives once Redis/API/Web are up.
    if (!wantsJson && phase === 'starting' && (await waitReady(180_000))) {
      const toApi = isApiPath(url)
      proxyHttp(req, res, toApi ? ports.api : ports.web, toApi ? apiUpstreamPath(url) : undefined)
      return
    }
    if (wantsJson) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: 'crowi_not_ready', phase, detail: lastError }))
      return
    }
    // The setup page is a normal page, not a server error: the acdev host
    // treats a 5xx document load as a failed app and may restart the backend
    // while Redis/API/Web are still booting.
    sendHtml(res, 200, setupPage())
    return
  }

  const toApi = isApiPath(url)
  if (toApi && !(await waitApiRestart())) {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: 'crowi_api_restarting', phase, detail: lastError }))
    return
  }
  proxyHttp(req, res, toApi ? ports.api : ports.web, toApi ? apiUpstreamPath(url) : undefined)
}

const server = createHttpServer((req, res) => {
  void handleRequest(req, res).catch((error) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`Crowi backend error: ${(error as Error).message}`)
  })
})

server.on('upgrade', (req, socket, head) => {
  if (phase !== 'ready' || !isApiUpgrade(req.url || '/')) {
    socket.destroy()
    return
  }
  proxyUpgrade(req, socket as NodeJS.ReadWriteStream, head)
})

const listenPort = Number(process.env.PORT) || 3000
server.listen(listenPort, () => {
  log(`listening on ${listenPort} (runtime ${RUNTIME})`)
  log(`child runtime: ${childRuntime()} (execPath ${process.execPath})`)
  void ensureStack()
})

setInterval(() => {
  if (phase === 'mongo-down' || phase === 'failed') void ensureStack()
}, 5000).unref?.()

async function shutdown(): Promise<void> {
  log('shutting down')
  await stopStack()
  process.exit(0)
}

process.on('uncaughtException', (error) => {
  log(`uncaught exception: ${error?.stack || String(error)}`)
  process.exit(1)
})

process.on('unhandledRejection', (reason) => {
  log(`unhandled rejection: ${(reason as Error)?.stack || String(reason)}`)
})

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
