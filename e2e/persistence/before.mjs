/**
 * P1 (before restart): create pages, edit twice, keep the marker on disk.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  apiPage,
  DEFAULT_BASE,
  ensurePage,
  launch,
  loginSession,
} from '../lib/crowi.mjs'

const base = process.env.CROWI_BASE || DEFAULT_BASE
const email = process.env.CROWI_E2E_EMAIL || 'admin@example.com'
const password = process.env.CROWI_E2E_PASSWORD
const out = process.env.CROWI_OUT || join(process.cwd(), 'artifacts', 'persistence')
if (!password) throw new Error('CROWI_E2E_PASSWORD is required')

mkdirSync(out, { recursive: true })
const shots = join(out, '截图')
mkdirSync(shots, { recursive: true })
const browser = await launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
const session = await loginSession(page, base, email, password)

const marker = `p1 marker ${Date.now()}`
await ensurePage(page, base, '/team', 'Parent page body.')
await ensurePage(page, base, '/team/handbook', `Child page body.\n${marker}`)
await ensurePage(page, base, '/team/handbook', `Second revision.\n${marker}`)

const body = await apiPage(base, session.accessToken, '/team/handbook')
const pageId = body.page._id || body.page.id
if (!body.page.revision.body.includes(marker)) throw new Error('marker was not saved before restart')

await page.goto(`${base}/team`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
await page.screenshot({ path: join(shots, 'P1_01_parent_before_restart.png'), fullPage: true })
await page.goto(`${base}/_history?path=%2Fteam%2Fhandbook`, {
  waitUntil: 'domcontentloaded',
  timeout: 120_000,
})
await page.locator('tbody tr').first().waitFor({ state: 'visible', timeout: 120_000 })
const rows = await page.locator('tbody tr').count()
await page.screenshot({ path: join(shots, 'P1_02_history_before_restart.png'), fullPage: true })

const result = { marker, pageId, rows, base }
writeFileSync(join(out, 'before.json'), `${JSON.stringify(result, null, 2)}\n`)
console.log(JSON.stringify(result, null, 2))
await browser.close()
