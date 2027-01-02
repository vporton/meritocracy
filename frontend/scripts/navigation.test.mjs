import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

// The build prerenders both pages, so this also guards the initial SSR markup.
for (const route of ['index.html', 'connect/index.html']) {
  test(`${route}: mobile navigation announces its collapsed state and controlled panel`, async () => {
    const html = await readFile(new URL(`../dist/${route}`, import.meta.url), 'utf8')
    const toggle = html.match(/<button\b[^>]*class="nav-toggle"[^>]*>/)?.[0]
    assert.ok(toggle, 'Navigation toggle should be present')
    assert.match(toggle, /\btype="button"/)
    assert.match(toggle, /\baria-expanded="false"/)
    assert.match(toggle, /\baria-controls="main-navigation-links"/)
    assert.equal((html.match(/\bid="main-navigation-links"/g) ?? []).length, 1)
    assert.match(html, /<div\b[^>]*id="main-navigation-links"[^>]*class="nav-items\s*"/)
  })
}

// A shared or refreshed directory URL must receive its own markup, not the
// homepage fallback. Both file variants are generated for static hosting.
for (const route of ['users.html', 'users/index.html']) {
  test(`${route}: the evaluated-user directory has its own prerendered page`, async () => {
    const html = await readFile(new URL(`../dist/${route}`, import.meta.url), 'utf8')
    assert.match(html, /<h1>All users<\/h1>/)
    assert.match(html, /Loading users\.\.\./)
    assert.doesNotMatch(html, /<h1[^>]*>SciWard: Funding/)
  })
}

test('production frontend handler serves the directory on direct visits only on the frontend host', async t => {
  const { default: express } = await import('express')
  const { once } = await import('node:events')
  const { get } = await import('node:http')
  const { fileURLToPath } = await import('node:url')
  const { registerPrerenderedPage } = await import('../../backend/dist/middleware/prerenderedPage.js')
  const app = express()
  registerPrerenderedPage(
    app, '/users', fileURLToPath(new URL('../dist/users.html', import.meta.url)),
    host => host === 'frontend.example.test',
  )
  app.use((_req, res) => res.status(404).end())
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (route, host) => new Promise((resolve, reject) => {
    get(base + route, { headers: { host } }, response => {
      response.setEncoding('utf8')
      let body = ''
      response.on('data', chunk => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
      response.on('error', reject)
    }).on('error', reject)
  })
  for (const route of ['/users', '/users/']) {
    const response = await request(route, 'frontend.example.test')
    assert.equal(response.status, 200)
    assert.match(response.body, /<h1>All users<\/h1>/)
  }
  const response = await request('/users', 'api.example.test')
  assert.equal(response.status, 404)
})
