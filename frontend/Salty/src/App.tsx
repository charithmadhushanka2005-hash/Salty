import { useCallback, useEffect, useState } from 'react'
import DashboardPage from './components/DashboardPage'
import SellingPage from './components/SellingPage'
import StockQuantityPage from './components/StockQuantityPage'
import WorkersPage from './components/WorkersPage'
import type { Bill, StockItem, Worker } from './types'
import * as api from './api'
import './App.css'

type Page = 'Dashboard' | 'Selling Page' | 'Stock Quantity' | 'Workers Information'

const currentYear = new Date().getFullYear()

function App() {
  const [page, setPage] = useState<Page>('Selling Page')
  const [stock, setStock] = useState<StockItem[]>([])
  const [workers, setWorkers] = useState<Worker[]>([])
  const [bills, setBills] = useState<Bill[]>([])
  const [health, setHealth] = useState<api.HealthStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [apiError, setApiError] = useState('')
  const [retryCount, setRetryCount] = useState(0)
  const [syncing, setSyncing] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState(() => api.getConnectionStatus())

  useEffect(() => api.subscribeConnectionStatus(setConnectionStatus), [])

  const refreshData = useCallback(async () => {
    setSyncing(true)
    try {
      const [nextStock, nextWorkers, nextBills, nextHealth] = await Promise.all([
        api.getStock(),
        api.getWorkers(),
        api.getBills(),
        api.getHealth(),
      ])
      setStock(nextStock)
      setWorkers(nextWorkers)
      setBills(nextBills)
      setHealth(nextHealth)
      setApiError('')
    } finally {
      setSyncing(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    Promise.all([api.getStock(), api.getWorkers(), api.getBills(), api.getHealth()])
      .then(([nextStock, nextWorkers, nextBills, nextHealth]) => {
        if (!active) return
        setStock(nextStock)
        setWorkers(nextWorkers)
        setBills(nextBills)
        setHealth(nextHealth)
        setApiError('')
      })
      .catch((error: unknown) => {
        if (active) setApiError(error instanceof Error ? error.message : 'Could not load shop data.')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [retryCount])

  async function addWorker(name: string) {
    await api.createWorker(name)
    await refreshData()
  }

  async function editWorker(id: string, name: string) {
    await api.renameWorker(id, name)
    await refreshData()
  }

  async function deleteWorker(id: string) {
    await api.removeWorker(id)
    await refreshData()
  }

  async function loadSampleHistory() {
    const count = await api.seedSampleBills()
    await refreshData()
    return count
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setPage('Selling Page') }}>
          <span className="brand-mark">S</span>
          <span className="brand-copy"><strong>salty</strong><small>RETAIL MANAGER</small></span>
        </a>
        <nav className="main-nav" aria-label="Main navigation">
          {(['Dashboard', 'Selling Page', 'Stock Quantity', 'Workers Information'] as Page[]).map((entry) => (
            <button
              key={entry}
              type="button"
              className={`nav-link ${page === entry ? 'active' : ''}`}
              onClick={() => setPage(entry)}
            >
              {entry === 'Dashboard' && <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="8" rx="1" /><rect x="14" y="3" width="7" height="5" rx="1" /><rect x="14" y="11" width="7" height="10" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /></svg>}
              {entry === 'Selling Page' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h2l2.2 11.1a2 2 0 0 0 2 1.6h8.6a2 2 0 0 0 1.9-1.4L22 9H6M10 20h.01M18 20h.01" /></svg>}
              {entry === 'Stock Quantity' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5zm-9 9 9 5 9-5m-18 5 9 5 9-5" /></svg>}
              {entry === 'Workers Information' && <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3" /><path d="M3 20v-1a6 6 0 0 1 12 0v1m2-15a3 3 0 0 1 0 6m1 3a5 5 0 0 1 3 5v1" /></svg>}
              {entry}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          {!apiError && health && (
            <span
              className={`db-badge ${health.database_type === 'postgresql' ? 'db-badge-cloud' : 'db-badge-local'}`}
              title={`Active database: ${health.database_type}`}
            >
              {health.database_type === 'postgresql' ? 'Cloud DB Connected' : 'Temporary Local DB'}
            </span>
          )}
          <div className="store-indicator">
            <span className={`online-dot ${apiError ? 'offline' : ''}`} />
            <span>
              {apiError
                ? 'Backend unavailable'
                : connectionStatus
                  ? 'Waking server...'
                  : loading
                    ? 'Connecting...'
                    : syncing
                      ? 'Syncing...'
                      : 'Store open'}
            </span>
          </div>
          <div className="avatar">S</div>
        </div>
      </header>

      <main>
        {loading ? (
          <div className="page-content"><p role="status">{connectionStatus || 'Connecting to the shop database...'}</p></div>
        ) : apiError ? (
          <div className="page-content">
            <p className="form-error" role="alert">Could not connect to the backend: {apiError}. Start it with <code>uvicorn main:app --reload</code> from the backend folder.</p>
            <button type="button" className="button button-primary" onClick={() => {
              setApiError('')
              setLoading(true)
              setRetryCount((current) => current + 1)
            }}>Retry connection</button>
          </div>
        ) : (
          <>
            {health && health.database_type !== 'postgresql' && (
              <div className="db-warning-banner" role="alert">
                <strong>Warning: Using Temporary Local Storage</strong>
                <span>
                  Shop data is currently saved in local SQLite instead of cloud PostgreSQL. Set <code>DATABASE_URL</code> in production to persist data permanently.
                </span>
              </div>
            )}
            {(connectionStatus || syncing) && (
              <p className="sample-history-message" role="status">
                {connectionStatus || 'Syncing with the shop database…'}
              </p>
            )}
            {page === 'Selling Page' && (
              <SellingPage stock={stock} workers={workers} bills={bills} onRefresh={refreshData} />
            )}
            {page === 'Stock Quantity' && (
              <StockQuantityPage items={stock} onRefresh={refreshData} />
            )}
            {page === 'Dashboard' && (
              <DashboardPage
                bills={bills}
                workers={workers}
                onLoadSampleHistory={loadSampleHistory}
              />
            )}
            {page === 'Workers Information' && (
              <WorkersPage
                workers={workers}
                bills={bills}
                onAddWorker={addWorker}
                onEditWorker={editWorker}
                onDeleteWorker={deleteWorker}
              />
            )}
          </>
        )}
      </main>
      <footer className="app-footer">
        <span>© {currentYear} Salty Retail</span>
        <span>
          <span className={`online-dot ${apiError ? 'offline' : ''}`} />
          {apiError
            ? 'Backend unavailable'
            : connectionStatus
              ? connectionStatus
              : loading
                ? 'Connecting to the shop database'
                : syncing
                  ? 'Syncing with the shop database'
                  : 'Connected to the shop database'}
        </span>
      </footer>
    </div>
  )
}

export default App
