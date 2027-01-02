import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

// The directory is linked from the leaderboard and treasury. Direct visits,
// reloads and copied pagination links must work without client-side navigation.
for (const path of ['user-audit-logs.html', 'user-audit-logs/index.html']) {
  test(`prerendered ${path} renders the audit directory`, async () => {
    const html = await readFile(new URL(`../dist/${path}`, import.meta.url), 'utf8')
    assert.match(html, /<title[^>]*>User Audit Logs - SciWard<\/title>/)
    assert.match(html, /<h1>User Audit Logs<\/h1>/)
    assert.match(html, /Loading users\.\.\./)
  })
}
