import { useQuery } from '@tanstack/react-query'
import { Helmet } from 'react-helmet-async'
import { Link, useSearchParams } from 'react-router-dom'
import Canonical from '../components/Canonical'
import { getFrontendOrigin } from '../config/origins'
import { type User, usersApi } from '../services/api'
import { auditDirectoryQuery, parseAuditDirectoryCursor } from '../utils/auditDirectoryQuery'
import './UserAuditLogsDirectory.css'

function displayName(user: User) {
  const name = user.name?.trim()
  return name && !/^User \d+$/.test(name) ? name : `User ${user.id}`
}

export default function UserAuditLogsDirectory() {
  const [searchParams] = useSearchParams()
  const cursor = parseAuditDirectoryCursor(searchParams.get('cursor'))
  const { data, isPending, isError } = useQuery(auditDirectoryQuery(cursor, async (pageCursor, signal) => {
    const response = await usersApi.getAll(pageCursor, 25, signal)
    return response.data
  }))
  const users = data?.items ?? []
  const nextCursor = data?.pagination.nextCursor

  return (
    <div className="user-audit-logs-directory">
      <Helmet>
        <title>User Audit Logs - SciWard</title>
        <meta name="description" content="Browse public AI research and recommended-salary audit logs for every SciWard user." />
      </Helmet>
      <Canonical baseUrl={getFrontendOrigin()} />

      <div className="container">
        <header className="page-header">
          <Link to="/" className="back-link">← Back to home</Link>
          <h1>User Audit Logs</h1>
          <p>Browse the public AI research and sources behind each user's recommended salary.</p>
        </header>

        {isPending ? (
          <div className="directory-status loading" role="status">Loading users...</div>
        ) : isError ? (
          <div className="directory-status error-message" role="alert">Failed to load users. Please try again later.</div>
        ) : users.length === 0 ? (
          <div className="directory-status empty-state">No users are available yet.</div>
        ) : (
          <>
            <ul className="user-audit-list">
              {users.map((user) => (
                <li key={user.id} className="user-audit-list-item">
                  <div>
                    <h2>{displayName(user)}</h2>
                    <p>User #{user.id}</p>
                  </div>
                  <Link to={`/logs/${user.id}`} className="user-audit-log-link">
                    View audit log
                  </Link>
                </li>
              ))}
            </ul>
            {nextCursor && (
              <nav className="directory-pagination" aria-label="User audit log pages">
                <Link to={`/user-audit-logs?cursor=${nextCursor}`}>Next users →</Link>
              </nav>
            )}
          </>
        )}
      </div>
    </div>
  )
}
