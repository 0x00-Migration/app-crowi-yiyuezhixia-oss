/**
 * F3 — two real browser windows editing one Crowi page.
 *
 * Both pages share one browser context (same origin and storage) and talk to
 * the same app backend, which is what two Dopame OS windows of the app do.
 *
 * Run with a built backend listening on BASE:
 *   node e2e/two-window/verify.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  apiPage,
  DEFAULT_BASE,
  ensurePage,
  launch,
  loginSession,
  openEditor,
  saveEditor,
  waitForApi,
} from '../lib/crowi.mjs'

const base = process.env.CROWI_BASE || DEFAULT_BASE
const email = process.env.CROWI_E2E_EMAIL || 'admin@example.com'
const password = process.env.CROWI_E2E_PASSWORD
const out = process.env.CROWI_OUT || join(process.cwd(), 'artifacts', 'two-window')
const pagePath = '/team/handbook'
if (!password) throw new Error('CROWI_E2E_PASSWORD is required')

mkdirSync(out, { recursive: true })
const browser = await launch()
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const a = await context.newPage()
const b = await context.newPage()
const errors = []
for (const [name, page] of [
  ['A', a],
  ['B', b],
]) {
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`))
}

const session = await loginSession(a, base, email, password)
await ensurePage(a, base, '/team', 'Parent page body.')
const marker = `two window marker ${Date.now()}`
await ensurePage(a, base, pagePath, `Child page body.\n${marker}`)

const pageBody = await apiPage(base, session.accessToken, pagePath)
const pageId = pageBody.page._id || pageBody.page.id
if (!pageBody.page.revision.body.includes(marker)) {
  throw new Error('the setup save did not persist the marker')
}

await openEditor(a, base, pageId)
await openEditor(b, base, pageId)

await a.locator('.cm-content').first().click()
await a.keyboard.press('Control+End')
await a.keyboard.type(`\n${marker}\n`)
await b.waitForFunction((text) => document.body.innerText.includes(text), marker, { timeout: 60_000 })
const synced = await b.locator('.cm-content').first().innerText()
if (!synced.includes(marker)) throw new Error('window B did not receive the edit')

await a.screenshot({ path: join(out, 'F3_01_window_a_before_save.png'), fullPage: true })
await b.screenshot({ path: join(out, 'F3_02_window_b_synced.png'), fullPage: true })

await saveEditor(a, pagePath)
await waitForApi(
  base,
  session.accessToken,
  pageId,
  (body) => Boolean(body.page?.revision?.body?.includes(marker)),
  60_000,
)
await b.reload({ waitUntil: 'domcontentloaded' })
await b.waitForFunction((text) => document.body.innerText.includes(text), marker, { timeout: 60_000 })
await b.screenshot({ path: join(out, 'F3_03_window_b_after_reload.png'), fullPage: true })

const result = {
  base,
  pagePath,
  pageId,
  marker,
  synchronized: true,
  saved: true,
  survivedReload: true,
  pageErrors: errors,
}
writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
console.log(JSON.stringify(result, null, 2))
await browser.close()
