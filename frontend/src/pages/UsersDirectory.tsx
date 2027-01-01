import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { usersApi } from '../services/api'
import { useWorldGdp } from '../hooks/useWorldGdp'
import { formatGdpSharePercentage } from '../utils/gdp'

type Entry = { rank: number; userId: number; name: string; shareInGDP: number }

export default function UsersDirectory() {
  const [page, setPage] = useState(1)
  const [entries, setEntries] = useState<Entry[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const worldGdp = useWorldGdp()

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(false)
    usersApi.getDirectory(page).then(response => {
      if (active) {
        setEntries(response.data.items)
        setHasMore(response.data.pagination.hasMore)
      }
    }).catch(() => {
      if (active) setError(true)
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [page])

  return (
    <div className="card">
      <h1>All users</h1>
      {loading ? <p>Loading users...</p> : error ? <p role="alert">Failed to load users.</p> : (
        <>
          {entries.length === 0 ? <p>No users found.</p> : (
            <div>
              <div className="leaderboard-header">
                <div className="col-rank">Rank</div>
                <div className="col-name">Name</div>
                <div className="col-share">Recommended (yearly) Salary</div>
              </div>
              {entries.map(entry => (
                <div key={entry.userId} className="leaderboard-row">
                  <div className="col-rank">{`#${entry.rank}`}</div>
                  <div className="col-name">
                    <Link to={`/logs/${entry.userId}`} className="audit-link" aria-label={`Audit Logs for user ${entry.userId}`}>Audit Logs</Link>{' '}
                    <span className="leaderboard-name" title={`User #${entry.userId}: ${entry.name}`}>{entry.name}</span>
                  </div>
                  <div className="col-share">
                    <span className="share-percent">{formatGdpSharePercentage(entry.shareInGDP)} of GDP</span>
                    {worldGdp && <span className="share-value">{' = '}${(entry.shareInGDP * worldGdp.worldGdp).toLocaleString()}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
          <nav aria-label="User pages" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '1rem', marginTop: '1rem' }}>
            <button disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
            <span>Page {page}</span>
            <button disabled={!hasMore} onClick={() => setPage(page + 1)}>Next</button>
          </nav>
        </>
      )}
    </div>
  )
}
