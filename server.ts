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
  appendFileSync,
  chmodSync,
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
  const loader = join(dir, 'ld-musl-x86_64.so.1')
  const dataDir = join(DATA, 'redis')
  mkdirSync(dataDir, { recursive: true })
  try {
    chmodSync(server, 0o755)
    chmodSync(loader, 0o755)
  } catch {
    // Windows: executable bits do not exist; the package is built on Linux.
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

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url || '/'
  const path = url.split('?')[0]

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
