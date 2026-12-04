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

const PASSWORD = process.env.CROWI_E2E_PASSWORD || 'CrowiE2e!LocalTest'
const MONGO_URI = process.env.CROWI_MONGO_URI || ''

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

  const setMongoUri = async (): Promise<void> => {
    const result = await app.evaluate<string>(`(async () => {
      const res = await fetch('/__crowi/config', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ mongoUri: ${JSON.stringify(MONGO_URI)} }),
        redirect: 'manual',
      })
      return JSON.stringify({ ok: res.status === 303 || res.ok, status: res.status })
    })()`)
    if (!JSON.parse(result).ok) throw new Error('failed to set MongoDB URI: ' + result)
  }

  const waitInstallerStatus = async (status: string, timeout = 180_000): Promise<void> => {
    const deadline = Date.now() + timeout
    let last = '(none)'
    while (Date.now() < deadline) {
      try {
        const current = await app.evaluate<string>(`(async () => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 5000)
          try {
            const res = await fetch('/api/installer', { cache: 'no-store', signal: controller.signal })
            return JSON.stringify({ status: res.status, body: await res.json() })
          } catch (error) {
            return JSON.stringify({ error: String(error) })
          } finally {
            clearTimeout(timer)
          }
        })()`)
        const parsed = JSON.parse(current) as { status?: number; body?: { status?: string }; error?: string }
        last = current
        if (parsed.status === 200 && parsed.body?.status === status) return
      } catch {
        // The backend may be restarting after the Mongo URI change.
        last = 'request failed'
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    throw new Error(`installer status did not become ${status}; last=${last}`)
  }

  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: "location.pathname !== '/' && document.readyState === 'complete'",
    },
    600_000,
  )
  if (MONGO_URI) {
    await setMongoUri()
    await waitInstallerStatus('installer_required')
  } else {
    await waitInstallerStatus('installer_required')
  }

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

  // The installer gate can pass through /login before its status query
  // settles. Go to the installer explicitly and wait for its form.
  await app.evaluate(`location.href = '/installer'`)
  await ready('/installer', 180_000)
  await app.locator('#username').waitFor({ state: 'visible', timeout: 120_000 })
  const fillInstaller = async (selector: string, value: string): Promise<void> => {
    const field = app.locator(selector)
    await field.click()
    await field.press('Control+A')
    await field.press('Backspace')
    for (const character of value) {
      await app.keyboard.type(character)
    }
    const typed = await field.evaluate<string>('(element) => element.value')
    if (typed !== value) throw new Error(`${selector} was typed as ${JSON.stringify(typed)}`)
  }
  await fillInstaller('#username', ADMIN.username)
  await fillInstaller('#name', ADMIN.name)
  await fillInstaller('#email', ADMIN.email)
  await fillInstaller('#password', ADMIN.password)
  const submitted = await app.evaluate<string>(`(() => {
    const values = ['username', 'name', 'email', 'password'].map((id) => {
      const input = document.getElementById(id)
      return id + '=' + (input?.value || '')
    })
    return values.join('|')
  })()`)
  if (!submitted.includes(`username=${ADMIN.username}`)) {
    throw new Error('installer username did not stick: ' + submitted)
  }
  await app.evaluate(`(() => {
    const nativeSetItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key === 'accessToken' || key === 'refreshToken' || key === 'token') {
        sessionStorage.setItem('e2e:' + key, value)
        document.cookie = 'e2e_' + key + '=' + encodeURIComponent(value) + '; path=/'
      }
      return nativeSetItem.call(this, key, value)
    }
    const nativeFetch = window.fetch.bind(window)
    window.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const response = await nativeFetch(input, init)
      if (url.includes('/api/auth/login') && response.ok) {
        try {
          const copy = response.clone()
          const body = await copy.json()
          for (const key of ['accessToken', 'refreshToken', 'token']) {
            const value = body?.[key]
            if (typeof value === 'string' && value) {
              sessionStorage.setItem('e2e:' + key, value)
              document.cookie = 'e2e_' + key + '=' + encodeURIComponent(value) + '; path=/'
            }
          }
        } catch {}
      }
      return response
    })
  })()`)
  await app.locator('form button[type=submit]').click()

  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: "location.pathname !== '/installer' && document.readyState === 'complete'",
    },
    180_000,
  )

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

  if (onLogin) {
    await fillInstaller('#email', ADMIN.email)
    await fillInstaller('#password', ADMIN.password)
    await app.locator('form button[type=submit]').click()
    await acde.waitFor(
      {
        kind: 'eval',
        app: 'crowi',
        code: "location.pathname === '/admin' && document.readyState === 'complete'",
      },
      180_000,
    )
  }

  const sessionFromInstaller = await app.evaluate<string>(`(() => JSON.stringify({
    accessToken: localStorage.getItem('accessToken') || '',
    refreshToken: localStorage.getItem('refreshToken') || ''
  }))()`)
  const installerTokens = JSON.parse(sessionFromInstaller) as Record<string, string>
  const accessToken = installerTokens.accessToken
  const refreshToken = installerTokens.refreshToken
  if (!accessToken) throw new Error('sign-in did not produce an accessToken')

  // `acdev test` isolates storage per document. Re-apply this real token
  // before each document's own scripts, which is what a browser's shared
  // localStorage does by itself.
  const refreshScript = refreshToken
    ? `localStorage.setItem('refreshToken', ${JSON.stringify(refreshToken)})`
    : ''
  await acde.addInitScript(`(() => {
      try {
        localStorage.setItem('accessToken', ${JSON.stringify(accessToken)})
        ${refreshScript}
      } catch {}
    })()`)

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

  // CodeMirror mounts before its document loads, so keystrokes typed in that
  // gap are silently dropped (the save then persists the unchanged draft).
  // Verify the editor actually shows what was typed and retry, mirroring the
  // fill-then-verify pattern used for the installer fields.
  const typeIntoEditor = async (text: string, attempts = 3): Promise<void> => {
    const needle = JSON.stringify(text.replace(/\s+/g, ' ').trim())
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await app.locator('.cm-content').first().click()
      await app.keyboard.press('Control+A')
      await app.keyboard.press('Backspace')
      await app.keyboard.type(text)
      const accepted = await acde
        .waitFor(
          {
            kind: 'eval',
            app: 'crowi',
            code: `(() => {
              const editor = document.querySelector('.cm-content')
              const normalize = (value) => (value || '').replace(/\\s+/g, ' ')
              return Boolean(editor && normalize(editor.innerText).includes(${needle}))
            })()`,
          },
          30_000,
        )
        .then(() => true)
        .catch(() => false)
      if (accepted) return
    }
    throw new Error(`editor did not accept the typed text after ${attempts} attempts`)
  }

  await app.evaluate(`location.href = '/_edit?path=${PARENT_PATH}'`)
  await ready('/_edit')
  await app.locator('.cm-content').first().waitFor({ state: 'visible', timeout: 120_000 })
  await typeIntoEditor('# Team\n\nParent page body.')
  await app.locator('footer button').filter({ hasText: /Save|保存/ }).first().click()
  await ready(PARENT_PATH, 60_000)

  await app.evaluate(`location.href = '/_edit?path=${CHILD_PATH}'`)
  await ready('/_edit')
  await app.locator('.cm-content').first().waitFor({ state: 'visible', timeout: 120_000 })
  await typeIntoEditor('# Handbook\n\nChild page body.')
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
  // Rewrite the full body deterministically: typeIntoEditor clears the editor
  // first, so include the previous text to keep it in the saved revision.
  await typeIntoEditor(`# Handbook\n\nChild page body.\n\n${marker}\n`)
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'crowi',
      code: `(() => {
        const editor = document.querySelector('.cm-content')
        const normalize = (value) => (value || '').replace(/\\s+/g, ' ')
        return Boolean(editor && normalize(editor.innerText).includes(${JSON.stringify(marker)}))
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
