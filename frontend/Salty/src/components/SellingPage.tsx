import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import BillReceipt from './BillReceipt'
import type { Bill, PaymentMethod, ShopCategory, StockItem, Worker } from '../types'
import * as api from '../api'
import { openSmsBill, openWhatsAppBill } from '../utils/billMessaging'
import { normalizeItemCode } from '../utils/itemCode'

interface SellingPageProps {
  shopName: string
  ownerName: string
  shopPhoneNumber: string
  cardCommissionRate: number
  categories: ShopCategory[]
  stock: StockItem[]
  workers: Worker[]
  bills: Bill[]
  onRefresh: () => Promise<void>
}

interface DraftRow {
  id: string
  itemCode: string
  quantity: string
  sellingPrice: string
  workerId: string
}

type RowErrors = Partial<Record<'itemCode' | 'quantity' | 'sellingPrice' | 'workerId', string>>

interface HistoryDay {
  key: string
  label: string
  bills: Bill[]
}

function createRow(workerId: string): DraftRow {
  return {
    id: `${Date.now()}-${Math.random()}`,
    itemCode: '',
    quantity: '1',
    sellingPrice: '',
    workerId,
  }
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: 'LKR',
    maximumFractionDigits: 2,
  }).format(value)
}

function localDateKey(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatBillTime(value: string) {
  return new Date(value).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function createHistoryDays(today: Date, bills: Bill[]): HistoryDay[] {
  const days: HistoryDay[] = Array.from({ length: 10 }, (_, offset) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset)
    const shortDate = date.toLocaleDateString('en-LK', { month: 'short', day: 'numeric' })
    const label = offset === 0
      ? `Today (${shortDate})`
      : offset === 1
        ? `Yesterday (${shortDate})`
        : date.toLocaleDateString('en-LK', { weekday: 'short', month: 'short', day: 'numeric' })
    return { key: localDateKey(date), label, bills: [] }
  })
  const daysByKey = new Map(days.map((day) => [day.key, day]))

  for (const bill of bills) {
    const date = new Date(bill.createdAt)
    if (!Number.isFinite(date.getTime())) continue
    daysByKey.get(localDateKey(date))?.bills.push(bill)
  }

  for (const day of days) {
    day.bills.sort((first, second) =>
      new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime(),
    )
  }
  return days
}

