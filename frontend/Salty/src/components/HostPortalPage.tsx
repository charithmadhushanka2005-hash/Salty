import { useMemo, useState } from 'react'
import * as api from '../api'
import type { AuthUser, HostOverview, HostShopSummary } from '../types'

interface HostPortalPageProps {
  user: AuthUser
  overview: HostOverview | null
  onRefresh: () => Promise<void>
  onLogout: () => void
  onShopDeleted: (shopId: number) => void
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
  onLogout,
  onShopDeleted,
}: HostPortalPageProps) {
  const [search, setSearch] = useState('')
  const [selectedShop, setSelectedShop] = useState<HostShopSummary | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')

  const visibleShops = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    return (overview?.shops ?? []).filter((shop) =>
      [shop.shop_name, shop.owner_name, shop.phone_number]
        .some((value) => value.toLocaleLowerCase().includes(query)),
    )
  }, [overview?.shops, search])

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

  async function handleDelete() {
    if (!selectedShop) return
    setDeleting(true)
    setError('')
    try {
      await api.deleteShopAsHost(selectedShop.id)
      onShopDeleted(selectedShop.id)
      setSelectedShop(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not delete this shop.')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="page-content host-portal-page">
      <div className="page-heading dashboard-heading host-heading">
        <div>
          <p className="eyebrow">HOSTING ADMIN</p>
          <h1>{user.owner_name} · Hosting Admin</h1>
          <p className="heading-subtitle">
            Manage registered shops and their isolated platform data.
          </p>
        </div>
        <div className="host-heading-actions">
          <button
            type="button"
            className="button button-primary"
            onClick={handleRefresh}
            disabled={refreshing}
          >
            {refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
          <button type="button" className="button button-logout" onClick={onLogout}>
            Log Out
          </button>
        </div>
      </div>

      {error && <p className="form-error" role="alert">{error}</p>}

      <div className="host-stats-grid">
        <div className="panel host-stat-card">
          <span className="stat-label">REGISTERED SHOPS</span>
          <strong>{overview?.total_shops ?? 0}</strong>
        </div>
        <div className="panel host-stat-card">
          <span className="stat-label">TOTAL PLATFORM BILLS</span>
          <strong>{overview?.total_bills ?? 0}</strong>
        </div>
        <div className="panel host-stat-card">
          <span className="stat-label">TOTAL PLATFORM STOCK ITEMS</span>
          <strong>{overview?.total_stock_items ?? 0}</strong>
        </div>
      </div>

      <section className="panel host-shops-panel">
        <div className="stock-toolbar host-shop-toolbar">
          <div className="section-title">
            <div className="section-icon icon-purple">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 9l9-6 9 6v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9z" />
                <path d="M9 22V12h6v10" />
              </svg>
            </div>
            <div>
              <h2>Registered Shops</h2>
              <p>Shop accounts and their inventory, worker, and sales totals.</p>
            </div>
          </div>
          <label className="host-search">
            <span className="sr-only">Search shops</span>
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search shops..."
            />
          </label>
        </div>

        <div className="table-scroll">
          <table className="data-table host-shops-table">
            <thead>
              <tr>
                <th>SHOP NAME</th>
                <th>OWNER NAME</th>
                <th>PHONE NUMBER</th>
                <th>REGISTERED DATE</th>
                <th>DATA SUMMARY</th>
                <th>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {visibleShops.length > 0 ? (
                visibleShops.map((shop) => (
                  <tr key={shop.id}>
                    <td><strong>{shop.shop_name}</strong></td>
                    <td>{shop.owner_name}</td>
                    <td><code>{shop.phone_number}</code></td>
                    <td>{formatCreatedDate(shop.created_at)}</td>
                    <td>{shop.stock_count} items · {shop.worker_count} workers · {shop.bill_count} bills</td>
                    <td>
                      <button
                        type="button"
                        className="button host-delete-button"
                        onClick={() => {
                          setError('')
                          setSelectedShop(shop)
                        }}
                      >
                        Delete Shop
                      </button>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td className="history-empty" colSpan={6}>
                    {overview?.shops.length
                      ? 'No shops match your search.'
                      : 'No shop accounts have registered yet.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {selectedShop && (
        <div
          className="modal-backdrop host-delete-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!deleting && event.target === event.currentTarget) setSelectedShop(null)
          }}
        >
          <section
            className="panel host-delete-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-shop-title"
          >
            <h2 id="delete-shop-title">Permanently delete {selectedShop.shop_name}?</h2>
            <p>
              Deleting <strong>{selectedShop.shop_name}</strong> will permanently delete the
              shop account and all its stock items, workers, and sales bills from the database.
              This action cannot be undone.
            </p>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="host-delete-actions">
              <button
                type="button"
                className="button button-secondary"
                onClick={() => setSelectedShop(null)}
                disabled={deleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button host-delete-button"
                onClick={handleDelete}
                disabled={deleting}
              >
                {deleting ? 'Deleting...' : 'Confirm Delete Shop'}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
