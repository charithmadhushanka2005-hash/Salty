import { useEffect, useMemo, useState } from 'react'
import * as api from '../api'
import type {
  AuthUser,
  EffectiveSubscriptionStatus,
  HostOverview,
  HostShopSummary,
  HostSubscriptionUpdate,
  PlanTier,
} from '../types'
import {
  formatExpiryDate,
  formatExpirySummary,
  getPlanLabel,
  toDateInputValue,
} from '../utils/planAccess'

interface HostPortalPageProps {
  user: AuthUser
  overview: HostOverview | null
  storage: api.HostStorage | null
  onRefresh: () => Promise<void>
  onLogout: () => void
  onShopDeleted: (shopId: number) => void
  onShopUpdated: (shop: HostShopSummary) => void
}

type StatusFilter = 'all' | EffectiveSubscriptionStatus
type PlanFilter = 'all' | PlanTier

interface CardDraft {
  plan: PlanTier
  expiryDate: string
  clearExpiry: boolean
  isTrial: boolean
  maxWorkersOverride: string
  maxItemsOverride: string
  adminNote: string
}

interface CardFeedback {
  tone: 'success' | 'error'
  text: string
}

function buildInitialDraft(shop: HostShopSummary): CardDraft {
  const sub = shop.subscription
  return {
    plan: sub?.plan ?? 'large',
    expiryDate: toDateInputValue(sub?.plan_expires_at),
    clearExpiry: !sub?.plan_expires_at,
    isTrial: Boolean(sub?.is_trial),
    maxWorkersOverride:
      sub?.limits.max_workers_override !== null && sub?.limits.max_workers_override !== undefined
        ? String(sub.limits.max_workers_override)
        : '',
    maxItemsOverride:
      sub?.limits.max_items_per_category_override !== null &&
      sub?.limits.max_items_per_category_override !== undefined
        ? String(sub.limits.max_items_per_category_override)
        : '',
    adminNote: sub?.admin_note ?? '',
  }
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

function statusBadgeLabel(status: EffectiveSubscriptionStatus): string {
  switch (status) {
    case 'active': return 'Active'
    case 'trial': return 'Trial'
    case 'expired': return 'Expired — Soft Lock'
    case 'suspended': return 'Suspended'
  }
}

function parseOptionalInt(raw: string, label: string): { value: number | null; error?: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { value: null }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 0) {
    return { value: null, error: `${label} must be a whole number of 0 or more.` }
  }
  return { value: parsed }
}

interface ShopCardProps {
  shop: HostShopSummary
  onSaveSubscription: (shopId: number, payload: HostSubscriptionUpdate) => Promise<void>
  onRequestSuspendToggle: (shop: HostShopSummary) => void
  onRequestDelete: (shop: HostShopSummary) => void
}

