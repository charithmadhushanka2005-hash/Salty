import { useCallback, useEffect, useRef, useState } from 'react'
import AuthPage from './components/AuthPage'
import DashboardPage from './components/DashboardPage'
import HostPortalPage from './components/HostPortalPage'
import OwnerPage from './components/OwnerPage'
import SellingPage from './components/SellingPage'
import StockQuantityPage from './components/StockQuantityPage'
import WorkersPage from './components/WorkersPage'
import YearlyReportBanner from './components/YearlyReportBanner'
import type {
  AuthResponse,
  AuthUser,
  Bill,
  HostOverview,
  ShopCategory,
  StockItem,
  Worker,
} from './types'
import * as api from './api'
import './App.css'

type Page = 'Dashboard' | 'Selling Page' | 'Stock Quantity' | 'Workers Information' | 'Owner'

const currentYear = new Date().getFullYear()

function App() {
  const [page, setPage] = useState<Page>('Selling Page')
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(() =>
    api.getStoredAuthToken() ? api.getStoredAuthUser() : null,
  )
  const [stock, setStock] = useState<StockItem[]>([])
  const [categories, setCategories] = useState<ShopCategory[]>([])
  const [workers, setWorkers] = useState<Worker[]>([])
  const [bills, setBills] = useState<Bill[]>([])
  const [hostOverview, setHostOverview] = useState<HostOverview | null>(null)
  const [hostStorage, setHostStorage] = useState<api.HostStorage | null>(null)
  const [health, setHealth] = useState<api.HealthStatus | null>(null)
  const [loading, setLoading] = useState(() => Boolean(api.getStoredAuthToken()))
  const [apiError, setApiError] = useState('')
  const [retryCount, setRetryCount] = useState(0)
  const [syncing, setSyncing] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState(() => api.getConnectionStatus())
  const apiErrorRef = useRef(apiError)

  const handleLogout = useCallback(() => {
    api.clearAuthSession()
    setCurrentUser(null)
    setStock([])
    setCategories([])
    setWorkers([])
    setBills([])
    setHostOverview(null)
    setHostStorage(null)
    setHealth(null)
    setApiError('')
    setPage('Selling Page')
    setLoading(false)
    setRetryCount(0)
    setSyncing(false)
  }, [])

  const handleLogoChanged = useCallback((brandLogoDataUrl: string | null) => {
    setCurrentUser((user) => {
      if (!user) return user
      const updatedUser = { ...user, brand_logo_data_url: brandLogoDataUrl }
      api.updateStoredAuthUser(updatedUser)
      return updatedUser
    })
  }, [])

  useEffect(() => api.subscribeConnectionStatus(setConnectionStatus), [])
  useEffect(() => api.subscribeUnauthorized(handleLogout), [handleLogout])
  useEffect(() => {
    const validateSession = () => {
      if (document.visibilityState === 'visible' && !api.getStoredAuthToken() && currentUser) {
        handleLogout()
      }
    }
    window.addEventListener('focus', validateSession)
    document.addEventListener('visibilitychange', validateSession)
    return () => {
      window.removeEventListener('focus', validateSession)
      document.removeEventListener('visibilitychange', validateSession)
    }
  }, [currentUser, handleLogout])
  useEffect(() => {
    apiErrorRef.current = apiError
  }, [apiError])

  const handleAuthenticated = useCallback((auth: AuthResponse) => {
    setStock([])
    setCategories([])
    setWorkers([])
    setBills([])
    setHostOverview(null)
    setHostStorage(null)
    setHealth(null)
    setApiError('')
    setPage('Selling Page')
    setLoading(true)
    setSyncing(false)
    setCurrentUser(auth.user)
  }, [])

  useEffect(() => {
    const sessionToken = api.getStoredAuthToken()
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key !== null && event.key !== api.AUTH_TOKEN_STORAGE_KEY) return
      const latestToken = api.getStoredAuthToken()
      if (latestToken === sessionToken) return
      const latestUser = latestToken ? api.getStoredAuthUser() : null
      if (latestToken && latestUser) {
        handleAuthenticated({
          access_token: latestToken,
          token_type: 'bearer',
          user: latestUser,
        })
      } else {
        handleLogout()
      }
    }
    window.addEventListener('storage', handleStorageChange)
    return () => window.removeEventListener('storage', handleStorageChange)
  }, [currentUser, handleAuthenticated, handleLogout])

  const refreshData = useCallback(async () => {
    const sessionToken = api.getStoredAuthToken()
    if (!currentUser || !sessionToken) return
    setSyncing(true)
    try {
      if (currentUser.role === 'host') {
        const [nextOverview, nextHealth, nextStorage] = await Promise.all([
          api.fetchHostOverview(),
          api.getHealth(),
          api.getHostStorage(),
        ])
        if (api.getStoredAuthToken() !== sessionToken) return
        setHostOverview(nextOverview)
        setHostStorage(nextStorage)
        setHealth(nextHealth)
      } else {
        const [nextStock, nextCategories, nextWorkers, nextBills, nextHealth] = await Promise.all([
          api.getStock(),
          api.fetchCategories(),
          api.getWorkers(),
          api.getAllBills({ days: 10 }),
          api.getHealth(),
        ])
        if (api.getStoredAuthToken() !== sessionToken) return
        setStock(nextStock)
        setCategories(nextCategories)
        setWorkers(nextWorkers)
        setBills(nextBills)
        setHealth(nextHealth)
      }
      setApiError('')
    } finally {
      if (api.getStoredAuthToken() === sessionToken) setSyncing(false)
    }
  }, [currentUser])

  const refreshCategories = useCallback(async () => {
    const sessionToken = api.getStoredAuthToken()
    const nextCategories = await api.fetchCategories()
    if (api.getStoredAuthToken() === sessionToken) setCategories(nextCategories)
  }, [])

  const userId = currentUser?.id ?? null
  const userRole = currentUser?.role ?? null

  const handleRetryNow = useCallback(() => {
    setApiError('')
    if (userId !== null) setLoading(true)
    setRetryCount((current) => current + 1)
  }, [userId])

  const handleShopDeleted = useCallback((shopId: number) => {
    setHostOverview((current) => {
      if (!current) return current
      const deletedShop = current.shops.find((shop) => shop.id === shopId)
      if (!deletedShop) return current
      return {
        ...current,
        total_shops: Math.max(0, current.total_shops - 1),
        total_stock_items: Math.max(0, current.total_stock_items - deletedShop.stock_count),
        total_bills: Math.max(0, current.total_bills - deletedShop.bill_count),
        shops: current.shops.filter((shop) => shop.id !== shopId),
      }
    })
  }, [])

  useEffect(() => {
    let active = true
    const sessionToken = api.getStoredAuthToken()

    if (userId === null || userRole === null) {
      api.getHealth()
        .then((nextHealth) => {
          if (!active || api.getStoredAuthToken() !== sessionToken) return
          setHealth(nextHealth)
          setApiError('')
        })
        .catch((error: unknown) => {
          if (active && api.getStoredAuthToken() === sessionToken) {
            setApiError(error instanceof Error ? error.message : 'Could not reach the server.')
          }
        })
      return () => { active = false }
    }

    if (userRole === 'host') {
      Promise.all([
        api.fetchCurrentUser(),
        api.fetchHostOverview(),
        api.getHealth(),
        api.getHostStorage(),
      ])
        .then(([verifiedUser, nextOverview, nextHealth, nextStorage]) => {
          if (!active || api.getStoredAuthToken() !== sessionToken) return
          setCurrentUser(verifiedUser)
          setHostOverview(nextOverview)
          setHostStorage(nextStorage)
          setHealth(nextHealth)
          setApiError('')
        })
        .catch((error: unknown) => {
          if (active && api.getStoredAuthToken() === sessionToken) {
            setApiError(error instanceof Error ? error.message : 'Could not load host portal.')
          }
        })
        .finally(() => {
          if (active && api.getStoredAuthToken() === sessionToken) setLoading(false)
        })
    } else {
      Promise.all([
        api.fetchCurrentUser(),
        api.getStock(),
        api.fetchCategories(),
        api.getWorkers(),
        api.getAllBills({ days: 10 }),
        api.getHealth(),
      ])
        .then(([verifiedUser, nextStock, nextCategories, nextWorkers, nextBills, nextHealth]) => {
          if (!active || api.getStoredAuthToken() !== sessionToken) return
          setCurrentUser(verifiedUser)
          setStock(nextStock)
          setCategories(nextCategories)
          setWorkers(nextWorkers)
          setBills(nextBills)
          setHealth(nextHealth)
          setApiError('')
        })
        .catch((error: unknown) => {
          if (active && api.getStoredAuthToken() === sessionToken) {
            setApiError(error instanceof Error ? error.message : 'Could not load shop data.')
          }
        })
        .finally(() => {
          if (active && api.getStoredAuthToken() === sessionToken) setLoading(false)
        })
    }

    return () => { active = false }
  }, [userId, userRole, retryCount])

  useEffect(() => {
    const sessionToken = api.getStoredAuthToken()
    if (userId === null || !sessionToken) return

    let active = true
    let pingInProgress = false

    async function pingHealth() {
      if (
        !active ||
        api.getStoredAuthToken() !== sessionToken ||
        document.visibilityState !== 'visible' ||
        pingInProgress
      ) return
      pingInProgress = true
      try {
        const nextHealth = await api.getHealth()
        if (!active || api.getStoredAuthToken() !== sessionToken) return
        setHealth(nextHealth)
        if (apiErrorRef.current) {
          setApiError('')
          setLoading(true)
          setRetryCount((current) => current + 1)
        }
      } catch (error) {
        if (active && api.getStoredAuthToken() === sessionToken) {
          setApiError(error instanceof Error ? error.message : 'Connection to the server was lost.')
        }
      } finally {
        pingInProgress = false
      }
    }

    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') void pingHealth()
    }

    const intervalId = window.setInterval(() => void pingHealth(), 4 * 60 * 1000)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      active = false
      window.clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [userId])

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

  const connectionBanner = (connectionStatus || apiError) ? (
    <div className="connection-banner" role="status" aria-live="polite">
      <div>
        <strong>{api.WAKE_UP_STATUS_MESSAGE}</strong>
        {apiError && <span className="connection-banner-detail">{apiError}</span>}
      </div>
      <button type="button" className="button connection-retry-button" onClick={handleRetryNow}>
        Retry Now
      </button>
    </div>
  ) : null

  if (!currentUser) {
    return (
      <AuthPage
        connectionStatus={connectionStatus}
        apiError={apiError}
        health={health}
        onAuthenticated={handleAuthenticated}
        onRetry={handleRetryNow}
      />
    )
  }

  const isHost = currentUser.role === 'host'
  const isOwner = currentUser.role === 'owner'
  const brandTitle = isHost ? 'Salty Host Portal' : currentUser.shop_name
  const brandSubtitle = isHost ? 'PLATFORM ADMINISTRATION' : 'RETAIL MANAGER'
  const navigationPages: Page[] = [
    'Dashboard',
    'Selling Page',
    'Stock Quantity',
    'Workers Information',
    ...(isOwner ? ['Owner' as const] : []),
  ]

  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          className="brand"
          href="#"
          onClick={(event) => {
            event.preventDefault()
            if (!isHost) setPage('Selling Page')
          }}
        >
          <span className="brand-mark">{brandTitle.slice(0, 1).toUpperCase()}</span>
          <span className="brand-copy">
            <strong>{brandTitle}</strong>
            <small>{brandSubtitle}</small>
          </span>
        </a>
        {!isHost && (
          <nav className="main-nav" aria-label="Main navigation">
            {navigationPages.map((entry) => (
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
                {entry === 'Owner' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v5c0 5 3 8 7 10 4-2 7-5 7-10V6l-7-3z" /><path d="m9 12 2 2 4-4" /></svg>}
                {entry}
              </button>
            ))}
          </nav>
        )}
        <div className="topbar-right">
          {!apiError && health && (
            <span
              className={`db-badge ${health.database === 'postgresql' ? 'db-badge-cloud' : 'db-badge-local'}`}
              title={`Active database: ${health.database}`}
            >
              {health.database === 'postgresql' ? 'Cloud DB Connected' : 'Temporary Local DB'}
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
                      : isHost
                        ? 'Host active'
                        : 'Store open'}
            </span>
          </div>
          <div className="topbar-user">
            <div className="topbar-user-meta">
              <strong>{currentUser.owner_name}</strong>
              <small>{currentUser.phone_number}</small>
            </div>
            <button type="button" className="button button-logout" onClick={handleLogout}>
              Log Out
            </button>
          </div>
        </div>
      </header>

      <main>
        {loading ? (
          <div className="page-content app-loading">
            {connectionBanner || <p role="status">Connecting to the shop database...</p>}
          </div>
        ) : (
          <>
            {connectionBanner}
            {health && health.database !== 'postgresql' && (
              <div className="db-warning-banner" role="alert">
                <strong>Warning: Using Temporary Local Storage</strong>
                <span>
                  Shop data is currently saved in local SQLite instead of cloud PostgreSQL. Set <code>DATABASE_URL</code> in production to persist data permanently.
                </span>
              </div>
            )}
            {!connectionBanner && syncing && (
              <p className="status-message" role="status">
                Syncing with the shop database…
              </p>
            )}
            {isHost ? (
              <HostPortalPage
                user={currentUser}
                overview={hostOverview}
                storage={hostStorage}
                onRefresh={refreshData}
                onLogout={handleLogout}
                onShopDeleted={handleShopDeleted}
              />
            ) : (
              <>
                {page !== 'Dashboard' && page !== 'Owner' && (
                  <YearlyReportBanner
                    variant="compact"
                    onGoToDashboard={() => setPage('Dashboard')}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                  />
                )}
                {page === 'Owner' && isOwner && (
                  <OwnerPage user={currentUser} onLogoChange={handleLogoChanged} />
                )}
                {page === 'Selling Page' && (
                  <SellingPage
                    key={currentUser.id}
                    shopName={currentUser.shop_name}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                    ownerName={currentUser.owner_name}
                    shopPhoneNumber={currentUser.phone_number}
                    cardCommissionRate={currentUser.card_commission_rate ?? 3}
                    categories={categories}
                    stock={stock}
                    workers={workers}
                    bills={bills}
                    onRefresh={refreshData}
                  />
                )}
                {page === 'Stock Quantity' && (
                  <StockQuantityPage
                    key={currentUser.id}
                    shopName={currentUser.shop_name}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                    ownerName={currentUser.owner_name}
                    shopPhoneNumber={currentUser.phone_number}
                    items={stock}
                    categories={categories}
                    onRefreshCategories={refreshCategories}
                    onRefresh={refreshData}
                  />
                )}
                {page === 'Dashboard' && (
                  <DashboardPage
                    key={currentUser.id}
                    shopName={currentUser.shop_name}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                    ownerName={currentUser.owner_name}
                    shopPhoneNumber={currentUser.phone_number}
                    cardCommissionRate={currentUser.card_commission_rate ?? 3}
                    categories={categories}
                    onSaveCommissionRate={async (rate) => {
                      const sessionToken = api.getStoredAuthToken()
                      const updatedUser = await api.updateShopSettings(rate)
                      if (api.getStoredAuthToken() === sessionToken) setCurrentUser(updatedUser)
                    }}
                    stock={stock}
                    bills={bills}
                    workers={workers}
                    onRefresh={refreshData}
                  />
                )}
                {page === 'Workers Information' && (
                  <WorkersPage
                    key={currentUser.id}
                    shopName={currentUser.shop_name}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                    ownerName={currentUser.owner_name}
                    shopPhoneNumber={currentUser.phone_number}
                    workers={workers}
                    onAddWorker={addWorker}
                    onEditWorker={editWorker}
                    onDeleteWorker={deleteWorker}
                  />
                )}
              </>
            )}
          </>
        )}
      </main>
      <footer className="app-footer">
        <span>© {currentYear} {isHost ? 'Salty Retail Platform' : currentUser.shop_name}</span>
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
