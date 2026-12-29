import { queryOptions } from '@tanstack/react-query'
import type { UserDirectoryPage } from '../services/api'

export function parseAuditDirectoryCursor(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined
  const cursor = Number(value)
  return Number.isSafeInteger(cursor) && cursor > 0 ? cursor : undefined
}

export function auditDirectoryQuery(
  cursor: number | undefined,
  fetchPage: (cursor: number | undefined, signal: AbortSignal) => Promise<UserDirectoryPage>,
) {
  return queryOptions({
    queryKey: ['user-audit-directory', cursor ?? null] as const,
    queryFn: ({ signal }) => fetchPage(cursor, signal),
    retry: false,
  })
}