export default function SellingPage({
  shopName,
  ownerName,
  shopPhoneNumber,
  cardCommissionRate,
  categories,
  stock,
  workers,
  bills,
  onRefresh,
}: SellingPageProps) {
  const initialWorker = workers[0]?.id ?? ''
  const [defaultWorkerState, setDefaultWorkerId] = useState(initialWorker)
  const defaultWorkerId = workers.some((worker) => worker.id === defaultWorkerState)
    ? defaultWorkerState
    : initialWorker
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [completedBill, setCompletedBill] = useState<Bill | null>(null)
  const [completedCustomerPhone, setCompletedCustomerPhone] = useState('')
  const [rows, setRows] = useState<DraftRow[]>([createRow(initialWorker)])
  const [errors, setErrors] = useState<Record<string, RowErrors>>({})
  const [receipt, setReceipt] = useState<Bill | null>(null)
  const [editingBill, setEditingBill] = useState<Bill | null>(null)
  const [submitError, setSubmitError] = useState('')
  const [reportError, setReportError] = useState('')
  const [savingBill, setSavingBill] = useState(false)
  const [todayKey, setTodayKey] = useState(() => localDateKey(new Date()))
  const [selectedDate, setSelectedDate] = useState(() => localDateKey(new Date()))
  const previousToday = useRef<string | null>(null)

  const stockByCode = useMemo(
    () => new Map(stock.map((item) => [normalizeItemCode(item.code), item])),
    [stock],
  )
  const originalQuantitiesByCode = useMemo(() => {
    const quantities = new Map<string, number>()
    for (const item of editingBill?.items ?? []) {
      const code = normalizeItemCode(item.code)
      quantities.set(code, (quantities.get(code) ?? 0) + item.quantity)
    }
    return quantities
  }, [editingBill])
  const categoryNames = useMemo(
    () => new Map(categories.map((category) => [category.name.toLowerCase(), category.name])),
    [categories],
  )
  const today = useMemo(() => {
    const [year, month, day] = todayKey.split('-').map(Number)
    return new Date(year, month - 1, day)
  }, [todayKey])
  const historyDays = useMemo(
    () => createHistoryDays(today, bills),
    [bills, today],
  )
  const selectedHistoryDay = historyDays.find((day) => day.key === selectedDate) ?? historyDays[0]
  const selectedDayBills = selectedHistoryDay.bills
  const selectedDayGarments = useMemo(
    () => selectedDayBills.reduce(
      (total, bill) => total + bill.items.reduce((billTotal, item) => billTotal + item.quantity, 0),
      0,
    ),
    [selectedDayBills],
  )

  const closeCompletedReceipt = useCallback(() => {
    setCompletedBill(null)
    setCompletedCustomerPhone('')
    setReportError('')
    setCustomerName('')
    setCustomerPhone('')
    setPaymentMethod('cash')
    setRows([createRow(defaultWorkerId)])
    setErrors({})
    setSubmitError('')
  }, [defaultWorkerId])

  useEffect(() => {
    const refreshToday = () => {
      const nextToday = localDateKey(new Date())
      setTodayKey((current) => current === nextToday ? current : nextToday)
    }
    const interval = window.setInterval(refreshToday, 60_000)
    window.addEventListener('focus', refreshToday)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('focus', refreshToday)
    }
  }, [])

  useEffect(() => {
    if (!completedBill) return

    const bodyOverflow = document.body.style.overflow
    const documentOverflow = document.documentElement.style.overflow
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeCompletedReceipt()
      }
    }

    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      document.body.style.overflow = bodyOverflow
      document.documentElement.style.overflow = documentOverflow
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [completedBill, closeCompletedReceipt])

  useEffect(() => {
    const previousDate = previousToday.current
    previousToday.current = todayKey
    if (previousDate && previousDate !== todayKey) {
      setSelectedDate((current) => current === previousDate ? todayKey : current)
    }
    if (!historyDays.some((day) => day.key === selectedDate)) {
      setSelectedDate(todayKey)
    }
  }, [historyDays, selectedDate, todayKey])

  const grandTotal = useMemo(
    () => rows.reduce((total, row) => {
      const quantity = Number(row.quantity)
      const price = Number(row.sellingPrice)
      return total + (Number.isFinite(quantity) && Number.isFinite(price) ? quantity * price : 0)
    }, 0),
    [rows],
  )

  function getStockItem(code: string) {
    return stockByCode.get(normalizeItemCode(code))
  }

  function getAvailableQuantity(item: StockItem) {
    return item.quantity + (originalQuantitiesByCode.get(normalizeItemCode(item.code)) ?? 0)
  }

  function updateRow(rowId: string, field: keyof Omit<DraftRow, 'id'>, value: string) {
    setRows((current) => current.map((row) => row.id === rowId ? { ...row, [field]: value } : row))
    setErrors((current) => {
      if (!current[rowId]) return current
      const { [field]: _removed, ...remaining } = current[rowId]
      return { ...current, [rowId]: remaining }
    })
  }

  function changeDefaultWorker(workerId: string) {
    const selectedWorkerId = workerId || workers[0]?.id || ''
    setDefaultWorkerId(selectedWorkerId)
    setRows((current) => current.map((row) => ({ ...row, workerId: selectedWorkerId })))
    setErrors({})
  }

  async function generateBill(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const nextErrors: Record<string, RowErrors> = {}
    const normalizedRows = rows.map((row) => {
      const quantity = Number(row.quantity)
      return !row.quantity.trim() || (Number.isFinite(quantity) && quantity < 1)
        ? { ...row, quantity: '1' }
        : row
    })
    setRows(normalizedRows)
    const resolved = normalizedRows.map((row) => {
      const workerId = workers.some((worker) => worker.id === row.workerId)
        ? row.workerId
        : defaultWorkerId
      return {
        row: { ...row, workerId },
        item: getStockItem(row.itemCode),
        quantity: Number(row.quantity),
        price: Number(row.sellingPrice),
      }
    })
    const requestedByItem = new Map<string, number>()

    for (const entry of resolved) {
      const rowErrors: RowErrors = {}
      if (!entry.item) {
        rowErrors.itemCode = 'Choose a valid item code.'
      } else {
        requestedByItem.set(
          entry.item.id,
          (requestedByItem.get(entry.item.id) ?? 0) +
            (Number.isInteger(entry.quantity) && entry.quantity > 0 ? entry.quantity : 0),
        )
      }
      if (!Number.isInteger(entry.quantity) || entry.quantity <= 0) {
        rowErrors.quantity = 'Enter a whole quantity above 0.'
      }
      if (!Number.isFinite(entry.price) || entry.price <= 0) {
        rowErrors.sellingPrice = 'Enter a selling price above 0.'
      }
      if (!workers.some((worker) => worker.id === entry.row.workerId)) {
        rowErrors.workerId = 'Select a worker.'
      }
      nextErrors[entry.row.id] = rowErrors
    }

    for (const entry of resolved) {
      if (entry.item && requestedByItem.get(entry.item.id)! > getAvailableQuantity(entry.item)) {
        nextErrors[entry.row.id].quantity =
          `Combined quantity exceeds available stock (${getAvailableQuantity(entry.item)}).`
      }
    }

    setErrors(nextErrors)
    if (Object.values(nextErrors).some((rowErrors) => Object.keys(rowErrors).length > 0)) return

    setSavingBill(true)
    setSubmitError('')
    try {
      const payload = {
        customer_name: customerName.trim(),
        customer_phone: customerPhone.trim(),
        payment_method: paymentMethod,
        items: resolved.map(({ row, item, quantity, price }) => ({
          item_code: normalizeItemCode(item!.code),
          quantity,
          selling_price: price,
          worker_id: row.workerId,
        })),
      }
      const bill = editingBill
        ? await api.updateBill(editingBill.id, payload)
        : await api.createBill(
          payload.customer_name,
          payload.customer_phone,
          payload.payment_method,
          payload.items,
        )
      setCompletedBill(bill)
      setCompletedCustomerPhone(bill.customerPhone ?? '')
      setEditingBill(null)
      setCustomerName('')
      setCustomerPhone('')
      setPaymentMethod('cash')
      setRows([createRow(defaultWorkerId)])
      setErrors({})
      setSubmitError('')
      try {
        await onRefresh()
      } catch (error) {
        setSubmitError(`Bill saved, but the stock list could not be refreshed: ${error instanceof Error ? error.message : 'unknown error'}`)
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : 'Could not save this sale.')
    } finally {
      setSavingBill(false)
    }
  }

  function startEditingBill(bill: Bill) {
    setEditingBill(bill)
    setCompletedBill(null)
    setCustomerName(bill.customerName)
    setCustomerPhone(completedCustomerPhone)
    setPaymentMethod(bill.paymentMethod)
    const firstWorkerId = bill.items[0]?.workerId ?? defaultWorkerId
    setDefaultWorkerId(firstWorkerId)
    setRows(bill.items.map((item) => ({
      id: `${Date.now()}-${Math.random()}`,
      itemCode: item.code,
      quantity: String(item.quantity),
      sellingPrice: String(item.sellingPrice),
      workerId: item.workerId ?? firstWorkerId,
    })))
    setErrors({})
    setSubmitError('')
    setReportError('')
  }

  function cancelBillEdit() {
    if (!editingBill) return
    const savedBill = editingBill
    setEditingBill(null)
    setCustomerName('')
    setCustomerPhone('')
    setPaymentMethod('cash')
    setRows([createRow(defaultWorkerId)])
    setErrors({})
    setSubmitError('')
    setCompletedCustomerPhone(savedBill.customerPhone ?? '')
    setCompletedBill(savedBill)
  }

  async function handleDownloadSalesPdf() {
    try {
      const { formatPdfMoney, generateBrandedPdf } = await import('../utils/pdfExport')
      const generatedAt = new Date()
      const snapshot = selectedDayBills
        .filter((bill) => {
          const createdAt = new Date(bill.createdAt)
          return Number.isFinite(createdAt.getTime()) &&
            localDateKey(createdAt) === selectedHistoryDay.key &&
            createdAt.getTime() <= generatedAt.getTime()
        })
        .sort((first, second) =>
          new Date(first.createdAt).getTime() - new Date(second.createdAt).getTime(),
        )
      const totalItems = snapshot.reduce(
        (total, bill) => total + bill.items.reduce((billTotal, item) => billTotal + item.quantity, 0),
        0,
      )
      const totalRevenue = snapshot.reduce((total, bill) => total + bill.grandTotal, 0)
      const totalBankCommission = snapshot.reduce(
        (total, bill) => total + (bill.paymentMethod === 'card' ? bill.cardCommissionAmount : 0),
        0,
      )
      const totalBuyingCost = snapshot.reduce(
        (total, bill) =>
          total + bill.items.reduce(
            (billCost, item) => billCost + item.buyingPrice * item.quantity,
            0,
          ),
        0,
      )
      const cardSales = snapshot.reduce(
        (total, bill) => total + (bill.paymentMethod === 'card' ? bill.grandTotal : 0),
        0,
      )
      generateBrandedPdf({
        shopName,
        ownerName,
        shopPhoneNumber,
        reportTitle: `Sales History - ${selectedHistoryDay.key}`,
        filename: `${shopName}-Sales-History-${selectedHistoryDay.key}`,
        summaryCards: [
          { label: 'Total Bills', value: String(snapshot.length) },
          { label: 'Total Items Sold', value: String(totalItems) },
          { label: 'Total Sales Revenue', value: formatPdfMoney(totalRevenue) },
          { label: 'Card Sales', value: formatPdfMoney(cardSales) },
          { label: 'Bank Commission', value: formatPdfMoney(totalBankCommission) },
          { label: 'Net Profit', value: formatPdfMoney(totalRevenue - totalBuyingCost - totalBankCommission) },
        ],
        sections: [{
          title: 'Sales by Bill',
          columns: [
            { key: 'billNumber', header: 'Bill #' },
            { key: 'paymentMethod', header: 'Payment' },
            { key: 'dateTime', header: 'Date & Time' },
            { key: 'servedBy', header: 'Served By' },
            { key: 'itemsSold', header: 'Items Sold', align: 'right' },
            { key: 'total', header: 'Total (LKR)', align: 'right' },
            { key: 'commission', header: 'Bank Commission (LKR)', align: 'right' },
            { key: 'netProfit', header: 'Net Profit (LKR)', align: 'right' },
          ],
          rows: snapshot.map((bill) => {
            const billCost = bill.items.reduce(
              (total, item) => total + item.buyingPrice * item.quantity,
              0,
            )
            const commission = bill.paymentMethod === 'card' ? bill.cardCommissionAmount : 0
            return {
              billNumber: bill.billNumber,
              paymentMethod: bill.paymentMethod.toUpperCase(),
              dateTime: new Date(bill.createdAt).toLocaleString('en-LK'),
              servedBy: [...new Set(
                bill.items.map((item) => item.workerName.trim()).filter(Boolean),
              )].join(', ') || 'Unassigned',
              itemsSold: bill.items.reduce((total, item) => total + item.quantity, 0),
              total: formatPdfMoney(bill.grandTotal),
              commission: formatPdfMoney(commission),
              netProfit: formatPdfMoney(bill.grandTotal - billCost - commission),
            }
          }),
        }],
      })
      setReportError('')
    } catch (error) {
      setReportError(error instanceof Error ? error.message : 'Could not generate the sales PDF.')
    }
  }

  async function handleDownloadBillPdf(bill: Bill) {
    try {
      const { downloadBillReceiptPdf } = await import('../utils/pdfExport')
      downloadBillReceiptPdf({ shopName, ownerName, shopPhoneNumber, bill })
      setReportError('')
    } catch (error) {
      setReportError(error instanceof Error ? error.message : 'Could not generate the bill PDF.')
    }
  }

  const completedBillWorkerNames = completedBill
    ? [...new Set(
      completedBill.items
        .map((item) => item.workerName.trim())
        .filter((workerName) => workerName && workerName.toLowerCase() !== 'unassigned'),
    )]
    : []
  const completedBillDate = completedBill ? new Date(completedBill.createdAt) : null

  return (
    <div className="page-content selling-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">POINT OF SALE</p>
          <h1>New sale</h1>
          <p className="heading-subtitle">A quick checkout for every customer.</p>
        </div>
        <div className="sale-status"><span /> Ready to sell</div>
      </div>

      {workers.length === 0 && (
        <p className="form-error" role="status">
          No active workers are available. Add a worker in Workers Information before generating a bill.
        </p>
      )}

      <form className="sale-layout" onSubmit={generateBill} noValidate>
        {submitError && <p className="form-error sale-submit-error" role="alert">{submitError}</p>}
        {editingBill && (
          <div className="sale-edit-banner" role="status">
            <span>Editing {editingBill.billNumber} — make changes below and click Save Changes</span>
            <button type="button" className="button" onClick={cancelBillEdit}>Cancel Edit</button>
          </div>
        )}
        <div className="sale-main">
          <section className="panel sale-details">
            <div className="section-title">
              <div className="section-icon icon-purple">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20V8l8-5 8 5v12M8 20v-7h8v7M4 8l8 5 8-5" /></svg>
              </div>
              <div><h2>Sale details</h2><p>Customer and salesperson information</p></div>
            </div>
            <div className="sale-meta-grid">
              <label>
                Customer name <span className="optional-label">OPTIONAL</span>
                <input
                  value={customerName}
                  onChange={(event) => setCustomerName(event.target.value)}
                  placeholder="Walk-in customer"
                />
              </label>
              <label>
                Default salesperson
                <select value={defaultWorkerId} onChange={(event) => changeDefaultWorker(event.target.value)} required>
                  <option value="">Select a worker</option>
                  {workers.map((worker) => <option key={worker.id} value={worker.id}>{worker.name}</option>)}
                </select>
              </label>
              <label>
                Customer Mobile Number <span className="optional-label">OPTIONAL</span>
                <input
                  type="tel"
                  autoComplete="tel"
                  maxLength={30}
                  value={customerPhone}
                  onChange={(event) => setCustomerPhone(event.target.value)}
                  placeholder="e.g. 077 123 4567"
                />
              </label>
            </div>
          </section>

          <section className="panel sale-items-panel">
            <div className="sale-items-heading">
              <div className="section-title">
                <div className="section-icon icon-orange">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12l3 5-3 2-2-2v13H8V8L6 10 3 8zM9 3c0 2 1.3 3.5 3 3.5S15 5 15 3" /></svg>
                </div>
                <div><h2>Items in this sale</h2><p>Add products by typing their item code</p></div>
              </div>
              <span className="line-count">{rows.length} {rows.length === 1 ? 'line' : 'lines'}</span>
            </div>
            <div className="table-scroll">
              <table className="data-table sale-table">
                <thead>
                  <tr>
                    <th>ITEM CODE</th>
                    <th>ITEM</th>
                    <th>QTY <span className="th-unit">(AVAILABLE)</span></th>
                    <th>SELLING PRICE</th>
                    <th>SOLD BY</th>
                    <th className="align-right">TOTAL</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const item = getStockItem(row.itemCode)
                    const quantity = Number(row.quantity)
                    const price = Number(row.sellingPrice)
                    const rowTotal = Number.isFinite(quantity * price) ? quantity * price : 0
                    const rowErrors = errors[row.id] ?? {}
                    return (
                      <tr key={row.id}>
                        <td>
                          <input
                            className={`table-input code-input ${rowErrors.itemCode ? 'input-error' : ''}`}
                            list="stock-item-codes"
                            value={row.itemCode}
                            onChange={(event) => {
                              const itemCode = event.target.value
                              updateRow(row.id, 'itemCode', itemCode)
                              if (normalizeItemCode(itemCode) !== normalizeItemCode(row.itemCode)) {
                                updateRow(row.id, 'quantity', '1')
                              }
                            }}
                            placeholder="e.g. sh001"
                            aria-label="Item code"
                            autoComplete="off"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                          />
                          {rowErrors.itemCode && <small className="field-error">{rowErrors.itemCode}</small>}
                        </td>
                        <td>
                          {item ? (
                            <div className="sale-item-name">
                              <strong>{item.name}</strong>
                              <span>{categoryNames.get(item.category.toLowerCase()) ?? item.category}</span>
                            </div>
                          ) : <span className="muted-cell">Enter a code</span>}
                        </td>
                        <td>
                          <div className="quantity-cell">
                            <input
                              className={`table-input quantity-input ${rowErrors.quantity ? 'input-error' : ''}`}
                              type="number"
                              min="1"
                              step="1"
                              value={row.quantity}
                              onChange={(event) => updateRow(row.id, 'quantity', event.target.value)}
                              onBlur={() => {
                                const quantity = Number(row.quantity)
                                if (!row.quantity.trim() || (Number.isFinite(quantity) && quantity < 1)) {
                                  updateRow(row.id, 'quantity', '1')
                                }
                              }}
                              aria-label="Quantity"
                            />
                            <span className="available-stock">{item ? `${getAvailableQuantity(item)} available` : '—'}</span>
                          </div>
                          {rowErrors.quantity && <small className="field-error">{rowErrors.quantity}</small>}
                        </td>
                        <td>
                          <div className="price-input-wrap">
                            <span>Rs</span>
                            <input
                              className={`table-input price-input ${rowErrors.sellingPrice ? 'input-error' : ''}`}
                              type="number"
                              min="0.01"
                              step="0.01"
                              value={row.sellingPrice}
                              onChange={(event) => updateRow(row.id, 'sellingPrice', event.target.value)}
                              placeholder="0.00"
                              aria-label="Selling price"
                            />
                          </div>
                          {rowErrors.sellingPrice && <small className="field-error">{rowErrors.sellingPrice}</small>}
                        </td>
                        <td>
                          <select
                            className={`table-select worker-select ${rowErrors.workerId ? 'input-error' : ''}`}
                            value={workers.some((worker) => worker.id === row.workerId) ? row.workerId : defaultWorkerId}
                            onChange={(event) => updateRow(row.id, 'workerId', event.target.value)}
                            aria-label="Worker who sold this item"
                          >
                            <option value="">Select</option>
                            {workers.map((worker) => <option key={worker.id} value={worker.id}>{worker.name}</option>)}
                          </select>
                          {rowErrors.workerId && <small className="field-error">{rowErrors.workerId}</small>}
                        </td>
                        <td className="row-total">{formatMoney(rowTotal)}</td>
                        <td>
                          <button
                            type="button"
                            className="icon-button remove-line-button"
                            aria-label="Remove item row"
                            disabled={rows.length === 1}
                            onClick={() => {
                              setRows((current) => current.filter((entry) => entry.id !== row.id))
                              setErrors((current) => {
                                const { [row.id]: _removed, ...remaining } = current
                                return remaining
                              })
                            }}
                          >
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14" /></svg>
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <datalist id="stock-item-codes">
              {stock.map((item) => (
                <option key={item.id} value={item.code}>{item.name} — {getAvailableQuantity(item)} available</option>
              ))}
            </datalist>
            <button type="button" className="button button-add-line" onClick={() => setRows((current) => [...current, createRow(defaultWorkerId)])}>
              <span>+</span> Add next item
            </button>
          </section>
        </div>

        <aside className="panel checkout-panel">
          <div className="checkout-icon">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6m-6 4h6m-6 4h3" /></svg>
          </div>
          <p className="eyebrow">BILL SUMMARY</p>
          <h2>Ready to checkout?</h2>
          <p className="checkout-copy">Review the total before generating a customer bill.</p>
          <div className="checkout-separator" />
          <div className="summary-row"><span>Items</span><strong>{rows.reduce((sum, row) => sum + (Number.isInteger(Number(row.quantity)) ? Number(row.quantity) : 0), 0)} units</strong></div>
          <div className="summary-row total-summary"><span>Grand total</span><strong>{formatMoney(grandTotal)}</strong></div>
          <fieldset className="payment-method-selector">
            <legend>Payment Method</legend>
            <div className="payment-method-options">
              {(['cash', 'card'] as const).map((method) => (
                <label
                  key={method}
                  className={`payment-method-option ${paymentMethod === method ? 'active' : ''}`}
                >
                  <input
                    className="sr-only"
                    type="radio"
                    name="payment-method"
                    value={method}
                    checked={paymentMethod === method}
                    onChange={() => setPaymentMethod(method)}
                  />
                  <span className="payment-method-check" aria-hidden="true">✓</span>
                  <span className="payment-method-option-text">
                    <strong>{method === 'cash' ? 'Cash' : 'Card'}</strong>
                    <small>{method === 'cash' ? 'Cash payment' : 'Bank card payment'}</small>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {paymentMethod === 'card' && (
            <p className="card-commission-estimate">
              Card Payment • {cardCommissionRate}% bank commission: {formatMoney(
                Math.round((grandTotal * cardCommissionRate / 100 + Number.EPSILON) * 100) / 100,
              )}
            </p>
          )}
          <button type="submit" className="button button-primary generate-button" disabled={workers.length === 0 || stock.length === 0 || savingBill || completedBill !== null}>
            {savingBill ? 'Saving bill...' : editingBill ? 'Save Changes' : 'Complete Bill'} <span>→</span>
          </button>
          <div className="secure-note">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3" /></svg>
            Stock is deducted automatically
          </div>
        </aside>
      </form>

      <section className="panel sales-history-panel" aria-labelledby="sales-history-title">
        <div className="sales-history-header">
          <div>
            <p className="eyebrow">RECENT CHECKOUTS</p>
            <h2 id="sales-history-title">Daily Sales History <span>(Last 10 Days)</span></h2>
            <p>Review receipts and download a formatted report for the selected day.</p>
          </div>
          <button
            type="button"
            className="button button-primary sales-history-download"
            onClick={handleDownloadSalesPdf}
          >
            Download Sales PDF
          </button>
        </div>
        {reportError && <p className="form-error" role="alert">{reportError}</p>}

        <div className="history-date-selector" role="tablist" aria-label="Sales history date">
          {historyDays.map((day) => (
            <button
              key={day.key}
              type="button"
              role="tab"
              aria-selected={selectedDate === day.key}
              className={`history-date-tab ${selectedDate === day.key ? 'active' : ''}`}
              onClick={() => setSelectedDate(day.key)}
            >
              <span>{day.label}</span>
              <small>{day.bills.length} {day.bills.length === 1 ? 'bill' : 'bills'}</small>
            </button>
          ))}
        </div>

        <div className="sales-history-summary">
          <span>{selectedHistoryDay.label}</span>
          <span>{selectedDayBills.length} {selectedDayBills.length === 1 ? 'bill' : 'bills'} · {selectedDayGarments} garments sold</span>
        </div>

        <div className="table-scroll">
          <table className="data-table sales-history-table">
            <thead>
              <tr>
                <th>BILL NO.</th>
                <th>PAYMENT</th>
                <th>TIME</th>
                <th>CUSTOMER</th>
                <th>ITEMS &amp; WORKER</th>
                <th className="align-right">BILL TOTAL</th>
                <th>ACTION</th>
              </tr>
            </thead>
            <tbody>
              {selectedDayBills.map((bill) => (
                <tr key={bill.billNumber}>
                  <td><span className="history-bill-number">{bill.billNumber}</span></td>
                  <td>
                    <span className={`payment-method-badge ${bill.paymentMethod === 'card' ? 'card' : 'cash'}`}>
                      {bill.paymentMethod.toUpperCase()}
                    </span>
                  </td>
                  <td className="history-time">{formatBillTime(bill.createdAt)}</td>
                  <td className="history-customer">{bill.customerName || 'Walk-in Customer'}</td>
                  <td>
                    <div className="history-items">
                      {bill.items.map((item, index) => (
                        <div className="history-item-row" key={`${bill.billNumber}-${item.code}-${index}`}>
                          <span className="history-item-code">{item.code}</span>
                          <span className="history-item-details">
                            <strong>{item.name} × {item.quantity}</strong>
                            <small>{formatMoney(item.sellingPrice)} each · Sold by {item.workerName}</small>
                          </span>
                        </div>
                      ))}
                    </div>
                  </td>
                  <td className="history-bill-total">{formatMoney(bill.grandTotal)}</td>
                  <td>
                    <div className="sales-history-row-actions">
                      <button
                        type="button"
                        className="button button-history-receipt"
                        aria-label={`View bill ${bill.billNumber}`}
                        onClick={() => setReceipt(bill)}
                      >
                        View Bill
                      </button>
                      <button
                        type="button"
                        className="button button-history-receipt"
                        aria-label={`Download Bill PDF for ${bill.billNumber}`}
                        onClick={() => handleDownloadBillPdf(bill)}
                      >
                        Download Bill PDF
                      </button>
                      <button
                        type="button"
                        className="button button-history-receipt button-history-whatsapp"
                        aria-label={`Send ${bill.billNumber} via WhatsApp`}
                        onClick={() => openWhatsAppBill(bill, shopName, bill.customerPhone ?? '')}
                      >
                        WhatsApp
                      </button>
                      <button
                        type="button"
                        className="button button-history-receipt button-history-sms"
                        aria-label={`Send ${bill.billNumber} via SMS`}
                        onClick={() => openSmsBill(bill, shopName, bill.customerPhone ?? '')}
                      >
                        SMS
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {selectedDayBills.length === 0 && (
                <tr>
                  <td className="history-empty" colSpan={7}>No sales recorded for this day.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {receipt && (
        <BillReceipt
          bill={receipt}
          shopName={shopName}
          ownerName={ownerName}
          shopPhoneNumber={shopPhoneNumber}
          title="Bill receipt"
          description="Review this completed customer bill."
          onClose={() => {
            setReceipt(null)
          }}
        />
      )}

      {completedBill && (
        <div className="completed-bill-backdrop" role="presentation">
          <section
            className="completed-bill-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="completed-bill-title"
          >
            <header className="completed-bill-header">
              <div className="completed-bill-header-main">
                <span className="completed-bill-check" aria-hidden="true">✓</span>
                <div className="completed-bill-heading">
                  <h2 id="completed-bill-title">Bill Receipt</h2>
                  <span className="completed-bill-number">{completedBill.billNumber}</span>
                </div>
              </div>
              <button
                type="button"
                className="completed-bill-close"
                aria-label="Close bill receipt"
                onClick={closeCompletedReceipt}
              >
                ×
              </button>
            </header>

            <div className="completed-bill-scroll">
              <article className="completed-bill-paper">
                <div className="completed-bill-shop">
                  <h3>{shopName}</h3>
                  <p>Owner: {ownerName}</p>
                  <p>Shop Phone: {shopPhoneNumber}</p>
                </div>

                <div className="completed-bill-meta">
                  <div><span>Bill Number</span><strong>{completedBill.billNumber}</strong></div>
                  <div>
                    <span>Date &amp; Time</span>
                    <strong>
                      {completedBillDate && Number.isFinite(completedBillDate.getTime())
                        ? completedBillDate.toLocaleString('en-LK')
                        : completedBill.createdAt}
                    </strong>
                  </div>
                  {completedBillWorkerNames.length > 0 && (
                    <div>
                      <span>Served By</span>
                      <strong>{completedBillWorkerNames.join(', ')}</strong>
                    </div>
                  )}
                  <div>
                    <span>Payment Method</span>
                    <strong>
                      <span className={`completed-payment-badge ${completedBill.paymentMethod}`}>
                        {completedBill.paymentMethod.toUpperCase()}
                      </span>
                    </strong>
                  </div>
                </div>

                <table className="completed-receipt-table">
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Item</th>
                      <th>Qty</th>
                      <th>Unit Price</th>
                      <th>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {completedBill.items.map((item, index) => (
                      <tr key={`${item.code}-${index}`}>
                        <td>{item.code}</td>
                        <td>{item.name}</td>
                        <td>{item.quantity}</td>
                        <td>{formatMoney(item.sellingPrice)}</td>
                        <td>{formatMoney(item.rowTotal)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                <div className="completed-receipt-grand-total">
                  <span>Grand Total (LKR)</span>
                  <strong>{formatMoney(completedBill.grandTotal)}</strong>
                </div>
                <p className="completed-receipt-thanks">Thank you for shopping with us!</p>
              </article>
            </div>

            <footer className="completed-bill-footer">
              <label className="completed-bill-phone">
                Customer Mobile Number
                <input
                  type="tel"
                  autoComplete="tel"
                  maxLength={30}
                  placeholder="e.g. 077 123 4567"
                  value={completedCustomerPhone}
                  onChange={(event) => setCompletedCustomerPhone(event.target.value)}
                />
              </label>
              {reportError && <p className="form-error" role="alert">{reportError}</p>}
              <div className="completed-bill-actions">
                <button
                  type="button"
                  className="button completed-action-sms"
                  onClick={() => openSmsBill(completedBill, shopName, completedCustomerPhone)}
                >
                  Send via SMS
                </button>
                <button
                  type="button"
                  className="button completed-action-whatsapp"
                  onClick={() => openWhatsAppBill(completedBill, shopName, completedCustomerPhone)}
                >
                  Send via WhatsApp
                </button>
                <button
                  type="button"
                  className="button completed-action-pdf"
                  onClick={() => handleDownloadBillPdf(completedBill)}
                >
                  Download PDF
                </button>
                <button
                  type="button"
                  className="button completed-action-edit"
                  onClick={() => startEditingBill(completedBill)}
                >
                  Edit Bill
                </button>
                <button
                  type="button"
                  className="button completed-action-done"
                  onClick={closeCompletedReceipt}
                >
                  Done
                </button>
              </div>
            </footer>
          </section>
        </div>
      )}
    </div>
  )
}
