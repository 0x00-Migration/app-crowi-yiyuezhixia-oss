/**
 * P1 (after restart): the page, its history and the config survive.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  apiHistory,
  apiPage,
  apiRevision,
  DEFAULT_BASE,
  launch,
  loginSession,
} from '../lib/crowi.mjs'

const base = process.env.CROWI_BASE || DEFAULT_BASE
const email = process.env.CROWI_E2E_EMAIL || 'admin@example.com'
const password = process.env.CROWI_E2E_PASSWORD
const out = process.env.CROWI_OUT || join(process.cwd(), 'artifacts', 'persistence')
if (!password) throw new Error('CROWI_E2E_PASSWORD is required')

const before = JSON.parse(readFileSync(join(out, 'before.json'), 'utf8'))
const shots = join(out, '截图')
mkdirSync(shots, { recursive: true })
const browser = await launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
const session = await loginSession(page, base, email, password)

await page.goto(`${base}/team/handbook`, { waitUntil: 'domcontentloaded', timeout: 180_000 })
await page.waitForFunction((text) => document.body.innerText.includes(text), before.marker, {
  timeout: 180_000,
})
await page.screenshot({ path: join(shots, 'P1_03_child_after_restart.png'), fullPage: true })

await page.goto(`${base}/_history?path=%2Fteam%2Fhandbook`, {
  waitUntil: 'domcontentloaded',
  timeout: 120_000,
})
await page.locator('tbody tr').first().waitFor({ state: 'visible', timeout: 120_000 })
const rows = await page.locator('tbody tr').count()
await page.screenshot({ path: join(shots, 'P1_04_history_after_restart.png'), fullPage: true })

const body = await apiPage(base, session.accessToken, '/team/handbook')
const history = await apiHistory(base, session.accessToken, before.pageId)
const revisionIds = (history.entries || [])
  .filter((entry) => entry.type === 'content_revision' && entry.revisionId)
  .map((entry) => entry.revisionId)
let inHistory = false
for (const revisionId of revisionIds) {
  const detail = await apiRevision(base, session.accessToken, revisionId)
  if (detail.revision?.body?.includes(before.marker)) {
    inHistory = true
    break
  }
}
const kept = body.page.revision.body.includes(before.marker)
if (!kept) throw new Error('the page body lost the marker after restart')
if (!inHistory) throw new Error('the revision history lost the marker after restart')
if (rows < 3) throw new Error(`expected at least 3 revision rows, got ${rows}`)

const result = { ...before, kept, inHistory, rowsAfterRestart: rows }
writeFileSync(join(out, 'after.json'), `${JSON.stringify(result, null, 2)}\n`)
console.log(JSON.stringify(result, null, 2))
await browser.close()
