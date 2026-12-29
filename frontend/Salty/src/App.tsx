import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import AuthPage from './components/AuthPage'
import DashboardPage from './components/DashboardPage'
import HostPortalPage from './components/HostPortalPage'
import SellingPage from './components/SellingPage'
import StockQuantityPage from './components/StockQuantityPage'
import UpgradeModal, { type UpgradePromptContext } from './components/UpgradeModal'
import WorkersPage from './components/WorkersPage'
import YearlyReportBanner from './components/YearlyReportBanner'

const OwnerPage = lazy(() => import('./components/OwnerPage'))
import { SUPPORT_CONTACT } from './constants/contact'
import type {
  AuthResponse,
  AuthUser,
  Bill,
  HostOverview,
  HostShopSummary,
  ReceiptSettings,
  ShopCategory,
  StockItem,
  Worker,
} from './types'
import { getEffectiveStatus, getPlanLabel } from './utils/planAccess'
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
  const [upgradePrompt, setUpgradePrompt] = useState<UpgradePromptContext | null>(null)
  const apiErrorRef = useRef(apiError)
  const refreshingUserRef = useRef(false)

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
    setUpgradePrompt(null)
    setPage('Selling Page')
    setLoading(false)
    setRetryCount(0)
    setSyncing(false)
  }, [])

  const openUpgradeModal = useCallback((prompt: UpgradePromptContext) => {
    setUpgradePrompt(prompt)
  }, [])

  const refreshCurrentUser = useCallback(async () => {
    const sessionToken = api.getStoredAuthToken()
    if (!sessionToken || refreshingUserRef.current) return
    refreshingUserRef.current = true
    try {
      const verifiedUser = await api.fetchCurrentUser()
      if (api.getStoredAuthToken() !== sessionToken) return
      api.updateStoredAuthUser(verifiedUser)
      setCurrentUser(verifiedUser)
    } catch {
      // Ignore secondary refresh failures; original error is already surfaced to the user.
    } finally {
      refreshingUserRef.current = false
    }
  }, [])

  const handleLogoChanged = useCallback((brandLogoDataUrl: string | null) => {
    setCurrentUser((user) => {
      if (!user) return user
      const updatedUser = { ...user, brand_logo_data_url: brandLogoDataUrl }
      api.updateStoredAuthUser(updatedUser)
      return updatedUser
    })
  }, [])

  const handleReceiptSettingsChanged = useCallback((receiptSettings: ReceiptSettings) => {
    setCurrentUser((user) => {
      if (!user) return user
      const updatedUser = { ...user, receipt_settings: receiptSettings }
      api.updateStoredAuthUser(updatedUser)
      return updatedUser
    })
  }, [])

  useEffect(() => api.subscribeConnectionStatus(setConnectionStatus), [])
  useEffect(() => api.subscribeUnauthorized(handleLogout), [handleLogout])
  useEffect(
    () => api.subscribeSubscriptionError(() => {
      void refreshCurrentUser()
    }),
    [refreshCurrentUser],
  )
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

  const handleShopUpdated = useCallback((updatedShop: HostShopSummary) => {
    setHostOverview((current) => {
      if (!current) return current
      return {
        ...current,
        shops: current.shops.map((shop) => shop.id === updatedShop.id ? updatedShop : shop),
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
      api.fetchCurrentUser()
        .then(async (verifiedUser) => {
          if (!active || api.getStoredAuthToken() !== sessionToken) return
          api.updateStoredAuthUser(verifiedUser)
          setCurrentUser(verifiedUser)
          if (getEffectiveStatus(verifiedUser) === 'suspended') {
            setApiError('')
            return
          }
          const [nextStock, nextCategories, nextWorkers, nextBills, nextHealth] = await Promise.all([
            api.getStock(),
            api.fetchCategories(),
            api.getWorkers(),
            api.getAllBills({ days: 10 }),
            api.getHealth(),
          ])
          if (!active || api.getStoredAuthToken() !== sessionToken) return
          setStock(nextStock)
          setCategories(nextCategories)
          setWorkers(nextWorkers)
          setBills(nextBills)
          setHealth(nextHealth)
          setApiError('')
        })
        .catch((error: unknown) => {
          if (!active || api.getStoredAuthToken() !== sessionToken) return
          if (error instanceof api.ApiError && error.code === 'ACCOUNT_SUSPENDED') {
            setApiError('')
            return
          }
          setApiError(error instanceof Error ? error.message : 'Could not load shop data.')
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
  const subscription = currentUser.subscription ?? null
  const effectiveStatus = getEffectiveStatus(currentUser)
  const isSuspended = !isHost && effectiveStatus === 'suspended'
  const isExpired = !isHost && effectiveStatus === 'expired'
  const isTrial = !isHost && effectiveStatus === 'trial'
  const trialDaysLeft = subscription?.days_remaining ?? null

  if (isSuspended) {
    return (
      <div className="sub-suspended-screen" role="alert">
        <div className="sub-suspended-card">
          <div className="sub-suspended-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <rect x="4" y="11" width="16" height="10" rx="2" />
              <path d="M8 11V7a4 4 0 0 1 8 0v4" />
            </svg>
          </div>
          <span className="sub-suspended-badge">ACCOUNT SUSPENDED</span>
          <h1>Your shop account is currently suspended</h1>
          <p className="sub-suspended-copy">
            Access to <strong>{currentUser.shop_name}</strong> has been paused by the platform administrator.
            All your shop data remains safely preserved. Please contact support to reactivate your account.
          </p>
          <div className="sub-suspended-contact">
            <div><span>Phone &amp; WhatsApp</span><strong><a href={SUPPORT_CONTACT.telUrl} className="sub-contact-link">{SUPPORT_CONTACT.phone}</a></strong></div>
            <div><span>Email</span><strong><a href={SUPPORT_CONTACT.emailUrl} className="sub-contact-link">{SUPPORT_CONTACT.email}</a></strong></div>
            <div className="sub-contact-span-full"><span>Hours</span><strong>{SUPPORT_CONTACT.hours}</strong></div>
          </div>
          <div className="sub-suspended-actions">
            <a
              href={SUPPORT_CONTACT.whatsappUrl}
              target="_blank"
              rel="noreferrer"
              className="sub-suspended-btn-primary"
            >
              WhatsApp Support
            </a>
            <button type="button" className="sub-suspended-btn-secondary" onClick={handleLogout}>
              Sign Out
            </button>
          </div>
        </div>
      </div>
    )
  }

  const brandTitle = isHost ? 'Salty Host Portal' : currentUser.shop_name
  const brandSubtitle = isHost ? 'PLATFORM ADMINISTRATION' : `${getPlanLabel(subscription?.plan).toUpperCase()} PLAN`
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
                onShopUpdated={handleShopUpdated}
              />
            ) : (
              <>
                {isExpired && (
                  <div className="sub-banner sub-banner-expired" role="alert">
                    <div className="sub-banner-copy">
                      <strong>Your plan has expired — read-only mode.</strong>
                      <span>
                        You can still view past records and download PDFs. Contact us (<a href={SUPPORT_CONTACT.telUrl} className="sub-contact-link">{SUPPORT_CONTACT.phone}</a> · <a href={SUPPORT_CONTACT.emailUrl} className="sub-contact-link">{SUPPORT_CONTACT.email}</a>) to renew.
                      </span>
                    </div>
                    <a
                      href={SUPPORT_CONTACT.whatsappUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="sub-banner-cta"
                    >
                      Renew via WhatsApp
                    </a>
                  </div>
                )}
                {isTrial && (
                  <div
                    className={`sub-banner sub-banner-trial ${trialDaysLeft !== null && trialDaysLeft <= 7 ? 'is-urgent' : ''}`}
                    role="status"
                  >
                    <div className="sub-banner-copy">
                      <span className="sub-trial-pill">
                        Medium Free Trial — {trialDaysLeft === null
                          ? 'Active'
                          : trialDaysLeft <= 0
                            ? 'Ends today'
                            : trialDaysLeft === 1
                              ? '1 day left'
                              : `${trialDaysLeft} days left`}
                      </span>
                      <span>
                        {trialDaysLeft !== null && trialDaysLeft <= 7
                          ? 'Your trial ends soon. Choose a plan to keep editing and avoid read-only mode.'
                          : 'You have full Medium Scale access during your free trial.'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="sub-banner-link"
                      onClick={() => openUpgradeModal({
                        title: 'Choose a plan before your trial ends',
                        description: 'Pick Mini Scale or Medium Scale to keep your shop running smoothly after your 30-day free trial.',
                        requiredPlan: 'medium',
                      })}
                    >
                      View Plans
                    </button>
                  </div>
                )}
                {page !== 'Dashboard' && page !== 'Owner' && (
                  <YearlyReportBanner
                    variant="compact"
                    onGoToDashboard={() => setPage('Dashboard')}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                  />
                )}
                {page === 'Owner' && isOwner && (
                  <Suspense fallback={<div className="page-content app-loading"><p role="status">Loading Owner settings...</p></div>}>
                    <OwnerPage
                      user={currentUser}
                      isReadOnly={isExpired}
                      onLogoChange={handleLogoChanged}
                      onReceiptSettingsChange={handleReceiptSettingsChanged}
                      onOpenUpgrade={openUpgradeModal}
                    />
                  </Suspense>
                )}
                {page === 'Selling Page' && (
                  <SellingPage
                    key={currentUser.id}
                    shopId={currentUser.id}
                    shopName={currentUser.shop_name}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                    ownerName={currentUser.owner_name}
                    shopPhoneNumber={currentUser.phone_number}
                    cardCommissionRate={currentUser.card_commission_rate ?? 3}
                    receiptSettings={currentUser.receipt_settings ?? null}
                    categories={categories}
                    stock={stock}
                    workers={workers}
                    bills={bills}
                    subscription={subscription}
                    isReadOnly={isExpired}
                    isUpgradeModalOpen={upgradePrompt !== null}
                    onOpenUpgrade={openUpgradeModal}
                    onRefresh={refreshData}
                  />
                )}
                {page === 'Stock Quantity' && (
                  <StockQuantityPage
                    key={currentUser.id}
                    shopId={currentUser.id}
                    shopName={currentUser.shop_name}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                    ownerName={currentUser.owner_name}
                    shopPhoneNumber={currentUser.phone_number}
                    receiptSettings={currentUser.receipt_settings ?? null}
                    items={stock}
                    categories={categories}
                    subscription={subscription}
                    isReadOnly={isExpired}
                    onOpenUpgrade={openUpgradeModal}
                    onRefreshCategories={refreshCategories}
                    onRefresh={refreshData}
                  />
                )}
                {page === 'Dashboard' && (
                  <DashboardPage
                    key={currentUser.id}
                    shopId={currentUser.id}
                    shopName={currentUser.shop_name}
                    brandLogoDataUrl={currentUser.brand_logo_data_url ?? null}
                    ownerName={currentUser.owner_name}
                    shopPhoneNumber={currentUser.phone_number}
                    cardCommissionRate={currentUser.card_commission_rate ?? 3}
                    receiptSettings={currentUser.receipt_settings ?? null}
                    categories={categories}
                    onSaveCommissionRate={async (rate) => {
                      const sessionToken = api.getStoredAuthToken()
                      const updatedUser = await api.updateShopSettings(rate)
                      if (api.getStoredAuthToken() === sessionToken) {
                        api.updateStoredAuthUser(updatedUser)
                        setCurrentUser(updatedUser)
                      }
                    }}
                    stock={stock}
                    bills={bills}
                    workers={workers}
                    subscription={subscription}
                    isReadOnly={isExpired}
                    onOpenUpgrade={openUpgradeModal}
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
                    subscription={subscription}
                    isReadOnly={isExpired}
                    onOpenUpgrade={openUpgradeModal}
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
      <UpgradeModal
        prompt={upgradePrompt}
        currentPlan={subscription?.plan}
        onClose={() => setUpgradePrompt(null)}
      />
    </div>
  )
}

export default App
