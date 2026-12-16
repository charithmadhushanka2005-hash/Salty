import { useState } from 'react'
import type { AuthUser, HostOverview } from '../types'

interface HostPortalPageProps {
  user: AuthUser
  overview: HostOverview | null
  onRefresh: () => Promise<void>
}

function formatCreatedDate(value: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  })
}

export default function HostPortalPage({
  user,
  overview,
  onRefresh,
}: HostPortalPageProps) {
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')

  async function handleRefresh() {
    setRefreshing(true)
    setError('')
    try {
      await onRefresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not refresh host overview.')
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <div className="page-content host-portal-page">
      <div className="page-heading dashboard-heading">
        <div>
          <p className="eyebrow">HOST SUPER-ADMIN PORTAL</p>
          <h1>Welcome, {user.owner_name}</h1>
          <p className="heading-subtitle">
            Platform overview for all registered clothing shops on Salty Retail POS.
          </p>
        </div>
        <button
          type="button"
          className="button button-primary"
          onClick={handleRefresh}
          disabled={refreshing}
        >
          {refreshing ? 'Refreshing...' : 'Refresh Overview'}
        </button>
      </div>

      {error && <p className="form-error" role="alert">{error}</p>}

      <div className="host-stats-grid">
        <div className="panel host-stat-card">
          <span className="stat-label">TOTAL REGISTERED SHOPS</span>
          <strong>{overview?.total_shops ?? 0}</strong>
        </div>
        <div className="panel host-stat-card">
          <span className="stat-label">ACTIVE SHOPS</span>
          <strong>{overview?.active_shops ?? 0}</strong>
        </div>
        <div className="panel host-stat-card">
          <span className="stat-label">TOTAL PLATFORM BILLS</span>
          <strong>{overview?.total_bills ?? 0}</strong>
        </div>
      </div>

      <section className="panel host-shops-panel">
        <div className="stock-toolbar">
          <div className="section-title">
            <div className="section-icon icon-purple">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 9l9-6 9 6v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9z" />
                <path d="M9 22V12h6v10" />
              </svg>
            </div>
            <div>
              <h2>Registered Shops</h2>
              <p>Live account activity and isolated store counts across the platform.</p>
            </div>
          </div>
          <span className="period-count">
            {overview?.shops.length ?? 0} {(overview?.shops.length ?? 0) === 1 ? 'shop' : 'shops'}
          </span>
        </div>

        <div className="table-scroll">
          <table className="data-table host-shops-table">
            <thead>
              <tr>
                <th>SHOP NAME</th>
                <th>OWNER NAME</th>
                <th>PHONE NUMBER</th>
                <th>JOINED</th>
                <th>STOCK ITEMS</th>
                <th>BILLS ISSUED</th>
                <th>STATUS</th>
              </tr>
            </thead>
            <tbody>
              {overview && overview.shops.length > 0 ? (
                overview.shops.map((shop) => (
                  <tr key={shop.id}>
                    <td><strong>{shop.shop_name}</strong></td>
                    <td>{shop.owner_name}</td>
                    <td><code>{shop.phone_number}</code></td>
                    <td>{formatCreatedDate(shop.created_at)}</td>
                    <td>{shop.stock_count}</td>
                    <td>{shop.bill_count}</td>
                    <td>
                      <span className={`host-status-pill ${shop.is_active ? 'active' : 'inactive'}`}>
                        {shop.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td className="history-empty" colSpan={7}>
                    No customer shop accounts have registered yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <p className="host-roadmap-note">
        Full host management controls (shop activation, billing plans, and support tools) will be added in the next update.
      </p>
    </div>
  )
}
