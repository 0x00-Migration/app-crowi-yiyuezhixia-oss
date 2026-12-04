import { chromium } from 'file:///D:/ai_biancheng/工作台/paper-note-app/node_modules/playwright-core/index.mjs'

export const DEFAULT_BASE = 'http://127.0.0.1:3100'
export const DEFAULT_CHROMIUM =
  'C:/Users/YZX/AppData/Local/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-win64/chrome-headless-shell.exe'

export async function launch() {
  return chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || DEFAULT_CHROMIUM,
  })
}

export async function loginSession(page, base, email, password) {
  await page.goto(`${base}/login`, { waitUntil: 'domcontentloaded', timeout: 180_000 })
  await page.waitForFunction(
    () => location.pathname === '/installer' || Boolean(document.querySelector('#email')),
    undefined,
    { timeout: 180_000 },
  )
  if (new URL(page.url()).pathname === '/installer') {
    await page.locator('#username').fill('admin')
    await page.locator('#name').fill('Wiki Admin')
    await page.locator('#email').fill(email)
    await page.locator('#password').fill(password)
    await page.locator('form button[type=submit]').click()
    await page.waitForURL((url) => url.pathname !== '/installer', { timeout: 180_000 })
  }
  const session = await page.evaluate(
    async ({ email, password }) => {
      return {
        accessToken: localStorage.getItem('accessToken') || '',
        refreshToken: localStorage.getItem('refreshToken') || '',
      }
    },
    { email, password },
  )
  if (!session.accessToken) {
    for (const [selector, value] of [
      ['#email', email],
      ['#password', password],
    ]) {
      const field = page.locator(selector)
      await field.fill('')
      await field.fill(value)
      if ((await field.inputValue()) !== value) throw new Error(`${selector} did not accept its value`)
    }
    await page.locator('form button[type=submit]').click()
    await page.waitForFunction(
      () => Boolean(localStorage.getItem('accessToken')),
      undefined,
      { timeout: 180_000 },
    )
    const loggedIn = await page.evaluate(() => ({
      accessToken: localStorage.getItem('accessToken') || '',
      refreshToken: localStorage.getItem('refreshToken') || '',
    }))
    session.accessToken = loggedIn.accessToken
    session.refreshToken = loggedIn.refreshToken
  }
  await page.evaluate((value) => {
    localStorage.setItem('accessToken', value.accessToken)
    localStorage.setItem('refreshToken', value.refreshToken || '')
  }, session)
  return session
}

export async function waitEditor(page, timeout = 180_000) {
  const editor = page.locator('.cm-content').first()
  await editor.waitFor({ state: 'visible', timeout })
  const deadline = Date.now() + timeout
  let previous = null
  let stable = 0
  while (Date.now() < deadline) {
    const text = await editor.innerText()
    const body = await page.locator('body').innerText()
    if (text === previous) stable += 1
    else {
      previous = text
      stable = 0
    }
    if (stable >= 3 && !/読み込み中|Loading/.test(body)) return editor
    await page.waitForTimeout(500)
  }
  throw new Error('editor did not finish loading')
}

export async function ensurePage(page, base, path, body) {
  await page.goto(`${base}/_edit?path=${encodeURIComponent(path)}`, {
    waitUntil: 'domcontentloaded',
    timeout: 180_000,
  })
  const editor = await waitEditor(page)
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type(`\n${body}\n`)
  await page.locator('footer button').filter({ hasText: /Save|保存/ }).first().click()
  await page.waitForURL((url) => url.pathname === path, { timeout: 180_000 })
}

export async function openEditor(page, base, pageId) {
  await page.goto(`${base}/_edit?page_id=${pageId}`, {
    waitUntil: 'domcontentloaded',
    timeout: 180_000,
  })
  return waitEditor(page)
}

export async function saveEditor(page, expectedPath) {
  await page.locator('footer button').filter({ hasText: /Save|保存/ }).first().click()
  await page.waitForURL((url) => url.pathname === expectedPath, { timeout: 180_000 })
}

export async function apiPage(base, token, path) {
  const res = await fetch(`${base}/api/pages?path=${encodeURIComponent(path)}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`page ${path}: ${res.status} ${await res.text()}`)
  return res.json()
}

export async function apiRevisions(base, token, pageId) {
  const res = await fetch(`${base}/api/pages/${pageId}/revisions?limit=50`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`revisions ${pageId}: ${res.status} ${await res.text()}`)
  return res.json()
}

export async function apiHistory(base, token, pageId) {
  const res = await fetch(`${base}/api/pages/${pageId}/history?limit=50`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`history ${pageId}: ${res.status} ${await res.text()}`)
  return res.json()
}

export async function apiRevision(base, token, revisionId) {
  const res = await fetch(`${base}/api/pages/revisions/${revisionId}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw new Error(`revision ${revisionId}: ${res.status} ${await res.text()}`)
  return res.json()
}

export async function waitForApi(base, token, pageId, predicate, timeout = 60_000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    const body = await fetch(`${base}/api/pages?page_id=${pageId}`, {
      headers: { authorization: `Bearer ${token}` },
    }).then((res) => res.json())
    last = body
    if (predicate(body)) return body
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`condition not met; last=${JSON.stringify(last).slice(0, 400)}`)
}
