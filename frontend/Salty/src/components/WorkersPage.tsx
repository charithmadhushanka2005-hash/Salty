import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import * as api from '../api'
import type { Bill, ShopSubscription, Worker } from '../types'
import { getWorkerLimitStatus } from '../utils/planAccess'
import type { UpgradePromptContext } from './UpgradeModal'
import {
  computeWorkerTotals,
  isZeroBreakdownRow,
  unusedExchangeCreditForBills,
} from '../utils/breakdowns'

interface WorkersPageProps {
  shopName: string
  brandLogoDataUrl: string | null
  ownerName: string
  shopPhoneNumber: string
  workers: Worker[]
  subscription?: ShopSubscription | null
  isReadOnly?: boolean
  onOpenUpgrade: (prompt: UpgradePromptContext) => void
  onAddWorker: (name: string) => Promise<void>
  onEditWorker: (id: string, name: string) => Promise<void>
  onDeleteWorker: (id: string) => Promise<void>
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: 'LKR',
    maximumFractionDigits: 2,
  }).format(value)
}

function valueToneClass(value: number): string {
  if (value > 0) return 'workers-positive'
  if (value < 0) return 'workers-negative'
  return 'workers-zero'
}

export default function WorkersPage({
  shopName,
  brandLogoDataUrl,
  ownerName,
  shopPhoneNumber,
  workers,
  subscription = null,
  isReadOnly = false,
  onOpenUpgrade,
  onAddWorker,
  onEditWorker,
  onDeleteWorker,
}: WorkersPageProps) {
  const [newName, setNewName] = useState('')
  const [addError, setAddError] = useState('')
  const [successBanner, setSuccessBanner] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [savingWorker, setSavingWorker] = useState(false)
  const [pdfError, setPdfError] = useState('')
  const [allBills, setAllBills] = useState<Bill[]>([])
  const [loadingSalesHistory, setLoadingSalesHistory] = useState(true)
  const [salesHistoryError, setSalesHistoryError] = useState('')

  // Edit Worker Modal (No sudo password)
  const [editingWorker, setEditingWorker] = useState<Worker | null>(null)
  const [editStep, setEditStep] = useState<'form' | 'confirm'>('form')
  const [editingName, setEditingName] = useState('')
  const [editError, setEditError] = useState('')
  const [submittingEdit, setSubmittingEdit] = useState(false)

  // Delete Worker Modal (No sudo password)
  const [deletingWorker, setDeletingWorker] = useState<Worker | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const [submittingDelete, setSubmittingDelete] = useState(false)

  const currentSLYear = useMemo(() => api.getCurrentSriLankaYear(), [])

  useEffect(() => {
    const controller = new AbortController()
    api.getAllBills({ year: currentSLYear, signal: controller.signal })
      .then(setAllBills)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setSalesHistoryError(error instanceof Error ? error.message : 'Could not load worker sales history.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSalesHistory(false)
      })
    return () => controller.abort()
  }, [currentSLYear])

  const closeEditModal = useCallback(() => {
    if (submittingEdit) return
    setEditingWorker(null)
    setEditStep('form')
    setEditingName('')
    setEditError('')
  }, [submittingEdit])

  const closeDeleteModal = useCallback(() => {
    if (submittingDelete) return
    setDeletingWorker(null)
    setDeleteError('')
  }, [submittingDelete])

  const hasAnyModalOpen = Boolean(editingWorker || deletingWorker)

  useEffect(() => {
    if (!hasAnyModalOpen) return

    const bodyOverflow = document.body.style.overflow
    const documentOverflow = document.documentElement.style.overflow
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (editingWorker) {
        if (submittingEdit) return
        if (editStep === 'confirm') {
          setEditStep('form')
          setEditError('')
        } else {
          closeEditModal()
        }
      } else if (deletingWorker) {
        closeDeleteModal()
      }
    }

    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    window.addEventListener('keydown', handleEscape)
    return () => {
      document.body.style.overflow = bodyOverflow
      document.documentElement.style.overflow = documentOverflow
      window.removeEventListener('keydown', handleEscape)
    }
  }, [
    hasAnyModalOpen,
    editingWorker,
    editStep,
    submittingEdit,
    deletingWorker,
    closeEditModal,
    closeDeleteModal,
  ])

  const workerTotals = useMemo(
    () => computeWorkerTotals(allBills, workers, {
      includeAllKnownWorkers: true,
      includeZeroRows: true,
    }),
    [allBills, workers],
  )
  const workerSales = useMemo(
    () => new Map(
      workerTotals.flatMap((worker) => worker.id ? [[worker.id, worker] as const] : []),
    ),
    [workerTotals],
  )
  const unusedCredit = useMemo(
    () => unusedExchangeCreditForBills(allBills),
    [allBills],
  )

  const filteredWorkers = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) return workers
    return workers.filter((worker) =>
      worker.name.toLowerCase().includes(query) ||
      String(worker.id).toLowerCase().includes(query),
    )
  }, [workers, searchQuery])

  async function downloadWorkersPdf() {
    try {
      const { formatPdfMoney, generateBrandedPdf } = await import('../utils/pdfExport')
      const exchangeCreditNote = unusedCredit > 0
        ? `No cash refund — unused exchange credit: ${formatPdfMoney(unusedCredit)}`
        : undefined
      generateBrandedPdf({
        shopName,
        brandLogoDataUrl,
        ownerName,
        shopPhoneNumber,
        reportTitle: `Workers Directory (${currentSLYear})`,
        filename: `${shopName}-Workers-List-${api.getSriLankaDateKey()}`,
        summaryCards: [
          { label: 'Total Workers', value: String(workers.length) },
          {
            label: 'Bills Handled',
            value: String([...workerSales.values()].reduce((total, worker) => total + worker.billsHandled, 0)),
          },
        ],
        sections: [{
          title: 'Workers Directory',
          columns: [
            { key: 'name', header: 'Worker Name' },
            { key: 'details', header: 'Phone / Details' },
            { key: 'billsHandled', header: 'Bills Handled', align: 'right' },
          ],
          rows: workers.map((worker) => ({
            name: worker.name,
            details: 'Not recorded',
            billsHandled: workerSales.get(worker.id)?.billsHandled ?? 0,
          })),
        }, {
          title: 'Worker Sales Breakdown',
          columns: [
            { key: 'name', header: 'Worker Name' },
            { key: 'quantity', header: 'Net Pieces', align: 'right' },
            { key: 'income', header: 'Revenue (LKR)', align: 'right' },
            { key: 'cost', header: 'Cost (LKR)', align: 'right' },
            { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
          ],
          rows: workerTotals.filter((worker) =>
            !isZeroBreakdownRow(worker.quantity, worker.income, worker.cost),
          ).map((worker) => ({
            name: worker.name,
            quantity: worker.quantity,
            income: formatPdfMoney(worker.income),
            cost: formatPdfMoney(worker.cost),
            profit: formatPdfMoney(worker.profit),
          })),
          afterTable: exchangeCreditNote,
        }],
      })
      setPdfError('')
    } catch (error) {
      setPdfError(error instanceof Error ? error.message : 'Could not generate the workers PDF.')
    }
  }

  const workerLimit = useMemo(
    () => getWorkerLimitStatus(subscription, workers.length),
    [subscription, workers.length],
  )

  async function addWorker(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isReadOnly) return
    if (workerLimit.isAtOrOverLimit) {
      onOpenUpgrade({
        title: 'Worker limit reached',
        description: `Your plan allows ${workerLimit.limit ?? 0} active workers. Existing workers remain active and editable — upgrade to add more staff.`,
        requiredPlan: subscription?.plan === 'medium' ? 'large' : 'medium',
      })
      return
    }
    const name = newName.trim()
    if (!name) {
      setAddError('Enter a worker name.')
      return
    }
    if (workers.some((worker) => worker.name.trim().toLowerCase() === name.toLowerCase())) {
      setAddError('A worker with this name already exists.')
      return
    }
    setSavingWorker(true)
    setSuccessBanner('')
    try {
      await onAddWorker(name)
      setNewName('')
      setAddError('')
      setSuccessBanner(`Added ${name} to active workers.`)
    } catch (error) {
      if (error instanceof api.ApiError && error.code === 'LIMIT_WORKERS') {
        onOpenUpgrade({
          title: 'Worker limit reached',
          description: error.message,
          requiredPlan: subscription?.plan === 'medium' ? 'large' : 'medium',
        })
      }
      setAddError(error instanceof Error ? error.message : 'This worker could not be added.')
    } finally {
      setSavingWorker(false)
    }
  }

  function openEditModal(worker: Worker) {
    setEditingWorker(worker)
    setEditStep('form')
    setEditingName(worker.name)
    setEditError('')
    setSuccessBanner('')
  }

  function handleEditSubmitStep(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editingWorker) return
    const name = editingName.trim()
    if (!name) {
      setEditError('Worker name cannot be empty.')
      return
    }
    if (name === editingWorker.name) {
      setEditError('Enter a different worker name to save changes.')
      return
    }
    if (workers.some((entry) =>
      entry.id !== editingWorker.id && entry.name.trim().toLowerCase() === name.toLowerCase(),
    )) {
      setEditError('A worker with this name already exists.')
      return
    }
    setEditError('')
    setEditStep('confirm')
  }

  async function handleConfirmEdit() {
    if (!editingWorker) return
    const name = editingName.trim()
    setSubmittingEdit(true)
    setEditError('')
    try {
      await onEditWorker(editingWorker.id, name)
      setSuccessBanner(`Renamed ${editingWorker.name} to ${name}.`)
      setEditingWorker(null)
      setEditStep('form')
      setEditingName('')
    } catch (error) {
      setEditError(error instanceof Error ? error.message : 'This worker could not be renamed.')
    } finally {
      setSubmittingEdit(false)
    }
  }

  function openDeleteModal(worker: Worker) {
    setDeletingWorker(worker)
    setDeleteError('')
    setSuccessBanner('')
  }

  async function handleConfirmDelete() {
    if (!deletingWorker) return
    setSubmittingDelete(true)
    setDeleteError('')
    try {
      const removedName = deletingWorker.name
      await onDeleteWorker(deletingWorker.id)
      setSuccessBanner(`Removed ${removedName} from the active worker list. Past bills remain intact.`)
      setDeletingWorker(null)
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'This worker could not be removed.')
    } finally {
      setSubmittingDelete(false)
    }
  }

  return (
    <div className="page-content workers-page workers-redesign">
      <div className="page-heading workers-heading">
        <div>
          <p className="eyebrow">YOUR TEAM</p>
          <h1>Workers information</h1>
          <p className="heading-subtitle">Manage the people who make every sale happen.</p>
        </div>
        <div className="heading-stat">
          <span className="stat-label">Active workers</span>
          <strong>
            {workerLimit.limit === null
              ? `${workers.length} / Unlimited`
              : `${workers.length} / ${workerLimit.limit}`}
          </strong>
          <span className={`sub-limit-pill is-${workerLimit.tone}`}>
            Workers: {workerLimit.label}
          </span>
        </div>
        <button type="button" className="button button-backup workers-pdf-btn" onClick={downloadWorkersPdf}>
          Download Workers PDF
        </button>
      </div>

      {pdfError && <p className="form-error" role="alert">{pdfError}</p>}
      {salesHistoryError && <p className="form-error" role="alert">{salesHistoryError}</p>}
      {loadingSalesHistory && <p className="status-message" role="status">Loading {currentSLYear} worker sales...</p>}
      {successBanner && (
        <div className="workers-success-banner" role="status">
          <span>{successBanner}</span>
          <button
            type="button"
            className="workers-banner-dismiss"
            aria-label="Dismiss message"
            onClick={() => setSuccessBanner('')}
          >
            ×
          </button>
        </div>
      )}

      <section className="panel worker-add-panel workers-card">
        <div className="section-title">
          <div className="section-icon workers-accent-icon">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 19a6 6 0 0 0-12 0m6-9a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm11-3v6m-3-3h6" /></svg>
          </div>
          <div>
            <h2>Add a worker</h2>
            <p>New workers will be available immediately during checkout.</p>
          </div>
        </div>
        <form className="workers-add-form" onSubmit={addWorker} noValidate>
          <label className="workers-add-field">
            <span>Worker name</span>
            <input
              value={newName}
              onChange={(event) => {
                setNewName(event.target.value)
                setAddError('')
              }}
              placeholder="Enter worker name..."
              aria-label="Enter worker name"
              aria-invalid={Boolean(addError)}
              autoComplete="off"
            />
          </label>
          {!isReadOnly && workerLimit.isAtOrOverLimit ? (
            <button
              type="button"
              className="workers-add-submit sub-locked-cta"
              onClick={() => onOpenUpgrade({
                title: 'Worker limit reached',
                description: `Your plan allows ${workerLimit.limit ?? 0} active workers. Existing workers remain active and editable — upgrade to add more.`,
                requiredPlan: subscription?.plan === 'medium' ? 'large' : 'medium',
              })}
            >
              🔒 Limit Reached — Upgrade
            </button>
          ) : (
            <button type="submit" className="workers-add-submit" disabled={savingWorker || isReadOnly}>
              {savingWorker ? 'Saving...' : <><span>+</span> Add worker</>}
            </button>
          )}
        </form>
        {addError && <p className="workers-inline-error" role="alert">{addError}</p>}
      </section>

      <section className="panel worker-list-panel workers-card">
        <div className="workers-list-toolbar">
          <div className="section-title">
            <div className="section-icon workers-green-icon">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3" /><path d="M3 20v-1a6 6 0 0 1 12 0v1m2-15a3 3 0 0 1 0 6m1 3a5 5 0 0 1 3 5v1" /></svg>
            </div>
            <div>
              <h2>Active workers</h2>
              <p>{currentSLYear} sales totals from completed bills</p>
            </div>
          </div>

          <div className="workers-toolbar-right">
            <div className="workers-search-wrap">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8" /><path d="m16 16 4.5 4.5" /></svg>
              <input
                type="text"
                className="workers-search-input"
                aria-label="Search workers by name"
                placeholder="Search workers..."
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                autoComplete="off"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="workers-search-clear"
                  aria-label="Clear worker search"
                  onClick={() => setSearchQuery('')}
                >
                  ×
                </button>
              )}
            </div>
            <span className="period-count workers-count-pill">
              {filteredWorkers.length} {filteredWorkers.length === 1 ? 'worker' : 'workers'}
            </span>
          </div>
        </div>

        <div className="table-scroll">
          <table className="data-table workers-table workers-data-table">
            <thead>
              <tr>
                <th>#</th>
                <th>WORKER NAME</th>
                <th className="align-right">NET ITEMS SOLD</th>
                <th className="align-right">NET SALES INCOME</th>
                <th className="align-right">NET COST</th>
                <th className="align-right">NET PROFIT</th>
                <th className="align-right">ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {filteredWorkers.map((worker, index) => {
                const sales = workerSales.get(worker.id)
                const qty = sales?.quantity ?? 0
                const income = sales?.income ?? 0
                const cost = sales?.cost ?? 0
                const profit = sales?.profit ?? 0
                return (
                  <tr key={worker.id}>
                    <td className="worker-number">{String(index + 1).padStart(2, '0')}</td>
                    <td>
                      <span className="workers-name-cell">
                        <span className="workers-avatar">{worker.name.slice(0, 1).toUpperCase()}</span>
                        <strong>{worker.name}</strong>
                      </span>
                    </td>
                    <td className={`align-right workers-num ${qty < 0 ? 'workers-negative' : ''}`}>
                      {qty} {qty === 1 ? 'piece' : 'pieces'}
                    </td>
                    <td className={`align-right workers-num ${valueToneClass(income)}`}>
                      {formatMoney(income)}
                    </td>
                    <td className={`align-right workers-num ${cost < 0 ? 'workers-negative' : ''}`}>
                      {formatMoney(cost)}
                    </td>
                    <td className={`align-right workers-num ${valueToneClass(profit)}`}>
                      <strong>{formatMoney(profit)}</strong>
                    </td>
                    <td className="align-right">
                      <div className="workers-row-actions">
                        <button
                          type="button"
                          className="workers-action-btn is-edit"
                          aria-label={`Edit ${worker.name}`}
                          disabled={savingWorker || isReadOnly}
                          onClick={() => openEditModal(worker)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="workers-action-btn is-delete"
                          aria-label={`Delete ${worker.name}`}
                          disabled={savingWorker || isReadOnly}
                          onClick={() => openDeleteModal(worker)}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
              {filteredWorkers.length === 0 && (
                <tr>
                  <td className="empty-table" colSpan={7}>
                    {workers.length === 0 ? (
                      'No active workers yet. Add a worker above to enable checkout assignments.'
                    ) : (
                      <div className="workers-empty-search">
                        <span>No workers match &ldquo;{searchQuery.trim()}&rdquo;.</span>
                        <button
                          type="button"
                          className="workers-clear-search-btn"
                          onClick={() => setSearchQuery('')}
                        >
                          Clear Search
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="workers-note">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></svg>
          Deleting a worker only removes them from the active list. Their name and sales history remain on saved bills.
        </div>
        {unusedCredit > 0 && (
          <p className="exchange-credit-note">
            No cash refund — unused exchange credit: {formatMoney(unusedCredit)}.
          </p>
        )}
      </section>

      {/* Edit Worker Modal (No Sudo Password) */}
      {editingWorker && (
        <div
          className="workers-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!submittingEdit && event.target === event.currentTarget) closeEditModal()
          }}
        >
          <section
            className="workers-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workers-edit-modal-title"
          >
            <header className="workers-modal-header">
              <div>
                <h2 id="workers-edit-modal-title">
                  {editStep === 'form' ? 'Edit Worker' : 'Confirm Worker Update'}
                </h2>
                <p className="workers-modal-subtitle">
                  {editStep === 'form'
                    ? 'Update the worker name displayed on checkout and future bills.'
                    : 'Please confirm this worker name change before saving.'}
                </p>
              </div>
              <button
                type="button"
                className="workers-modal-close"
                aria-label="Close edit dialog"
                disabled={submittingEdit}
                onClick={closeEditModal}
              >
                ×
              </button>
            </header>

            {editStep === 'form' ? (
              <form className="workers-modal-body" onSubmit={handleEditSubmitStep}>
                <label className="workers-modal-field">
                  <span>Worker Name</span>
                  <input
                    value={editingName}
                    onChange={(event) => {
                      setEditingName(event.target.value)
                      setEditError('')
                    }}
                    placeholder="Enter worker name"
                    autoFocus
                    required
                  />
                </label>
                {editError && <p className="workers-inline-error" role="alert">{editError}</p>}
                <div className="workers-modal-footer">
                  <button type="button" className="workers-modal-cancel-btn" onClick={closeEditModal}>
                    Cancel
                  </button>
                  <button type="submit" className="workers-modal-primary-btn">
                    Save Changes
                  </button>
                </div>
              </form>
            ) : (
              <div className="workers-modal-body">
                <div className="workers-confirm-summary">
                  <div className="workers-confirm-row">
                    <span>Current Name</span>
                    <strong>{editingWorker.name}</strong>
                  </div>
                  <div className="workers-confirm-row">
                    <span>New Name</span>
                    <strong className="workers-confirm-accent">{editingName.trim()}</strong>
                  </div>
                </div>
                {editError && <p className="workers-inline-error" role="alert">{editError}</p>}
                <div className="workers-modal-footer">
                  <button
                    type="button"
                    className="workers-modal-cancel-btn"
                    disabled={submittingEdit}
                    onClick={() => {
                      setEditStep('form')
                      setEditError('')
                    }}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    className="workers-modal-primary-btn"
                    disabled={submittingEdit}
                    onClick={() => void handleConfirmEdit()}
                  >
                    {submittingEdit ? 'Saving...' : 'Confirm Save'}
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* Delete Worker Confirmation Modal (No Sudo Password) */}
      {deletingWorker && (
        <div
          className="workers-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (!submittingDelete && event.target === event.currentTarget) closeDeleteModal()
          }}
        >
          <section
            className="workers-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="workers-delete-modal-title"
          >
            <header className="workers-modal-header">
              <div>
                <h2 id="workers-delete-modal-title">Delete Worker</h2>
                <p className="workers-modal-subtitle">
                  Removing a worker hides them from checkout. Past completed bills remain intact.
                </p>
              </div>
              <button
                type="button"
                className="workers-modal-close"
                aria-label="Close delete dialog"
                disabled={submittingDelete}
                onClick={closeDeleteModal}
              >
                ×
              </button>
            </header>

            <div className="workers-modal-body">
              <div className="workers-confirm-summary is-danger">
                <div className="workers-confirm-row">
                  <span>Worker to Remove</span>
                  <strong>{deletingWorker.name}</strong>
                </div>
              </div>
              {deleteError && <p className="workers-inline-error" role="alert">{deleteError}</p>}
              <div className="workers-modal-footer">
                <button
                  type="button"
                  className="workers-modal-cancel-btn"
                  disabled={submittingDelete}
                  onClick={closeDeleteModal}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="workers-modal-danger-btn"
                  disabled={submittingDelete}
                  onClick={() => void handleConfirmDelete()}
                >
                  {submittingDelete ? 'Deleting...' : 'Confirm Delete'}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  )
}
