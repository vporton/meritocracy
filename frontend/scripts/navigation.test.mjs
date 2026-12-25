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
