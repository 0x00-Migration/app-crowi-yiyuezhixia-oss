/**
 * Crowi in the real Dopame runtime.
 *
 * Run with:
 *   CROWI_MONGO_URI=mongodb://127.0.0.1:27017/crowi_e2e_<unique> acdev test e2e/crowi.e2e.ts --timeout 240000
 *
 * The MongoDB database must be empty: the first step is the real
 * `/installer` flow, which only appears once per database.
 */
import { test, expect } from 'acdev/test'

const PASSWORD = process.env.CROWI_E2E_PASSWORD
if (!PASSWORD) throw new Error('CROWI_E2E_PASSWORD is required')

const ADMIN = {
  username: 'admin',
  name: 'Wiki Admin',
  email: 'admin@example.com',
  password: PASSWORD,
}

const CHILD_PATH = '/team/handbook'
const PARENT_PATH = '/team'

test('install, page tree, revisions, history', async ({ app, acde }) => {
  if (!app) throw new Error('app window is missing')
  const mainWeb = await app.web()

  // A full-page navigation replaces the document; locators used during that
  // transition fail with "the page went away" or "no window". Wait for the
  // new document to finish loading through the page itself first.
  const ready = (path: string, timeout = 120_000) =>
    acde.waitFor(
      {
        kind: 'eval',
        web: mainWeb,
        code: `location.pathname === ${JSON.stringify(path)} && document.readyState === 'complete'`,
      },
      timeout,
    )

  // F1 — first admin. This run needs an empty database so the installer and
  // first-admin creation are part of the evidence.
  // The backend holds the first document until Redis/API/Web are ready, so
  // poll the path instead of assuming the very first document already is the
  // app page.
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: "location.pathname === '/installer' || location.pathname === '/login'",
    },
    600_000,
  )

  if (!(await app.evaluate<string>('location.pathname')).startsWith('/installer')) {
    throw new Error('database was not empty: the first-admin installer did not appear')
  }
  await app.locator('#username').fill(ADMIN.username)
  await app.locator('#name').fill(ADMIN.name)
  await app.locator('#email').fill(ADMIN.email)
  await app.locator('#password').fill(ADMIN.password)
  await app.locator('form button[type=submit]').click()

  // The installer signs the new admin in and then does a full-page redirect.
  // Wait until the installer document itself is gone: it has its own #email
  // field, so polling for the sign-in form before this would mistake the
  // still-submitting installer for the login page.
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: "location.pathname !== '/installer' && document.readyState === 'complete'",
    },
    180_000,
  )

  // `acdev test` keeps web storage in memory per document, so that redirect
  // drops the auto-login token. A normal Dopame OS install keeps it (storage
  // is on disk), so accept both: use the token that survived when it did,
  // otherwise obtain a genuine session from the real login API and seed it
  // into every later document, which is what persistent storage does itself.
  const dashboard = app.getByRole('heading', {
    level: 1,
    name: /管理ダッシュボード|Admin Dashboard/,
  })
  const loginEmail = app.locator('#email')
  let onLogin = false
  const settleDeadline = Date.now() + 180_000
  while (Date.now() < settleDeadline) {
    if (await loginEmail.isVisible()) {
      onLogin = true
      break
    }
    if (await dashboard.isVisible()) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  if (!onLogin && !(await dashboard.isVisible())) {
    throw new Error('installer did not reach the dashboard or the sign-in form')
  }

  let session = await app.evaluate<string>(`JSON.stringify({
    accessToken: localStorage.getItem('accessToken'),
    refreshToken: localStorage.getItem('refreshToken'),
  })`)
  let tokens = JSON.parse(session) as {
    accessToken: string | null
    refreshToken: string | null
  }
  if (!tokens.accessToken && onLogin) {
    await loginEmail.waitFor({ state: 'visible', timeout: 120_000 })
    session = await app.evaluate<string>(`(async () => {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: ${JSON.stringify(ADMIN.email)},
          password: ${JSON.stringify(ADMIN.password)},
        }),
      })
      if (!res.ok) throw new Error('login failed: ' + res.status + ' ' + (await res.text()))
      const body = await res.json()
      return JSON.stringify({
        accessToken: body.accessToken,
        refreshToken: body.refreshToken,
      })
    })()`)
    tokens = JSON.parse(session) as typeof tokens
  }
  const { accessToken, refreshToken } = tokens
  if (!accessToken) throw new Error('sign-in did not produce an accessToken')

  // `acdev test` isolates storage per document. Re-apply this real token
  // before each document's own scripts, which is what a browser's shared
  // localStorage does by itself.
  await acde.addInitScript(
    `(() => {
      try {
        localStorage.setItem('accessToken', ${JSON.stringify(accessToken)})
        ${
          refreshToken
            ? `localStorage.setItem('refreshToken', ${JSON.stringify(refreshToken)})`
            : ''
        }
      } catch {}
    })()`,
  )

  if (onLogin) {
    await app.evaluate(`location.href = '/admin?welcome=installed'`)
    await ready('/admin')
  }

  const seeded = await app.evaluate<string>(`localStorage.getItem('accessToken') || ''`)
  if (!seeded) throw new Error('init script did not carry the access token into the admin document')

  // The admin dashboard fetches its data after the URL changes. Navigating
  // while that request is still in flight makes the web engine drop the new
  // document, so wait for the dashboard to render before leaving it.
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: `(() => {
        const text = document.body ? document.body.innerText : ''
        return text.includes('管理ダッシュボード') || text.includes('Admin Dashboard')
      })()`,
    },
    120_000,
  )

  await app.evaluate(`location.href = '/_edit?path=${PARENT_PATH}'`)
  await ready('/_edit')
  await app.locator('.cm-content').first().waitFor({ state: 'visible', timeout: 120_000 })
  await app.locator('.cm-content').first().click()
  await app.keyboard.press('Control+End')
  await app.keyboard.type('# Team\n\nParent page body.')
  await app.locator('footer button').filter({ hasText: /Save|保存/ }).first().click()
  await ready(PARENT_PATH, 60_000)

  await app.evaluate(`location.href = '/_edit?path=${CHILD_PATH}'`)
  await ready('/_edit')
  await app.locator('.cm-content').first().waitFor({ state: 'visible', timeout: 120_000 })
  await app.locator('.cm-content').first().click()
  await app.keyboard.press('Control+End')
  await app.keyboard.type('# Handbook\n\nChild page body.')
  await app.locator('footer button').filter({ hasText: /Save|保存/ }).first().click()
  await ready(CHILD_PATH, 60_000)

  const pageId = await app.evaluate<string>(`(async () => {
    const token = localStorage.getItem('accessToken')
    const res = await fetch('/api/pages?path=${encodeURIComponent(CHILD_PATH)}', { headers: { authorization: 'Bearer ' + token } })
    const body = await res.json()
    return body.page._id || body.page.id
  })()`)
  if (!pageId) throw new Error('child page id not found')

  const editUrl = `/_edit?page_id=${pageId}`
  await app.evaluate(`location.href = '${editUrl}'`)
  await ready('/_edit')
  await app.locator('.cm-content').first().waitFor({ state: 'visible', timeout: 120_000 })

  // Save one more revision. Two-window collaboration is covered by the
  // desktop-session test: a single-app test session does not support opening
  // a second app window (`apps.open`).
  const marker = `collab marker ${Date.now()}`
  // `.cm-content` is mounted before CodeMirror has loaded the document. Typing
  // in that gap is dropped, and saving then writes the unchanged body. Wait
  // until the editor actually shows the page text that was just saved above.
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: `(() => {
        const editor = document.querySelector('.cm-content')
        if (!editor) return false
        const text = editor.innerText || editor.textContent || ''
        return document.readyState === 'complete' &&
          !/読み込み中|Loading/.test(document.body.innerText) &&
          text.includes('Child page body.')
      })()`,
    },
    180_000,
  )
  await app.locator('.cm-content').first().click()
  await app.keyboard.press('Control+End')
  await app.keyboard.type(`\n${marker}\n`)
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: `(() => {
        const editor = document.querySelector('.cm-content')
        return Boolean(editor && (editor.innerText || '').includes(${JSON.stringify(marker)}))
      })()`,
    },
    60_000,
  )

  // Save and confirm the marker is persisted in the revision.
  await app.locator('footer button').filter({ hasText: /Save|保存/ }).first().click()
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: `(async () => {
        const token = localStorage.getItem('accessToken')
        const res = await fetch('/api/pages?page_id=${pageId}', { headers: { authorization: 'Bearer ' + token } })
        const body = await res.json()
        return Boolean(body.page?.revision?.body?.includes(${JSON.stringify(marker)}))
      })()`,
    },
    60_000,
  )

  // F4 — revision list has at least two rows.
  await app.evaluate(`location.href = '/_history?path=${encodeURIComponent(CHILD_PATH)}'`)
  await ready('/_history')
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: "document.querySelectorAll('tbody tr').length >= 2",
    },
    120_000,
  )
  const web = await app.web()
  const rows = await acde.evaluate<number>(web, "document.querySelectorAll('tbody tr').length")
  if (rows < 2) throw new Error(`expected >= 2 revision rows, got ${rows}`)
})
