/**
 * F1/F2/F4 evidence against a real built backend.
 *
 * The database must be empty: F1 is the real first-admin installer flow.
 * Run with:
 *   CROWI_BASE=http://127.0.0.1:3100 CROWI_E2E_PASSWORD=... \
 *   CROWI_OUT=<交付审查/Crowi/02_测试证据> node e2e/evidence/features.mjs
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  apiHistory,
  apiPage,
  apiRevision,
  DEFAULT_BASE,
  ensurePage,
  launch,
} from '../lib/crowi.mjs'

const base = process.env.CROWI_BASE || DEFAULT_BASE
const email = process.env.CROWI_E2E_EMAIL || 'admin@example.com'
const password = process.env.CROWI_E2E_PASSWORD
const out = process.env.CROWI_OUT
if (!password) throw new Error('CROWI_E2E_PASSWORD is required')
if (!out) throw new Error('CROWI_OUT is required')

const shots = {
  f1: join(out, 'F1_首次建管理员', '截图'),
  f2: join(out, 'F2_页面与子页面', '截图'),
  f4: join(out, 'F4_历史版本', '截图'),
}
const logs = {
  f1: join(out, 'F1_首次建管理员', '日志'),
  f2: join(out, 'F2_页面与子页面', '日志'),
  f4: join(out, 'F4_历史版本', '日志'),
}
for (const dir of [...Object.values(shots), ...Object.values(logs)]) {
  mkdirSync(dir, { recursive: true })
}

const browser = await launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
const consoleLines = []
page.on('console', (message) => consoleLines.push(`[${message.type()}] ${message.text()}`))
page.on('pageerror', (error) => consoleLines.push(`[pageerror] ${error.message}`))

// F1 — first admin from an empty database.
await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded', timeout: 180_000 })
await page.waitForFunction(
  () => location.pathname === '/installer' && Boolean(document.querySelector('#username')),
  undefined,
  { timeout: 180_000 },
)
await page.screenshot({ path: join(shots.f1, 'F1_01_installer.png'), fullPage: true })

await page.locator('#username').fill('admin')
await page.locator('#name').fill('Wiki Admin')
await page.locator('#email').fill(email)
await page.locator('#password').fill(password)
await page.locator('form button[type=submit]').click()
await page.waitForFunction(
  () => location.pathname !== '/installer' && document.readyState === 'complete',
  undefined,
  { timeout: 180_000 },
)

let session = await page.evaluate(() => ({
  accessToken: localStorage.getItem('accessToken') || '',
  refreshToken: localStorage.getItem('refreshToken') || '',
}))
if (!session.accessToken) {
  await page.locator('#email').fill(email)
  await page.locator('#password').fill(password)
  await page.locator('form button[type=submit]').click()
  await page.waitForFunction(() => Boolean(localStorage.getItem('accessToken')), undefined, {
    timeout: 180_000,
  })
  session = await page.evaluate(() => ({
    accessToken: localStorage.getItem('accessToken') || '',
    refreshToken: localStorage.getItem('refreshToken') || '',
  }))
}
await page.evaluate((value) => {
  localStorage.setItem('accessToken', value.accessToken)
  localStorage.setItem('refreshToken', value.refreshToken || '')
}, session)
await page.goto(`${base}/admin?welcome=installed`, {
  waitUntil: 'domcontentloaded',
  timeout: 180_000,
})
await page.waitForFunction(
  () => {
    const text = document.body?.innerText || ''
    return text.includes('管理ダッシュボード') || text.includes('Admin Dashboard')
  },
  undefined,
  { timeout: 120_000 },
)
await page.screenshot({ path: join(shots.f1, 'F1_02_admin_dashboard.png'), fullPage: true })

// F2 — parent page and child page.
await ensurePage(page, base, '/team', '# Team\n\nParent page body.')
await page.goto(`${base}/team`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
await page.waitForFunction(() => document.body.innerText.includes('Parent page body.'), undefined, {
  timeout: 120_000,
})
await page.screenshot({ path: join(shots.f2, 'F2_01_parent_page.png'), fullPage: true })

await ensurePage(page, base, '/team/handbook', '# Handbook\n\nChild page body.')
await page.goto(`${base}/team/handbook`, { waitUntil: 'domcontentloaded', timeout: 120_000 })
await page.waitForFunction(() => document.body.innerText.includes('Child page body.'), undefined, {
  timeout: 120_000,
})
await page.screenshot({ path: join(shots.f2, 'F2_02_child_page.png'), fullPage: true })

// F4 — a second save creates another revision; the history list shows it.
const marker = `f4 marker ${Date.now()}`
await ensurePage(page, base, '/team/handbook', `Second revision.\n${marker}`)
const pageBody = await apiPage(base, session.accessToken, '/team/handbook')
const pageId = pageBody.page._id || pageBody.page.id
if (!pageBody.page.revision.body.includes(marker)) throw new Error('F4 marker was not saved')

await page.goto(`${base}/_history?path=%2Fteam%2Fhandbook`, {
  waitUntil: 'domcontentloaded',
  timeout: 120_000,
})
await page.locator('tbody tr').first().waitFor({ state: 'visible', timeout: 120_000 })
const rows = await page.locator('tbody tr').count()
await page.screenshot({ path: join(shots.f4, 'F4_01_history_list.png'), fullPage: true })
const links = await page
  .locator('tbody tr a')
  .evaluateAll((items) => items.map((item) => item.getAttribute('href')))

const history = await apiHistory(base, session.accessToken, pageId)
const revisionIds = (history.entries || [])
  .filter((entry) => entry.type === 'content_revision' && entry.revisionId)
  .map((entry) => entry.revisionId)
let revisionBodyHasMarker = false
for (const revisionId of revisionIds) {
  const detail = await apiRevision(base, session.accessToken, revisionId)
  if (detail.revision?.body?.includes(marker)) {
    revisionBodyHasMarker = true
    break
  }
}
if (!revisionBodyHasMarker) throw new Error('F4 revision detail lost the marker')
if (rows < 3) throw new Error(`expected at least 3 history rows, got ${rows}`)

const viewLink = page.locator('tbody tr a').first()
if ((await viewLink.count()) > 0) {
  await viewLink.click()
  await page.waitForTimeout(3000)
  await page.screenshot({ path: join(shots.f4, 'F4_02_revision_view.png'), fullPage: true })
}

writeFileSync(
  join(out, 'F1_首次建管理员', 'result.json'),
  `${JSON.stringify({ installer: true, adminEmail: email, dashboard: true }, null, 2)}\n`,
)
writeFileSync(
  join(out, 'F2_页面与子页面', 'result.json'),
  `${JSON.stringify({ parent: '/team', child: '/team/handbook', childBodyVisible: true }, null, 2)}\n`,
)
writeFileSync(
  join(out, 'F4_历史版本', 'result.json'),
  `${JSON.stringify({ pageId, marker, rows, revisionBodyHasMarker, links }, null, 2)}\n`,
)
writeFileSync(
  join(logs.f1, 'console.log'),
  `${consoleLines.join('\n')}\n`,
)
writeFileSync(
  join(logs.f2, 'console.log'),
  `${consoleLines.join('\n')}\n`,
)
writeFileSync(join(logs.f4, 'console.log'), `${consoleLines.join('\n')}\n`)

console.log(JSON.stringify({ rows, historyEntries: history.entries?.length, links }, null, 2))
await browser.close()
