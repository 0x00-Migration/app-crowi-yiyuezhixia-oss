/**
 * F3 in a desktop session: open a second window of Crowi and edit one page
 * in both.
 *
 * acdev 1.2.3 does not open a second window for an app (reproduced with an
 * empty `multiple: true` app: `open()` returns the first window), so when the
 * runtime returns one window the test records that and stops. The same
 * product behaviour is checked in a real browser by
 * `e2e/two-window/verify.mjs`.
 *
 *   CROWI_DESKTOP=1 acdev test e2e/crowi.desktop.e2e.ts \
 *     --desktop <desktop-project> --timeout 1800000 --bail
 */
import { expect, test } from 'acdev/test'

const PASSWORD = process.env.CROWI_E2E_PASSWORD
if (!PASSWORD) throw new Error('CROWI_E2E_PASSWORD is required')

const ADMIN = {
  username: 'admin',
  name: 'Wiki Admin',
  email: 'admin@example.com',
  password: PASSWORD,
}

const CHILD_PATH = '/team/handbook'

if (process.env.CROWI_DESKTOP === '1') {
  test('two windows collaborate when the runtime supports it', async ({ acde }) => {
    const at = (web: string, code: string) => ({ kind: 'eval' as const, web, code })
    const first = await acde.open('crowi')
    const firstWeb = await first.web()

    await acde.waitFor(
      at(
        firstWeb,
        `document.readyState === 'complete' &&
          ['/installer', '/login', '/admin'].includes(location.pathname)`,
      ),
      600_000,
    )
    if ((await first.evaluate<string>('location.pathname')) === '/installer') {
      await first.locator('#username').fill(ADMIN.username)
      await first.locator('#name').fill(ADMIN.name)
      await first.locator('#email').fill(ADMIN.email)
      await first.locator('#password').fill(ADMIN.password)
      await first.locator('form button[type=submit]').click()
      await acde.waitFor(
        at(firstWeb, `location.pathname !== '/installer' && document.readyState === 'complete'`),
        180_000,
      )
    }

    const session = JSON.parse(
      await first.evaluate<string>(`(async () => {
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
      })()`),
    ) as { accessToken: string; refreshToken: string }
    await acde.addInitScript(
      `(() => { try {
        localStorage.setItem('accessToken', ${JSON.stringify(session.accessToken)});
        localStorage.setItem('refreshToken', ${JSON.stringify(session.refreshToken)});
      } catch {} })()`,
      { web: firstWeb },
    )

    const before = await acde.windows()
    await first.evaluate(
      `import('acde:open').then((m) => m.open('crowi').catch((error) => String(error)))`,
    )
    await new Promise((resolve) => setTimeout(resolve, 8000))
    const after = await acde.windows()
    const added = after.filter((win) => !before.some((old) => old.id === win.id))
    console.log(
      `MULTIWIN windows before=${before.length} after=${after.length} added=${added.length}`,
    )
    if (added.length === 0) {
      console.log(
        'MULTIWIN runtime returned the existing window: acdev 1.2.3 cannot open a second app window in a test session; F3 is covered by e2e/two-window/verify.mjs',
      )
      return
    }

    const second = acde.window({ id: added[0].id })
    const secondWeb = (await acde.webOf(added[0].id)).name
    await acde.addInitScript(
      `(() => { try {
        localStorage.setItem('accessToken', ${JSON.stringify(session.accessToken)});
        localStorage.setItem('refreshToken', ${JSON.stringify(session.refreshToken)});
      } catch {} })()`,
      { web: secondWeb },
    )
    const waitEditor = async (web: string) => {
      for (let i = 0; i < 120; i += 1) {
        const ready = await acde.evaluate<boolean>(
          web,
          `Boolean(document.querySelector('.cm-content')) &&
            document.readyState === 'complete' &&
            !/読み込み中|Loading/.test(document.body.innerText)`,
        )
        if (ready) return
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      throw new Error('editor did not load')
    }
    const save = async (win: typeof first, web: string, path: string) => {
      await win.locator('footer button').filter({ hasText: /Save|保存/ }).first().click()
      await acde.waitFor(at(web, `location.pathname === ${JSON.stringify(path)}`), 120_000)
    }

    await first.evaluate(`location.href = '/_edit?path=%2Fteam'`)
    await acde.waitFor(at(firstWeb, "location.pathname === '/_edit'"), 180_000)
    await waitEditor(firstWeb)
    await first.locator('.cm-content').first().click()
    await first.keyboard.press('Control+End')
    await first.keyboard.type('# Team\n\nParent page body.')
    await save(first, firstWeb, '/team')

    await first.evaluate(`location.href = '/_edit?path=%2Fteam%2Fhandbook'`)
    await acde.waitFor(at(firstWeb, "location.pathname === '/_edit'"), 180_000)
    await waitEditor(firstWeb)
    await first.locator('.cm-content').first().click()
    await first.keyboard.press('Control+End')
    await first.keyboard.type('# Handbook\n\nChild page body.')
    await save(first, firstWeb, CHILD_PATH)

    const pageId = await first.evaluate<string>(`(async () => {
      const res = await fetch('/api/pages?path=${encodeURIComponent(CHILD_PATH)}', {
        headers: { authorization: 'Bearer ' + localStorage.getItem('accessToken') },
      })
      const body = await res.json()
      return body.page._id || body.page.id
    })()`)
    if (!pageId) throw new Error('child page id not found')

    const editUrl = `/_edit?page_id=${pageId}`
    await first.evaluate(`location.href = '${editUrl}'`)
    await acde.waitFor(at(firstWeb, "location.pathname === '/_edit'"), 180_000)
    await waitEditor(firstWeb)
    await second.evaluate(`location.href = '${editUrl}'`)
    await acde.waitFor(at(secondWeb, "location.pathname === '/_edit'"), 180_000)
    await waitEditor(secondWeb)

    const marker = `desktop collab ${Date.now()}`
    await first.locator('.cm-content').first().click()
    await first.keyboard.press('Control+End')
    await first.keyboard.type(`\n${marker}\n`)
    await expect(second.locator('.cm-content')).toContainText(marker, { timeout: 60_000 })

    await save(first, firstWeb, CHILD_PATH)
    await acde.waitFor(
      at(
        firstWeb,
        `(async () => {
          const res = await fetch('/api/pages?page_id=${pageId}', {
            headers: { authorization: 'Bearer ' + localStorage.getItem('accessToken') },
          })
          const body = await res.json()
          return Boolean(body.page?.revision?.body?.includes(${JSON.stringify(marker)}))
        })()`,
      ),
      60_000,
    )
    await acde.screen({ path: 'two-window-collab.png' })
  })
}
