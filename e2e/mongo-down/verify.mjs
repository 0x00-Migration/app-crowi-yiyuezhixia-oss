/**
 * P2 — MongoDB is installed on the machine but not running.
 *
 * Run while the app backend was started with MongoDB stopped:
 *   node e2e/mongo-down/verify.mjs
 * With CROWI_START_MONGO=1 the script starts the Docker container afterwards
 * and checks that the page recovers by itself.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_BASE, launch } from '../lib/crowi.mjs'

const base = process.env.CROWI_BASE || DEFAULT_BASE
const out = process.env.CROWI_OUT || join(process.cwd(), 'artifacts', 'mongo-down')
mkdirSync(out, { recursive: true })

const browser = await launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 180_000 })
await page.waitForFunction(
  () => (document.body?.innerText || '').includes('MongoDB 未连接'),
  undefined,
  { timeout: 180_000 },
)
const status = await page.evaluate(async () => (await fetch('/__crowi/status')).json())
const text = await page.locator('body').innerText()
if (status.phase !== 'mongo-down') throw new Error(`expected mongo-down, got ${status.phase}`)
if (!text.includes('MongoDB 没有在监听')) throw new Error('the setup page lost its explanation')
await page.screenshot({ path: join(out, 'P2_01_mongo_down.png'), fullPage: true })

const result = { phase: status.phase, status, recovered: null }
if (process.env.CROWI_START_MONGO === '1') {
  const started = spawnSync('docker', ['start', 'crowi-mongodb'], { encoding: 'utf8' })
  if (started.status !== 0) throw new Error(`docker start failed: ${started.stderr}`)
  await page.waitForFunction(
    () => location.pathname !== '/' || !(document.body?.innerText || '').includes('MongoDB 未连接'),
    undefined,
    { timeout: 300_000 },
  )
  await page.waitForFunction(
    () => /^\/(login|installer|admin)/.test(location.pathname),
    undefined,
    { timeout: 300_000 },
  )
  await page.screenshot({ path: join(out, 'P2_02_mongo_recovered.png'), fullPage: true })
  const recoveredStatus = await page.evaluate(async () => (await fetch('/__crowi/status')).json())
  if (recoveredStatus.phase !== 'ready') {
    throw new Error(`expected ready after Mongo started, got ${recoveredStatus.phase}`)
  }
  result.recovered = { path: new URL(page.url()).pathname, status: recoveredStatus }
}

writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
console.log(JSON.stringify(result, null, 2))
await browser.close()
