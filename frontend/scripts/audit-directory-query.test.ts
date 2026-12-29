import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { auditDirectoryQuery, parseAuditDirectoryCursor } from '../src/utils/auditDirectoryQuery'
import type { UserDirectoryPage } from '../src/services/api'

function page(id: number): UserDirectoryPage {
  return {
    items: [{ id, name: 'Test user', onboarded: true, createdAt: '', updatedAt: '' }],
    pagination: { pageSize: 25, nextCursor: id, hasMore: true },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function waitUntil(condition: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return
    await delay(5)
  }
  assert.fail('Expected query state was not reached')
}

test('directory accepts only positive safe integer cursors', () => {
  for (const invalid of [null, '', '0', '-1', '1.5', '1e3', '9007199254740992', 'abc']) {
    assert.equal(parseAuditDirectoryCursor(invalid), undefined)
  }
  assert.equal(parseAuditDirectoryCursor('25'), 25)
  assert.equal(parseAuditDirectoryCursor('9007199254740991'), Number.MAX_SAFE_INTEGER)
})

test('switching cursors shows the new page loading and ignores a late earlier response', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
  const old = deferred<UserDirectoryPage>()
  const next = deferred<UserDirectoryPage>()
  let previousSignal: AbortSignal | undefined
  function fetchPage(cursor: number | undefined, signal: AbortSignal) {
    if (cursor === undefined) {
      previousSignal = signal
      return old.promise
    }
    assert.equal(cursor, 25)
    return next.promise
  }
  const observer = new QueryObserver(client, auditDirectoryQuery(undefined, fetchPage))
  const unsubscribe = observer.subscribe(() => {})
  try {
    assert.equal(observer.getCurrentResult().isPending, true)
    await waitUntil(() => previousSignal !== undefined)
    observer.setOptions(auditDirectoryQuery(25, fetchPage))
    assert.equal(previousSignal?.aborted, true)
    assert.equal(observer.getCurrentResult().isPending, true)
    assert.equal(observer.getCurrentResult().data, undefined)
    next.resolve(page(50))
    await waitUntil(() => observer.getCurrentResult().isSuccess)
    old.resolve(page(25))
    await delay(0)
    assert.equal(observer.getCurrentResult().data?.items[0].id, 50)
    assert.equal(observer.getCurrentResult().data?.pagination.nextCursor, 50)
  } finally {
    unsubscribe()
    client.clear()
  }
})

test('an error on one cursor cannot mask a successful different page', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
  const next = deferred<UserDirectoryPage>()
  const fetchPage = (cursor: number | undefined) =>
    cursor === undefined ? Promise.reject(new Error('Simulated failure')) : next.promise
  const observer = new QueryObserver(client, auditDirectoryQuery(undefined, fetchPage))
  const unsubscribe = observer.subscribe(() => {})
  try {
    await waitUntil(() => observer.getCurrentResult().isError)
    observer.setOptions(auditDirectoryQuery(25, fetchPage))
    assert.equal(observer.getCurrentResult().isPending, true)
    assert.equal(observer.getCurrentResult().error, null)
    next.resolve(page(50))
    await waitUntil(() => observer.getCurrentResult().isSuccess)
    assert.equal(observer.getCurrentResult().data?.items[0].id, 50)
    assert.equal(observer.getCurrentResult().error, null)
  } finally {
    unsubscribe()
    client.clear()
  }
})

test('a completed page is not displayed while an uncached cursor loads', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })
  const next = deferred<UserDirectoryPage>()
  const fetchPage = (cursor: number | undefined) =>
    cursor === undefined ? Promise.resolve(page(25)) : next.promise
  const observer = new QueryObserver(client, auditDirectoryQuery(undefined, fetchPage))
  const unsubscribe = observer.subscribe(() => {})
  try {
    await waitUntil(() => observer.getCurrentResult().isSuccess)
    assert.equal(observer.getCurrentResult().data?.pagination.nextCursor, 25)
    observer.setOptions(auditDirectoryQuery(25, fetchPage))
    assert.equal(observer.getCurrentResult().isPending, true)
    assert.equal(observer.getCurrentResult().data, undefined)
    next.resolve(page(50))
    await waitUntil(() => observer.getCurrentResult().isSuccess)
    assert.equal(observer.getCurrentResult().data?.pagination.nextCursor, 50)
  } finally {
    unsubscribe()
    client.clear()
  }
})