function HostShopCard({
  shop,
  onSaveSubscription,
  onRequestSuspendToggle,
  onRequestDelete,
}: ShopCardProps) {
  const sub = shop.subscription
  const status: EffectiveSubscriptionStatus = sub?.effective_status ?? 'active'
  const [draft, setDraft] = useState<CardDraft>(() => buildInitialDraft(shop))
  const [expandedCategories, setExpandedCategories] = useState(false)
  const [expandedOverrides, setExpandedOverrides] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<CardFeedback | null>(null)

  useEffect(() => {
    setDraft(buildInitialDraft(shop))
  }, [
    shop.subscription?.plan,
    shop.subscription?.plan_expires_at,
    shop.subscription?.is_trial,
    shop.subscription?.limits.max_workers_override,
    shop.subscription?.limits.max_items_per_category_override,
    shop.subscription?.admin_note,
  ])

  const workerLimit = sub?.limits.max_workers ?? null
  const categoryLimit = sub?.limits.max_items_per_category ?? null
  const categoryEntries = Object.entries(sub?.usage.category_counts ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  const isSuspended = status === 'suspended'

  async function handleSave() {
    const workersParsed = parseOptionalInt(draft.maxWorkersOverride, 'Workers override')
    if (workersParsed.error) {
      setFeedback({ tone: 'error', text: workersParsed.error })
      return
    }
    const itemsParsed = parseOptionalInt(draft.maxItemsOverride, 'Category items override')
    if (itemsParsed.error) {
      setFeedback({ tone: 'error', text: itemsParsed.error })
      return
    }

    const payload: HostSubscriptionUpdate = {
      plan: draft.plan,
      is_trial: draft.isTrial,
      max_workers_override: workersParsed.value,
      max_items_per_category_override: itemsParsed.value,
      admin_note: draft.adminNote.trim() || null,
    }
    if (draft.clearExpiry) {
      payload.clear_expiry = true
    } else if (draft.expiryDate) {
      payload.plan_expires_at = `${draft.expiryDate}T23:59:59Z`
    } else {
      payload.clear_expiry = true
    }

    setSaving(true)
    setFeedback(null)
    try {
      await onSaveSubscription(shop.id, payload)
      setFeedback({ tone: 'success', text: 'Plan updated.' })
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not update plan.',
      })
    } finally {
      setSaving(false)
    }
  }

  async function handleExtend30Days() {
    setSaving(true)
    setFeedback(null)
    try {
      await onSaveSubscription(shop.id, { extend_days: 30 })
      setFeedback({ tone: 'success', text: 'Added 30 days to expiry.' })
    } catch (err) {
      setFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not extend expiry.',
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <article className={`host-admin-card is-status-${status}`}>
      <header className="host-admin-card-head">
        <div className="host-admin-card-identity">
          <div className="host-admin-card-title-row">
            <h3>{shop.shop_name}</h3>
            <span className="host-admin-id-pill">#{shop.id}</span>
          </div>
          <p className="host-admin-card-meta">
            <span>{shop.owner_name}</span>
            <span aria-hidden="true">·</span>
            <code>{shop.phone_number}</code>
            <span aria-hidden="true">·</span>
            <span>Joined {formatCreatedDate(shop.created_at)}</span>
          </p>
        </div>
        <span className={`host-admin-status-badge is-${status}`}>
          {statusBadgeLabel(status)}
        </span>
      </header>

      <div className="host-admin-summary-strip">
        <div className="host-admin-metric">
          <span className="host-admin-metric-label">PLAN</span>
          <strong className={`host-admin-plan-pill is-${sub?.plan ?? 'large'}`}>
            {getPlanLabel(sub?.plan)}
          </strong>
        </div>
        <div className="host-admin-metric">
          <span className="host-admin-metric-label">EXPIRY</span>
          <strong>{formatExpiryDate(sub?.plan_expires_at)}</strong>
          <small className={status === 'expired' ? 'is-expired' : ''}>
            {formatExpirySummary(sub)}
          </small>
        </div>
        <div className="host-admin-metric">
          <span className="host-admin-metric-label">WORKERS</span>
          <strong>
            {(sub?.usage.workers_count ?? shop.worker_count).toLocaleString()} / {workerLimit === null ? 'Unlimited' : workerLimit.toLocaleString()}
          </strong>
        </div>
        <div className="host-admin-metric">
          <span className="host-admin-metric-label">STOCK / BILLS</span>
          <strong>{(sub?.usage.total_stock_items ?? shop.stock_count).toLocaleString()} items</strong>
          <small>{shop.bill_count.toLocaleString()} bills</small>
        </div>
      </div>

      {categoryEntries.length > 0 && (
        <div className="host-admin-collapse">
          <button
            type="button"
            className="host-admin-collapse-toggle"
            aria-expanded={expandedCategories}
            onClick={() => setExpandedCategories((open) => !open)}
          >
            <span>Category Breakdown ({categoryEntries.length})</span>
            <span>{expandedCategories ? '−' : '+'}</span>
          </button>
          {expandedCategories && (
            <div className="host-admin-cat-grid">
              {categoryEntries.map(([prefix, count]) => {
                const overLimit = categoryLimit !== null && count >= categoryLimit
                return (
                  <span
                    key={prefix}
                    className={`host-admin-cat-pill ${overLimit ? 'is-over' : ''}`}
                  >
                    <strong>{prefix}:</strong>{' '}
                    {count.toLocaleString()} / {categoryLimit === null ? '∞' : categoryLimit.toLocaleString()}
                  </span>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="host-admin-controls">
        <div className="host-admin-control-row">
          <label className="host-admin-field">
            <span>Plan</span>
            <select
              value={draft.plan}
              disabled={saving}
              onChange={(event) => {
                setDraft((curr) => ({ ...curr, plan: event.target.value as PlanTier }))
                setFeedback(null)
              }}
            >
              <option value="mini">Mini Scale</option>
              <option value="medium">Medium Scale</option>
              <option value="large">Large Scale</option>
            </select>
          </label>

          <label className="host-admin-field">
            <span>Expiry Date</span>
            <input
              type="date"
              value={draft.clearExpiry ? '' : draft.expiryDate}
              disabled={saving || draft.clearExpiry}
              onChange={(event) => {
                const next = event.target.value
                setDraft((curr) => ({
                  ...curr,
                  expiryDate: next,
                  clearExpiry: !next,
                }))
                setFeedback(null)
              }}
            />
          </label>
        </div>

        <div className="host-admin-quick-row">
          <button
            type="button"
            className="host-admin-chip-btn"
            disabled={saving}
            onClick={() => void handleExtend30Days()}
          >
            +30 Days
          </button>
          <button
            type="button"
            className={`host-admin-chip-btn ${draft.clearExpiry ? 'is-active' : ''}`}
            disabled={saving}
            onClick={() => {
              setDraft((curr) => ({
                ...curr,
                clearExpiry: !curr.clearExpiry,
                expiryDate: curr.clearExpiry ? curr.expiryDate : '',
              }))
              setFeedback(null)
            }}
          >
            {draft.clearExpiry ? '✓ No Expiry' : 'No Expiry'}
          </button>
          <label className="host-admin-trial-toggle">
            <input
              type="checkbox"
              checked={draft.isTrial}
              disabled={saving}
              onChange={(event) => {
                setDraft((curr) => ({ ...curr, isTrial: event.target.checked }))
                setFeedback(null)
              }}
            />
            <span>Mark as Trial</span>
          </label>
        </div>

        <div className="host-admin-collapse">
          <button
            type="button"
            className="host-admin-collapse-toggle"
            aria-expanded={expandedOverrides}
            onClick={() => setExpandedOverrides((open) => !open)}
          >
            <span>
              Custom Overrides &amp; Note
              {(draft.maxWorkersOverride || draft.maxItemsOverride || draft.adminNote.trim()) && ' •'}
            </span>
            <span>{expandedOverrides ? '−' : '+'}</span>
          </button>
          {expandedOverrides && (
            <div className="host-admin-overrides-body">
              <div className="host-admin-control-row">
                <label className="host-admin-field">
                  <span>Max Workers Override</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    placeholder="Plan default"
                    value={draft.maxWorkersOverride}
                    disabled={saving}
                    onChange={(event) => {
                      setDraft((curr) => ({ ...curr, maxWorkersOverride: event.target.value }))
                      setFeedback(null)
                    }}
                  />
                </label>
                <label className="host-admin-field">
                  <span>Max Items / Category Override</span>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    placeholder="Plan default"
                    value={draft.maxItemsOverride}
                    disabled={saving}
                    onChange={(event) => {
                      setDraft((curr) => ({ ...curr, maxItemsOverride: event.target.value }))
                      setFeedback(null)
                    }}
                  />
                </label>
              </div>
              <label className="host-admin-field">
                <span>Admin Note (Host only)</span>
                <textarea
                  rows={2}
                  placeholder="Private billing or support note..."
                  value={draft.adminNote}
                  disabled={saving}
                  onChange={(event) => {
                    setDraft((curr) => ({ ...curr, adminNote: event.target.value }))
                    setFeedback(null)
                  }}
                />
              </label>
            </div>
          )}
        </div>

        <div className="host-admin-save-row">
          <button
            type="button"
            className="host-admin-save-btn"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? 'Saving...' : 'Save Plan'}
          </button>
          {feedback && (
            <span
              className={`host-admin-feedback is-${feedback.tone}`}
              role={feedback.tone === 'error' ? 'alert' : 'status'}
            >
              {feedback.text}
            </span>
          )}
        </div>
      </div>

      <footer className="host-admin-card-foot">
        <button
          type="button"
          className={`host-admin-action-btn ${isSuspended ? 'is-unsuspend' : 'is-suspend'}`}
          disabled={saving}
          onClick={() => onRequestSuspendToggle(shop)}
        >
          {isSuspended ? 'Unsuspend' : 'Suspend'}
        </button>
        <button
          type="button"
          className="host-admin-action-btn is-delete"
          disabled={saving}
          onClick={() => onRequestDelete(shop)}
        >
          Delete Shop
        </button>
      </footer>
    </article>
  )
}

export default function HostPortalPage({
  user,
  overview,
  storage,
  onRefresh,
  onLogout,
  onShopDeleted,
  onShopUpdated,
}: HostPortalPageProps) {
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [planFilter, setPlanFilter] = useState<PlanFilter>('all')
  const [deleteTarget, setDeleteTarget] = useState<HostShopSummary | null>(null)
  const [suspendTarget, setSuspendTarget] = useState<HostShopSummary | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [modalSubmitting, setModalSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [modalError, setModalError] = useState('')

  const shops = overview?.shops ?? []

  const kpis = useMemo(() => {
    let active = 0
    let trial = 0
    let expired = 0
    let suspended = 0
    for (const shop of shops) {
      const s = shop.subscription?.effective_status ?? 'active'
      if (s === 'active') active += 1
      else if (s === 'trial') trial += 1
      else if (s === 'expired') expired += 1
      else if (s === 'suspended') suspended += 1
    }
    return { total: shops.length, active, trial, expired, suspended }
  }, [shops])

  const visibleShops = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    return shops.filter((shop) => {
      const eff = shop.subscription?.effective_status ?? 'active'
      const plan = shop.subscription?.plan ?? 'large'
      if (statusFilter !== 'all' && eff !== statusFilter) return false
      if (planFilter !== 'all' && plan !== planFilter) return false
      if (!query) return true
      return [shop.shop_name, shop.owner_name, shop.phone_number, String(shop.id)]
        .some((value) => value.toLocaleLowerCase().includes(query))
    })
  }, [planFilter, search, shops, statusFilter])

  const hasAnyModalOpen = Boolean(deleteTarget || suspendTarget)

  useEffect(() => {
    if (!hasAnyModalOpen) return
    const bodyOverflow = document.body.style.overflow
    const docOverflow = document.documentElement.style.overflow
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || modalSubmitting) return
      event.preventDefault()
      setDeleteTarget(null)
      setSuspendTarget(null)
      setModalError('')
    }
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    window.addEventListener('keydown', handleEscape)
    return () => {
      document.body.style.overflow = bodyOverflow
      document.documentElement.style.overflow = docOverflow
      window.removeEventListener('keydown', handleEscape)
    }
  }, [hasAnyModalOpen, modalSubmitting])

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

  async function handleSaveSubscription(shopId: number, payload: HostSubscriptionUpdate) {
    const updated = await api.updateHostShopSubscription(shopId, payload)
    onShopUpdated(updated)
  }

  async function handleConfirmSuspendToggle() {
    if (!suspendTarget) return
    const currentlySuspended = suspendTarget.subscription?.effective_status === 'suspended'
    setModalSubmitting(true)
    setModalError('')
    try {
      const updated = currentlySuspended
        ? await api.unsuspendHostShop(suspendTarget.id)
        : await api.suspendHostShop(suspendTarget.id)
      onShopUpdated(updated)
      setSuspendTarget(null)
    } catch (err) {
      setModalError(
        err instanceof Error
          ? err.message
          : currentlySuspended
            ? 'Could not unsuspend this shop.'
            : 'Could not suspend this shop.',
      )
    } finally {
      setModalSubmitting(false)
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return
    setModalSubmitting(true)
    setModalError('')
    try {
      await api.deleteShopAsHost(deleteTarget.id)
      onShopDeleted(deleteTarget.id)
      setDeleteTarget(null)
      try {
        await onRefresh()
      } catch (refreshError) {
        setError(
          `Shop deleted, but the storage monitor could not refresh: ${
            refreshError instanceof Error ? refreshError.message : 'unknown error'
          }`,
        )
      }
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Could not delete this shop.')
    } finally {
      setModalSubmitting(false)
    }
  }

  const suspendIsUnsuspend = suspendTarget?.subscription?.effective_status === 'suspended'

  return (
    <div className="page-content host-portal-page host-admin-page">
      <div className="page-heading dashboard-heading host-heading">
        <div>
          <p className="eyebrow">HOSTING ADMIN</p>
          <h1>{user.owner_name} · Hosting Admin</h1>
          <p className="heading-subtitle">
            Manage shop subscriptions, plan limits, trials, and platform access.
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

      <section className="host-admin-kpi-strip" aria-label="Shop subscription summary">
        <article className="host-admin-kpi">
          <span>TOTAL SHOPS</span>
          <strong>{kpis.total}</strong>
        </article>
        <article className="host-admin-kpi is-active">
          <span>ACTIVE</span>
          <strong>{kpis.active}</strong>
        </article>
        <article className="host-admin-kpi is-trial">
          <span>TRIAL</span>
          <strong>{kpis.trial}</strong>
        </article>
        <article className="host-admin-kpi is-expired">
          <span>EXPIRED</span>
          <strong>{kpis.expired}</strong>
        </article>
        <article className="host-admin-kpi is-suspended">
          <span>SUSPENDED</span>
          <strong>{kpis.suspended}</strong>
        </article>
      </section>

      <section className="panel host-admin-shops-panel">
        <div className="host-admin-toolbar">
          <div className="host-admin-filter-pills" role="tablist" aria-label="Filter shops by status">
            {([
              ['all', `All (${kpis.total})`],
              ['active', `Active (${kpis.active})`],
              ['trial', `Trial (${kpis.trial})`],
              ['expired', `Expired (${kpis.expired})`],
              ['suspended', `Suspended (${kpis.suspended})`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={statusFilter === key}
                className={`host-admin-filter-pill ${statusFilter === key ? 'active' : ''}`}
                onClick={() => setStatusFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="host-admin-search-controls">
            <select
              aria-label="Filter by plan"
              className="host-admin-plan-select"
              value={planFilter}
              onChange={(event) => setPlanFilter(event.target.value as PlanFilter)}
            >
              <option value="all">All Plans</option>
              <option value="mini">Mini Scale</option>
              <option value="medium">Medium Scale</option>
              <option value="large">Large Scale</option>
            </select>

            <label className="host-admin-search">
              <span className="sr-only">Search shops</span>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search name, owner, ID, or phone..."
              />
            </label>
          </div>
        </div>

        {visibleShops.length > 0 ? (
          <div className="host-admin-card-grid">
            {visibleShops.map((shop) => (
              <HostShopCard
                key={shop.id}
                shop={shop}
                onSaveSubscription={handleSaveSubscription}
                onRequestSuspendToggle={(target) => {
                  setModalError('')
                  setSuspendTarget(target)
                }}
                onRequestDelete={(target) => {
                  setModalError('')
                  setDeleteTarget(target)
                }}
              />
            ))}
          </div>
        ) : (
          <div className="host-admin-empty">
            {shops.length
              ? 'No shops match your current search or filter.'
              : 'No shop accounts have registered yet.'}
          </div>
        )}
      </section>

      <section className="panel host-storage-panel" aria-labelledby="host-storage-title">
        <div className="host-storage-heading">
          <div>
            <p className="eyebrow">DATABASE STORAGE</p>
            <h2 id="host-storage-title">Database Storage</h2>
          </div>
          {storage && (
            <span className="host-storage-engine">
              {storage.database === 'postgresql' ? 'PostgreSQL' : 'SQLite'}
            </span>
          )}
        </div>
        {storage ? (
          <>
            <div className="host-storage-usage">
              <strong>
                {storage.database_size_mb.toLocaleString(undefined, { maximumFractionDigits: 2 })} MB
                <span> / 1,024 MB</span>
              </strong>
              <span>{storage.quota_percent.toLocaleString(undefined, { maximumFractionDigits: 2 })}% used</span>
            </div>
            <div
              className="host-storage-progress"
              role="progressbar"
              aria-label="Database storage used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.min(100, storage.quota_percent)}
            >
              <span style={{ width: `${Math.min(100, storage.quota_percent)}%` }} />
            </div>
            <div className="table-scroll">
              <table className="data-table host-storage-table">
                <thead>
                  <tr>
                    <th>TABLE</th>
                    <th>ROWS</th>
                    <th>SIZE</th>
                    <th>DEAD TUPLES</th>
                  </tr>
                </thead>
                <tbody>
                  {storage.tables.map((table) => (
                    <tr key={table.table_name}>
                      <td><code>{table.table_name}</code></td>
                      <td>{table.row_count.toLocaleString()}</td>
                      <td>
                        {table.size_bytes === null
                          ? '—'
                          : `${(table.size_bytes / (1024 * 1024)).toLocaleString(undefined, { maximumFractionDigits: 2 })} MB`}
                      </td>
                      <td>{table.dead_tuples.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="status-message" role="status">
            Storage metrics are unavailable. Use Refresh to try again.
          </p>
        )}
      </section>

      {suspendTarget && (
        <div
          className="host-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!modalSubmitting && event.target === event.currentTarget) {
              setSuspendTarget(null)
              setModalError('')
            }
          }}
        >
          <section
            className="host-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="host-suspend-modal-title"
          >
            <header className="host-modal-header">
              <div>
                <h2 id="host-suspend-modal-title">
                  {suspendIsUnsuspend
                    ? `Unsuspend ${suspendTarget.shop_name}?`
                    : `Suspend ${suspendTarget.shop_name}?`}
                </h2>
                <p>
                  {suspendIsUnsuspend
                    ? `This will immediately restore access for ${suspendTarget.shop_name} based on their current plan and expiry date.`
                    : `This will immediately lock ${suspendTarget.shop_name} out of all shop pages and data until you unsuspend them. No data will be deleted.`}
                </p>
              </div>
              <button
                type="button"
                className="host-modal-close"
                aria-label="Close dialog"
                disabled={modalSubmitting}
                onClick={() => {
                  setSuspendTarget(null)
                  setModalError('')
                }}
              >
                ×
              </button>
            </header>
            {modalError && <p className="form-error" role="alert">{modalError}</p>}
            <footer className="host-modal-footer">
              <button
                type="button"
                className="host-modal-btn-cancel"
                disabled={modalSubmitting}
                onClick={() => {
                  setSuspendTarget(null)
                  setModalError('')
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={suspendIsUnsuspend ? 'host-modal-btn-unsuspend' : 'host-modal-btn-suspend'}
                disabled={modalSubmitting}
                onClick={() => void handleConfirmSuspendToggle()}
              >
                {modalSubmitting
                  ? (suspendIsUnsuspend ? 'Restoring...' : 'Suspending...')
                  : (suspendIsUnsuspend ? 'Confirm Unsuspend' : 'Confirm Suspend')}
              </button>
            </footer>
          </section>
        </div>
      )}

      {deleteTarget && (
        <div
          className="host-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!modalSubmitting && event.target === event.currentTarget) {
              setDeleteTarget(null)
              setModalError('')
            }
          }}
        >
          <section
            className="host-modal is-danger"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-shop-title"
          >
            <header className="host-modal-header">
              <div>
                <h2 id="delete-shop-title">Permanently delete {deleteTarget.shop_name}?</h2>
                <p>
                  Deleting <strong>{deleteTarget.shop_name}</strong> will permanently delete the
                  shop account and all its stock items, categories, workers, bills, and bill items
                  from the database. This action cannot be undone.
                </p>
              </div>
              <button
                type="button"
                className="host-modal-close"
                aria-label="Close dialog"
                disabled={modalSubmitting}
                onClick={() => {
                  setDeleteTarget(null)
                  setModalError('')
                }}
              >
                ×
              </button>
            </header>
            {modalError && <p className="form-error" role="alert">{modalError}</p>}
            <footer className="host-modal-footer">
              <button
                type="button"
                className="host-modal-btn-cancel"
                disabled={modalSubmitting}
                onClick={() => {
                  setDeleteTarget(null)
                  setModalError('')
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="host-modal-btn-danger"
                disabled={modalSubmitting}
                onClick={() => void handleConfirmDelete()}
              >
                {modalSubmitting ? 'Deleting...' : 'Confirm Delete Shop'}
              </button>
            </footer>
          </section>
        </div>
      )}
    </div>
  )
}
