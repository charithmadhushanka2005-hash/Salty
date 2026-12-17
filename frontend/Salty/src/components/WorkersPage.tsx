import { useEffect, useMemo, useState, type FormEvent } from 'react'
import * as api from '../api'
import type { Bill, Worker } from '../types'

interface WorkersPageProps {
  shopName: string
  ownerName: string
  shopPhoneNumber: string
  workers: Worker[]
  onAddWorker: (name: string) => Promise<void>
  onEditWorker: (id: string, name: string) => Promise<void>
  onDeleteWorker: (id: string) => Promise<void>
}

function localDateKey(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: 'LKR',
    maximumFractionDigits: 2,
  }).format(value)
}

export default function WorkersPage({
  shopName,
  ownerName,
  shopPhoneNumber,
  workers,
  onAddWorker,
  onEditWorker,
  onDeleteWorker,
}: WorkersPageProps) {
  const [newName, setNewName] = useState('')
  const [addError, setAddError] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingName, setEditingName] = useState('')
  const [editError, setEditError] = useState('')
  const [savingWorker, setSavingWorker] = useState(false)
  const [pdfError, setPdfError] = useState('')
  const [allBills, setAllBills] = useState<Bill[]>([])
  const [loadingSalesHistory, setLoadingSalesHistory] = useState(true)
  const [salesHistoryError, setSalesHistoryError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    api.getAllBills({ signal: controller.signal })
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
  }, [])

  const workerSales = useMemo(() => {
    const totals = new Map(workers.map((worker) => [
      worker.id,
      { quantity: 0, income: 0, billsHandled: 0 },
    ]))
    const workersById = new Map(workers.map((worker) => [worker.id, worker]))
    const workersByName = new Map(
      workers.map((worker) => [worker.name.trim().toLowerCase(), worker]),
    )
    for (const bill of allBills) {
      const workerIdsInBill = new Set<string>()
      for (const item of bill.items) {
        const worker = item.workerId
          ? workersById.get(item.workerId)
          : workersByName.get(item.workerName?.trim().toLowerCase() ?? '')
        if (!worker) continue
        const total = totals.get(worker.id)!
        total.quantity += item.quantity
        total.income += item.sellingPrice * item.quantity
        workerIdsInBill.add(worker.id)
      }
      for (const workerId of workerIdsInBill) {
        const total = totals.get(workerId)
        if (total) total.billsHandled += 1
      }
    }
    return totals
  }, [allBills, workers])

  async function downloadWorkersPdf() {
    try {
      const { generateBrandedPdf } = await import('../utils/pdfExport')
      generateBrandedPdf({
        shopName,
        ownerName,
        shopPhoneNumber,
        reportTitle: 'Workers Directory',
        filename: `${shopName}-Workers-List-${localDateKey(new Date())}`,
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
        }],
      })
      setPdfError('')
    } catch (error) {
      setPdfError(error instanceof Error ? error.message : 'Could not generate the workers PDF.')
    }
  }

  async function addWorker(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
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
    try {
      await onAddWorker(name)
      setNewName('')
      setAddError('')
    } catch (error) {
      setAddError(error instanceof Error ? error.message : 'This worker could not be added.')
    } finally {
      setSavingWorker(false)
    }
  }

  function startEditing(worker: Worker) {
    setEditingId(worker.id)
    setEditingName(worker.name)
    setEditError('')
  }

  async function saveEdit(worker: Worker) {
    const name = editingName.trim()
    if (!name) {
      setEditError('Worker name cannot be empty.')
      return
    }
    if (workers.some((entry) =>
      entry.id !== worker.id && entry.name.trim().toLowerCase() === name.toLowerCase(),
    )) {
      setEditError('A worker with this name already exists.')
      return
    }
    setSavingWorker(true)
    try {
      await onEditWorker(worker.id, name)
      setEditingId(null)
      setEditingName('')
      setEditError('')
    } catch (error) {
      setEditError(error instanceof Error ? error.message : 'This worker could not be renamed.')
    } finally {
      setSavingWorker(false)
    }
  }

  async function deleteWorker(worker: Worker) {
    if (window.confirm(`Delete ${worker.name} from the active worker list? Their name will remain on saved bills.`)) {
      setSavingWorker(true)
      try {
        await onDeleteWorker(worker.id)
        if (editingId === worker.id) {
          setEditingId(null)
          setEditingName('')
          setEditError('')
        }
      } catch (error) {
        setEditError(error instanceof Error ? error.message : 'This worker could not be removed.')
      } finally {
        setSavingWorker(false)
      }
    }
  }

  return (
    <div className="page-content workers-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">YOUR TEAM</p>
          <h1>Workers information</h1>
          <p className="heading-subtitle">Manage the people who make every sale happen.</p>
        </div>
        <div className="heading-stat">
          <span className="stat-label">Active workers</span>
          <strong>{workers.length}</strong>
        </div>
        <button type="button" className="button button-backup" onClick={downloadWorkersPdf}>
          Download Workers PDF
        </button>
      </div>
      {pdfError && <p className="form-error" role="alert">{pdfError}</p>}
      {salesHistoryError && <p className="form-error" role="alert">{salesHistoryError}</p>}
      {loadingSalesHistory && <p className="status-message" role="status">Loading all-time worker sales...</p>}
      {savingWorker && <p className="status-message" role="status">Saving worker changes...</p>}

      <section className="panel worker-add-panel">
        <div className="section-title">
          <div className="section-icon icon-purple">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 19a6 6 0 0 0-12 0m6-9a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm11-3v6m-3-3h6" /></svg>
          </div>
          <div>
            <h2>Add a worker</h2>
            <p>New workers will be available immediately during checkout.</p>
          </div>
        </div>
        <form className="worker-add-form" onSubmit={addWorker} noValidate>
          <label className="worker-name-field">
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
          <button type="submit" className="button button-primary worker-add-button" disabled={savingWorker}>
            {savingWorker ? 'Saving...' : <><span>+</span> Add worker</>}
          </button>
        </form>
        {addError && <p className="form-error" role="alert">{addError}</p>}
      </section>

      <section className="panel worker-list-panel">
        <div className="worker-list-heading">
          <div className="section-title">
            <div className="section-icon icon-green">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3" /><path d="M3 20v-1a6 6 0 0 1 12 0v1m2-15a3 3 0 0 1 0 6m1 3a5 5 0 0 1 3 5v1" /></svg>
            </div>
            <div>
              <h2>Active workers</h2>
              <p>All-time sales totals from completed bills</p>
            </div>
          </div>
          <span className="period-count">{workers.length} {workers.length === 1 ? 'worker' : 'workers'}</span>
        </div>
        <div className="table-scroll">
          <table className="data-table workers-table">
            <thead>
              <tr>
                <th>#</th>
                <th>WORKER NAME</th>
                <th>TOTAL ITEMS SOLD</th>
                <th>TOTAL SALES INCOME</th>
                <th className="workers-actions-heading">ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {workers.map((worker, index) => {
                const sales = workerSales.get(worker.id) ?? { quantity: 0, income: 0 }
                const isEditing = editingId === worker.id
                return (
                  <tr key={worker.id}>
                    <td className="worker-number">{String(index + 1).padStart(2, '0')}</td>
                    <td>
                      {isEditing ? (
                        <div className="worker-edit-cell">
                          <input
                            value={editingName}
                            onChange={(event) => {
                              setEditingName(event.target.value)
                              setEditError('')
                            }}
                            aria-label={`Rename ${worker.name}`}
                            aria-invalid={Boolean(editError)}
                            autoFocus
                          />
                          {editError && <small className="field-error">{editError}</small>}
                        </div>
                      ) : (
                        <span className="dashboard-worker">
                          <span className="worker-avatar">{worker.name.slice(0, 1).toUpperCase()}</span>
                          <strong>{worker.name}</strong>
                        </span>
                      )}
                    </td>
                    <td>{sales.quantity} {sales.quantity === 1 ? 'piece' : 'pieces'}</td>
                    <td className="worker-income">{formatMoney(sales.income)}</td>
                    <td>
                      <div className="worker-row-actions">
                        {isEditing ? (
                          <>
                            <button type="button" className="button button-save-worker" onClick={() => saveEdit(worker)} disabled={savingWorker}>Save</button>
                            <button
                              type="button"
                              className="button button-cancel-worker"
                              disabled={savingWorker}
                              onClick={() => {
                                setEditingId(null)
                                setEditingName('')
                                setEditError('')
                              }}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <button type="button" className="button button-edit-worker" onClick={() => startEditing(worker)} disabled={savingWorker}>Edit</button>
                            <button
                              type="button"
                              className="icon-button delete-button worker-delete-button"
                              aria-label={`Delete ${worker.name}`}
                              disabled={savingWorker}
                              onClick={() => deleteWorker(worker)}
                            >
                              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-.8 13H6.8L6 7m4 4v5m4-5v5" /></svg>
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
              {workers.length === 0 && (
                <tr>
                  <td className="empty-table" colSpan={5}>No active workers yet. Add a worker above to enable checkout assignments.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="workers-note">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></svg>
          Deleting a worker only removes them from the active list. Their name and sales history remain on saved bills.
        </div>
      </section>
    </div>
  )
}
