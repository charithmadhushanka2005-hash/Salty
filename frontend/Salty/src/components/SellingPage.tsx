import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import BillReceipt from './BillReceipt'
import type {
  Bill,
  PaymentMethod,
  ReceiptSettings,
  ReturnLookupResponse,
  ShopCategory,
  ShopSubscription,
  StockItem,
  Worker,
} from '../types'
import * as api from '../api'
import { openSmsBill, openWhatsAppBill } from '../utils/billMessaging'
import { compareItemCodesNaturally, normalizeItemCode } from '../utils/itemCode'
import { hasFeature } from '../utils/planAccess'
import { loadDevicePrinterSettings } from '../utils/printerSettings'
import { playScanErrorBuzz, playScanSuccessBeep } from '../utils/scanSound'
import { printThermalBill } from '../utils/thermalBillPrint'
import { normalizeScannedCode, useBarcodeScanner } from '../utils/useBarcodeScanner'
import type { UpgradePromptContext } from './UpgradeModal'

interface SellingPageProps {
  shopId: number
  shopName: string
  brandLogoDataUrl: string | null
  ownerName: string
  shopPhoneNumber: string
  cardCommissionRate: number
  receiptSettings?: ReceiptSettings | null
  categories: ShopCategory[]
  stock: StockItem[]
  workers: Worker[]
  bills: Bill[]
  subscription?: ShopSubscription | null
  isReadOnly?: boolean
  isUpgradeModalOpen?: boolean
  onOpenUpgrade: (prompt: UpgradePromptContext) => void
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

interface ReturnCartRow {
  id: string
  itemCode: string
  itemName: string
  quantity: number
  unitPrice: number
  lineTotal: number
}

interface ExchangeNewCartRow {
  id: string
  stockItemId: string
  itemCode: string
  itemName: string
  quantity: number
  sellingPrice: number
  rowTotal: number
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

const PRIOR_YEAR_BADGE_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '2px 8px',
  borderRadius: '999px',
  fontSize: '0.72rem',
  fontWeight: 600,
  letterSpacing: '0.02em',
  backgroundColor: 'rgba(255, 176, 0, 0.14)',
  color: '#FFB000',
  border: '1px solid rgba(255, 176, 0, 0.38)',
  whiteSpace: 'nowrap',
}

function getPriorSriLankaBillYear(createdAt: string, currentSLYear: number): number | null {
  const billYear = api.getBillSriLankaYear(createdAt)
  return billYear !== null && billYear < currentSLYear ? billYear : null
}

function formatBillTime(value: string) {
  return new Date(value).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: api.SRI_LANKA_TIME_ZONE,
  })
}

function createHistoryDays(todayKey: string, bills: Bill[]): HistoryDay[] {
  const [year, month, day] = todayKey.split('-').map(Number)
  const days: HistoryDay[] = Array.from({ length: 11 }, (_, offset) => {
    const date = api.sriLankaMidnight(year, month, day - offset)
    const key = api.getSriLankaDateKey(date)
    const shortDate = date.toLocaleDateString('en-LK', {
      month: 'short',
      day: 'numeric',
      timeZone: api.SRI_LANKA_TIME_ZONE,
    })
    const label = offset === 0
      ? `Today (${shortDate})`
      : offset === 1
        ? `Yesterday (${shortDate})`
        : date.toLocaleDateString('en-LK', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          timeZone: api.SRI_LANKA_TIME_ZONE,
        })
    return { key, label, bills: [] }
  })
  const daysByKey = new Map(days.map((entry) => [entry.key, entry]))

  for (const bill of bills) {
    const date = new Date(bill.createdAt)
    if (!Number.isFinite(date.getTime())) continue
    daysByKey.get(api.getSriLankaDateKey(date))?.bills.push(bill)
  }

  for (const entry of days) {
    entry.bills.sort((first, second) =>
      new Date(second.createdAt).getTime() - new Date(first.createdAt).getTime(),
    )
  }
  return days
}

export default function SellingPage({
  shopId,
  shopName,
  brandLogoDataUrl,
  ownerName,
  shopPhoneNumber,
  cardCommissionRate,
  receiptSettings,
  categories,
  stock,
  workers,
  bills,
  subscription = null,
  isReadOnly = false,
  isUpgradeModalOpen = false,
  onOpenUpgrade,
  onRefresh,
}: SellingPageProps) {
  const returnsExchangeAllowed = hasFeature(subscription, 'returns_exchange')
  const openReturnsUpgrade = () => onOpenUpgrade({
    title: 'Returns & Exchange requires Medium Scale',
    description: 'The 10-day Returns & Exchange workflow is available on Medium Scale and Large Scale plans. Past bills and returns remain readable.',
    requiredPlan: 'medium',
  })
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
  const [printWarning, setPrintWarning] = useState('')
  const [scanToast, setScanToast] = useState<{ tone: 'success' | 'error' | 'warn'; text: string } | null>(null)
  const [savingBill, setSavingBill] = useState(false)
  const [todayKey, setTodayKey] = useState(() => api.getSriLankaDateKey())
  const [selectedDate, setSelectedDate] = useState(() => api.getSriLankaDateKey())
  const previousToday = useRef<string | null>(null)
  const lastAutoPrintedBillIdRef = useRef<number | null>(null)
  const currentSLYear = Number(todayKey.slice(0, 4)) || api.getCurrentSriLankaYear()

  // 10-Day Returns / Exchange state
  const [billIdDigits, setBillIdDigits] = useState('')
  const [lookingUpBill, setLookingUpBill] = useState(false)
  const [exchangeLookupError, setExchangeLookupError] = useState('')
  const [exchangeLookup, setExchangeLookup] = useState<ReturnLookupResponse | null>(null)

  const [returnCodeInput, setReturnCodeInput] = useState('')
  const [returnQtyInput, setReturnQtyInput] = useState('1')
  const [returnItemError, setReturnItemError] = useState('')
  const [returnCart, setReturnCart] = useState<ReturnCartRow[]>([])

  const [newCodeInput, setNewCodeInput] = useState('')
  const [newQtyInput, setNewQtyInput] = useState('1')
  const [newPriceInput, setNewPriceInput] = useState('')
  const [newItemError, setNewItemError] = useState('')
  const [exchangeNewCart, setExchangeNewCart] = useState<ExchangeNewCartRow[]>([])

  const [exchangePaymentMethod, setExchangePaymentMethod] = useState<PaymentMethod>('cash')
  const [exchangeWorkerState, setExchangeWorkerId] = useState(initialWorker)
  const exchangeWorkerId = workers.some((worker) => worker.id === exchangeWorkerState)
    ? exchangeWorkerState
    : defaultWorkerId
  const [exchangeCustomerPhone, setExchangeCustomerPhone] = useState('')
  const [exchangeSubmitError, setExchangeSubmitError] = useState('')
  const [savingExchange, setSavingExchange] = useState(false)

  const sortedStock = useMemo(
    () => [...stock].sort((first, second) => compareItemCodesNaturally(first.code, second.code)),
    [stock],
  )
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
  const historyDays = useMemo(
    () => createHistoryDays(todayKey, bills),
    [bills, todayKey],
  )
  const selectedHistoryDay = historyDays.find((day) => day.key === selectedDate) ?? historyDays[0]
  const selectedDayBills = selectedHistoryDay.bills
  const selectedDayGarments = useMemo(
    () => selectedDayBills.reduce(
      (total, bill) =>
        total +
        bill.items.reduce((billTotal, item) => billTotal + item.quantity, 0) -
        (bill.returned_items ?? []).reduce((retTotal, ret) => retTotal + ret.quantity, 0),
      0,
    ),
    [selectedDayBills],
  )

  const triggerThermalPrint = useCallback((
    bill: Bill,
    options: { markCompletedPrinted?: boolean; isAutoPrint?: boolean } = {},
  ) => {
    const handlePrintError = (error: unknown) => {
      const message = error instanceof Error
        ? error.message
        : 'Could not print the thermal bill. Check your printer settings.'
      if (options.isAutoPrint) {
        setPrintWarning(`Bill saved, but auto-print failed: ${message}`)
      } else {
        setReportError(message)
        setPrintWarning(message)
      }
    }

    try {
      const deviceSettings = loadDevicePrinterSettings(shopId)
      if (options.isAutoPrint && !deviceSettings.receiptPrinter.autoPrintOnDone) {
        return
      }
      if (options.markCompletedPrinted) {
        lastAutoPrintedBillIdRef.current = bill.id
      }
      void printThermalBill({
        bill,
        shopName,
        receiptSettings,
        deviceSettings,
      })
        .then(() => {
          setReportError('')
          if (!options.isAutoPrint) {
            setPrintWarning('')
          }
        })
        .catch(handlePrintError)
    } catch (error) {
      handlePrintError(error)
    }
  }, [receiptSettings, shopId, shopName])

  const closeCompletedReceipt = useCallback(() => {
    if (completedBill && lastAutoPrintedBillIdRef.current !== completedBill.id) {
      triggerThermalPrint(completedBill, { markCompletedPrinted: true, isAutoPrint: true })
    }
    setCompletedBill(null)
    setCompletedCustomerPhone('')
    setReportError('')
    setCustomerName('')
    setCustomerPhone('')
    setPaymentMethod('cash')
    setRows([createRow(defaultWorkerId)])
    setErrors({})
    setSubmitError('')
  }, [completedBill, defaultWorkerId, triggerThermalPrint])

  useEffect(() => {
    const refreshToday = () => {
      const nextToday = api.getSriLankaDateKey()
      setTodayKey((current) => current === nextToday ? current : nextToday)
    }
    const interval = window.setInterval(refreshToday, 60_000)
    window.addEventListener('focus', refreshToday)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('focus', refreshToday)
    }
  }, [])

  const resetExchangeState = useCallback(() => {
    setBillIdDigits('')
    setExchangeLookup(null)
    setExchangeLookupError('')
    setReturnCodeInput('')
    setReturnQtyInput('1')
    setReturnItemError('')
    setReturnCart([])
    setNewCodeInput('')
    setNewQtyInput('1')
    setNewPriceInput('')
    setNewItemError('')
    setExchangeNewCart([])
    setExchangePaymentMethod('cash')
    setExchangeCustomerPhone('')
    setExchangeSubmitError('')
  }, [])

  const isExchangeModalOpen = exchangeLookup !== null
  const hasAnyModalOpen = Boolean(completedBill || isExchangeModalOpen || receipt)

  useEffect(() => {
    if (!hasAnyModalOpen) return

    const bodyOverflow = document.body.style.overflow
    const documentOverflow = document.documentElement.style.overflow
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (completedBill) {
        closeCompletedReceipt()
      } else if (isExchangeModalOpen) {
        resetExchangeState()
      } else if (receipt) {
        setReceipt(null)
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
  }, [hasAnyModalOpen, completedBill, isExchangeModalOpen, receipt, closeCompletedReceipt, resetExchangeState])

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
    if (isReadOnly) return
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

  const exchangeReturnCredit = useMemo(
    () => Math.round((returnCart.reduce((sum, row) => sum + row.lineTotal, 0) + Number.EPSILON) * 100) / 100,
    [returnCart],
  )
  const exchangeNewItemsTotal = useMemo(
    () => Math.round((exchangeNewCart.reduce((sum, row) => sum + row.rowTotal, 0) + Number.EPSILON) * 100) / 100,
    [exchangeNewCart],
  )
  const exchangeExtraToPay = useMemo(
    () => Math.round((Math.max(0, exchangeNewItemsTotal - exchangeReturnCredit) + Number.EPSILON) * 100) / 100,
    [exchangeNewItemsTotal, exchangeReturnCredit],
  )
  const exchangeUnusedCredit = useMemo(
    () => Math.round((Math.max(0, exchangeReturnCredit - exchangeNewItemsTotal) + Number.EPSILON) * 100) / 100,
    [exchangeNewItemsTotal, exchangeReturnCredit],
  )
  const exchangeCardCommissionEstimate = useMemo(
    () => exchangeExtraToPay > 0 && exchangePaymentMethod === 'card'
      ? Math.round((exchangeExtraToPay * cardCommissionRate / 100 + Number.EPSILON) * 100) / 100
      : 0,
    [cardCommissionRate, exchangeExtraToPay, exchangePaymentMethod],
  )
  const returnedQtyByCode = useMemo(() => {
    const map = new Map<string, number>()
    for (const row of returnCart) {
      const code = normalizeItemCode(row.itemCode)
      map.set(code, (map.get(code) ?? 0) + row.quantity)
    }
    return map
  }, [returnCart])

  function getExchangeAvailableStock(item: StockItem) {
    const code = normalizeItemCode(item.code)
    const alreadyInNewCart = exchangeNewCart
      .filter((row) => normalizeItemCode(row.itemCode) === code)
      .reduce((sum, row) => sum + row.quantity, 0)
    return item.quantity + (returnedQtyByCode.get(code) ?? 0) - alreadyInNewCart
  }

  const showScanToast = useCallback((tone: 'success' | 'error' | 'warn', text: string) => {
    setScanToast({ tone, text })
  }, [])

  useEffect(() => {
    if (!scanToast) return
    const timer = window.setTimeout(() => setScanToast(null), 4000)
    return () => window.clearTimeout(timer)
  }, [scanToast])

  async function lookupBillByDigits(rawDigits: string, fromScan = false) {
    if (!returnsExchangeAllowed) {
      if (fromScan) {
        playScanErrorBuzz()
        showScanToast('warn', 'Returns & Exchange requires the Medium Scale plan.')
      } else {
        openReturnsUpgrade()
      }
      return
    }
    if (isReadOnly) {
      if (fromScan) {
        playScanErrorBuzz()
        showScanToast('warn', 'Read-only mode — renew your plan to process returns.')
      }
      return
    }
    const digits = rawDigits.replace(/\D/g, '')
    if (!digits) {
      setExchangeLookupError('Enter the numeric bill ID (e.g., 1005 or 10001).')
      setExchangeLookup(null)
      if (fromScan) {
        playScanErrorBuzz()
        showScanToast('error', 'Bill barcode not recognized.')
      }
      return
    }
    setLookingUpBill(true)
    setExchangeLookupError('')
    setReturnItemError('')
    setExchangeSubmitError('')
    try {
      const result = await api.lookupBillForReturn(digits)
      setBillIdDigits(digits)
      setExchangeLookup(result)
      setReturnCart([])
      setExchangeNewCart([])
      setReturnCodeInput('')
      setReturnQtyInput('1')
      setNewCodeInput('')
      setNewQtyInput('1')
      setNewPriceInput('')
      setExchangeCustomerPhone(result.customer_phone ?? '')
      if (fromScan) {
        playScanSuccessBeep()
        showScanToast('success', `Loaded ${result.bill_number} for Return / Exchange`)
      }
    } catch (error) {
      setExchangeLookup(null)
      setReturnCart([])
      const msg = error instanceof Error ? error.message : 'Bill not found in 10-day history.'
      setExchangeLookupError(msg)
      if (fromScan) {
        playScanErrorBuzz()
        showScanToast('error', `Bill BILL-${digits} not found in 10-day history`)
      }
    } finally {
      setLookingUpBill(false)
    }
  }

  async function handleLookupOriginalBill() {
    await lookupBillByDigits(billIdDigits, false)
  }

  function addReturnCodeToCart(rawCode: string, qtyToAdd: number, fromScan = false): boolean {
    if (!exchangeLookup) {
      setReturnItemError('Find an eligible original bill first.')
      if (fromScan) {
        playScanErrorBuzz()
        showScanToast('error', 'Scan the bill barcode first to start a return')
      }
      return false
    }
    const normCode = normalizeItemCode(rawCode)
    if (!normCode) {
      setReturnItemError('Enter an item code from the original bill.')
      return false
    }
    if (!Number.isInteger(qtyToAdd) || qtyToAdd < 1) {
      setReturnItemError('Enter a whole quantity of at least 1.')
      return false
    }

    const matchingLines = exchangeLookup.items.filter(
      (item) => normalizeItemCode(item.item_code) === normCode,
    )
    if (matchingLines.length === 0) {
      const msg = `Item ${normCode.toUpperCase()} is not on ${exchangeLookup.bill_number}.`
      setReturnItemError(msg)
      if (fromScan) {
        playScanErrorBuzz()
        showScanToast('error', msg)
      }
      return false
    }
    const totalRemaining = matchingLines.reduce(
      (sum, item) => sum + item.remaining_returnable_qty,
      0,
    )
    const alreadyAdded = returnedQtyByCode.get(normCode) ?? 0
    if (alreadyAdded + qtyToAdd > totalRemaining) {
      const msg = `Max returnable quantity reached for ${normCode.toUpperCase()} (${totalRemaining} allowed).`
      setReturnItemError(msg)
      if (fromScan) {
        playScanErrorBuzz()
        showScanToast('error', msg)
      }
      return false
    }

    let remainingToAdd = qtyToAdd
    let alreadyConsumed = alreadyAdded
    const nextRows: ReturnCartRow[] = []
    for (const line of matchingLines) {
      if (remainingToAdd <= 0) break
      const skip = Math.min(alreadyConsumed, line.remaining_returnable_qty)
      alreadyConsumed -= skip
      const availableInLine = line.remaining_returnable_qty - skip
      if (availableInLine <= 0) continue
      const take = Math.min(availableInLine, remainingToAdd)
      nextRows.push({
        id: `${Date.now()}-${Math.random()}`,
        itemCode: normCode,
        itemName: line.item_name,
        quantity: take,
        unitPrice: line.sold_unit_price,
        lineTotal: Math.round((line.sold_unit_price * take + Number.EPSILON) * 100) / 100,
      })
      remainingToAdd -= take
    }

    setReturnCart((current) => {
      const merged = [...current]
      for (const added of nextRows) {
        const existingIndex = merged.findIndex(
          (row) => normalizeItemCode(row.itemCode) === added.itemCode && row.unitPrice === added.unitPrice,
        )
        if (existingIndex >= 0) {
          const existing = merged[existingIndex]
          const nextQty = existing.quantity + added.quantity
          merged[existingIndex] = {
            ...existing,
            quantity: nextQty,
            lineTotal: Math.round((existing.unitPrice * nextQty + Number.EPSILON) * 100) / 100,
          }
        } else {
          merged.push(added)
        }
      }
      return merged
    })
    setReturnCodeInput('')
    setReturnQtyInput('1')
    setReturnItemError('')
    setExchangeSubmitError('')
    if (fromScan) {
      playScanSuccessBeep()
      showScanToast('success', `Return added: ${normCode.toUpperCase()} — ${nextRows[0]?.itemName ?? ''}`)
    }
    return true
  }

  function handleAddReturnItem() {
    addReturnCodeToCart(returnCodeInput, Number(returnQtyInput), false)
  }

  function handleHardwareScan(rawScanned: string) {
    const code = normalizeScannedCode(rawScanned)
    if (!code) return
    const billBarcodeMatch = /^(?:BILL-|#)(\d+)$/i.exec(code)

    // Return / Exchange modal open: route bill barcode or return item code.
    if (exchangeLookup !== null) {
      if (billBarcodeMatch) {
        void lookupBillByDigits(billBarcodeMatch[1], true)
      } else {
        addReturnCodeToCart(code, 1, true)
      }
      return
    }

    // Active Selling screen: bill barcodes open 10-day return lookup; item codes add to cart.
    if (billBarcodeMatch) {
      void lookupBillByDigits(billBarcodeMatch[1], true)
      return
    }

    if (isReadOnly) {
      playScanErrorBuzz()
      showScanToast('warn', 'Read-only mode — renew your plan to add items.')
      return
    }

    const normCode = normalizeItemCode(code)
    const item = stockByCode.get(normCode)
    if (!item) {
      playScanErrorBuzz()
      showScanToast('error', `Item "${code}" not found`)
      return
    }

    const available = getAvailableQuantity(item)
    const existingQty = rows
      .filter((r) => normalizeItemCode(r.itemCode) === normCode)
      .reduce((sum, r) => {
        const q = Number(r.quantity)
        return sum + (Number.isInteger(q) && q > 0 ? q : 0)
      }, 0)

    if (item.quantity <= 0 || existingQty + 1 > available) {
      playScanErrorBuzz()
      showScanToast(
        'error',
        item.quantity <= 0
          ? `"${item.code.toUpperCase()}" is out of stock`
          : `Stock limit reached for "${item.code.toUpperCase()}"`,
      )
      return
    }

    setRows((current) => {
      const existingIdx = current.findIndex(
        (r) => normalizeItemCode(r.itemCode) === normCode,
      )
      if (existingIdx >= 0) {
        return current.map((r, idx) => {
          if (idx !== existingIdx) return r
          const q = Number(r.quantity)
          const nextQty = (Number.isInteger(q) && q > 0 ? q : 0) + 1
          return { ...r, quantity: String(nextQty) }
        })
      }
      const emptyIdx = current.findIndex((r) => !r.itemCode.trim())
      if (emptyIdx >= 0) {
        return current.map((r, idx) => (
          idx === emptyIdx ? { ...r, itemCode: item.code, quantity: '1' } : r
        ))
      }
      return [...current, { ...createRow(defaultWorkerId), itemCode: item.code, quantity: '1' }]
    })
    playScanSuccessBeep()
    showScanToast('success', `Added ${item.code.toUpperCase()} — ${item.name}`)
  }

  useBarcodeScanner({
    enabled: !completedBill && !receipt && !isUpgradeModalOpen && !savingBill && !savingExchange && !lookingUpBill,
    onScan: handleHardwareScan,
  })

  function handleAddExchangeNewItem() {
    const normCode = normalizeItemCode(newCodeInput)
    const item = stockByCode.get(normCode)
    if (!item) {
      setNewItemError('Enter a valid stock item code.')
      return
    }
    const qty = Number(newQtyInput)
    if (!Number.isInteger(qty) || qty < 1) {
      setNewItemError('Enter a whole quantity of at least 1.')
      return
    }
    const sellingPrice = Number(newPriceInput)
    if (!Number.isFinite(sellingPrice) || sellingPrice <= 0) {
      setNewItemError('Enter a selling price above 0.')
      return
    }
    const effectiveAvailable = getExchangeAvailableStock(item)
    if (qty > effectiveAvailable) {
      setNewItemError(`Insufficient stock for ${item.code}. Available: ${Math.max(0, effectiveAvailable)}.`)
      return
    }

    setExchangeNewCart((current) => {
      const existingIndex = current.findIndex(
        (row) => row.stockItemId === item.id && row.sellingPrice === sellingPrice,
      )
      if (existingIndex >= 0) {
        const updated = [...current]
        const existing = updated[existingIndex]
        const nextQty = existing.quantity + qty
        updated[existingIndex] = {
          ...existing,
          quantity: nextQty,
          rowTotal: Math.round((existing.sellingPrice * nextQty + Number.EPSILON) * 100) / 100,
        }
        return updated
      }
      return [
        ...current,
        {
          id: `${Date.now()}-${Math.random()}`,
          stockItemId: item.id,
          itemCode: normalizeItemCode(item.code),
          itemName: item.name,
          quantity: qty,
          sellingPrice,
          rowTotal: Math.round((sellingPrice * qty + Number.EPSILON) * 100) / 100,
        },
      ]
    })
    setNewCodeInput('')
    setNewQtyInput('1')
    setNewPriceInput('')
    setNewItemError('')
    setExchangeSubmitError('')
  }

  async function handleCompleteExchange() {
    if (!exchangeLookup) {
      setExchangeSubmitError('Find an eligible original bill first.')
      return
    }
    if (returnCart.length === 0) {
      setExchangeSubmitError('Add at least one returned item from the original bill.')
      return
    }
    if (exchangeNewCart.length === 0) {
      setExchangeSubmitError('Add at least one replacement item.')
      return
    }
    if (!workers.some((worker) => worker.id === exchangeWorkerId)) {
      setExchangeSubmitError('Select a worker to serve this exchange.')
      return
    }

    setSavingExchange(true)
    setExchangeSubmitError('')
    try {
      const bill = await api.createExchangeBill({
        original_bill_id: exchangeLookup.bill_id,
        returned_items: returnCart.map((row) => ({
          item_code: normalizeItemCode(row.itemCode),
          quantity: row.quantity,
        })),
        new_items: exchangeNewCart.map((row) => ({
          item_code: normalizeItemCode(row.itemCode),
          quantity: row.quantity,
          selling_price: row.sellingPrice,
          worker_id: exchangeWorkerId,
        })),
        payment_method: exchangeExtraToPay === 0 ? 'cash' : exchangePaymentMethod,
        customer_phone: exchangeCustomerPhone.trim(),
      })
      setCompletedBill(bill)
      setCompletedCustomerPhone(bill.customerPhone ?? '')
      resetExchangeState()
      try {
        await onRefresh()
      } catch (error) {
        setSubmitError(
          `Exchange bill saved, but the stock list could not be refreshed: ${error instanceof Error ? error.message : 'unknown error'}`,
        )
      }
    } catch (error) {
      setExchangeSubmitError(error instanceof Error ? error.message : 'Could not complete exchange bill.')
    } finally {
      setSavingExchange(false)
    }
  }

  function startEditingBill(bill: Bill) {
    if (bill.is_exchange || getPriorSriLankaBillYear(bill.createdAt, currentSLYear) !== null) return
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
            api.getSriLankaDateKey(createdAt) === selectedHistoryDay.key &&
            createdAt.getTime() <= generatedAt.getTime()
        })
        .sort((first, second) =>
          new Date(first.createdAt).getTime() - new Date(second.createdAt).getTime(),
        )
      const totalItems = snapshot.reduce(
        (total, bill) =>
          total +
          bill.items.reduce((billTotal, item) => billTotal + item.quantity, 0) -
          (bill.returned_items ?? []).reduce((retTotal, ret) => retTotal + ret.quantity, 0),
        0,
      )
      const totalRevenue = snapshot.reduce((total, bill) => total + bill.grandTotal, 0)
      const totalBankCommission = snapshot.reduce(
        (total, bill) => total + (bill.paymentMethod === 'card' ? bill.cardCommissionAmount : 0),
        0,
      )
      const totalBuyingCost = snapshot.reduce(
        (total, bill) =>
          total +
          bill.items.reduce(
            (billCost, item) => billCost + item.buyingPrice * item.quantity,
            0,
          ) -
          (bill.returned_items ?? []).reduce(
            (returnCost, ret) => returnCost + ret.buying_price * ret.quantity,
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
        brandLogoDataUrl,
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
            ) - (bill.returned_items ?? []).reduce(
              (total, ret) => total + ret.buying_price * ret.quantity,
              0,
            )
            const commission = bill.paymentMethod === 'card' ? bill.cardCommissionAmount : 0
            const paymentLabel = bill.is_exchange
              ? `EXCHANGE (${bill.grandTotal === 0 ? 'NO PAY' : bill.paymentMethod.toUpperCase()}${bill.original_bill_number ? ` · Ref: ${bill.original_bill_number}` : ''})`
              : bill.paymentMethod.toUpperCase()
            return {
              billNumber: bill.billNumber,
              paymentMethod: paymentLabel,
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

  const effectiveBillFooterText = receiptSettings?.effective_bill_footer_text ?? null
  const effectiveBillFooterAlign = receiptSettings?.bill_footer_align ?? 'center'

  async function handleDownloadBillPdf(bill: Bill) {
    try {
      const { downloadBillReceiptPdf } = await import('../utils/pdfExport')
      downloadBillReceiptPdf({
        shopName,
        brandLogoDataUrl,
        ownerName,
        shopPhoneNumber,
        bill,
        billFooterText: effectiveBillFooterText,
        billFooterAlign: effectiveBillFooterAlign,
      })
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
    <div className="page-content selling-page selling-redesign">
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
              <div className="section-icon selling-accent-icon">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20V8l8-5 8 5v12M8 20v-7h8v7M4 8l8 5 8-5" /></svg>
              </div>
              <div><h2>Sale details</h2><p>Customer and salesperson information</p></div>
            </div>
            <div className="sale-meta-grid">
              <label>
                <span className="sale-field-label">Customer name <span className="optional-label">OPTIONAL</span></span>
                <input
                  value={customerName}
                  onChange={(event) => setCustomerName(event.target.value)}
                  placeholder="Walk-in customer"
                />
              </label>
              <label>
                <span className="sale-field-label">Default salesperson</span>
                <select value={defaultWorkerId} onChange={(event) => changeDefaultWorker(event.target.value)} required>
                  <option value="">Select a worker</option>
                  {workers.map((worker) => <option key={worker.id} value={worker.id}>{worker.name}</option>)}
                </select>
              </label>
              <label>
                <span className="sale-field-label">Customer Mobile Number <span className="optional-label">OPTIONAL</span></span>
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
                <div><h2>Items in this sale</h2><p>Add products by typing or scanning their item code</p></div>
              </div>
              <div className="sale-items-badges">
                {exchangeLookup === null && !completedBill && !receipt && (
                  <span className="scanner-ready-pill" title="Bluetooth / USB HID scanner active">
                    <i className="scanner-ready-dot" aria-hidden="true" />
                    Scanner Ready
                  </span>
                )}
                <span className="line-count">{rows.length} {rows.length === 1 ? 'line' : 'lines'}</span>
              </div>
            </div>
            {scanToast && exchangeLookup === null && (
              <div className={`scan-toast is-${scanToast.tone}`} role="status" aria-live="polite">
                <span>{scanToast.text}</span>
                <button
                  type="button"
                  className="scan-toast-dismiss"
                  aria-label="Dismiss scan message"
                  onClick={() => setScanToast(null)}
                >
                  ×
                </button>
              </div>
            )}
            <div className="selling-item-card-list">
              {rows.map((row) => {
                const item = getStockItem(row.itemCode)
                const quantity = Number(row.quantity)
                const parsedQty = Number.isFinite(quantity) && quantity >= 1 ? Math.floor(quantity) : 1
                const price = Number(row.sellingPrice)
                const rowTotal = Number.isFinite(quantity * price) ? quantity * price : 0
                const rowErrors = errors[row.id] ?? {}
                const availQty = item ? getAvailableQuantity(item) : null
                const availTone = availQty === null ? '' : availQty <= 0 ? 'is-out' : availQty <= 3 ? 'is-low' : 'is-ok'
                return (
                  <article className="selling-item-card-row" key={row.id}>
                    <div className="selling-item-card-top">
                      <div className="selling-item-code-wrap">
                        <span className="selling-card-field-label">Item Code</span>
                        <input
                          className={`table-input selling-item-code-input ${rowErrors.itemCode ? 'input-error' : ''}`}
                          list="stock-item-codes"
                          value={row.itemCode}
                          onChange={(event) => {
                            const itemCode = event.target.value
                            updateRow(row.id, 'itemCode', itemCode)
                            if (normalizeItemCode(itemCode) !== normalizeItemCode(row.itemCode)) {
                              updateRow(row.id, 'quantity', '1')
                            }
                          }}
                          onKeyDown={(event) => {
                            if (event.key !== 'Enter') return
                            if (isReadOnly) {
                              event.preventDefault()
                              playScanErrorBuzz()
                              showScanToast('warn', 'Read-only mode — renew your plan to add items.')
                              return
                            }
                            event.preventDefault()
                            const scanned = normalizeScannedCode(row.itemCode)
                            if (!scanned) return
                            const matched = stockByCode.get(normalizeItemCode(scanned))
                            if (!matched) {
                              playScanErrorBuzz()
                              showScanToast('error', `Item "${scanned}" not found`)
                            } else if (getAvailableQuantity(matched) <= 0) {
                              playScanErrorBuzz()
                              showScanToast('error', `"${matched.code.toUpperCase()}" is out of stock`)
                            } else {
                              updateRow(row.id, 'itemCode', matched.code)
                              playScanSuccessBeep()
                              showScanToast('success', `Selected ${matched.code.toUpperCase()} — ${matched.name}`)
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
                      </div>

                      <div className="selling-item-info">
                        {item ? (
                          <>
                            <strong className="selling-item-title">{item.name}</strong>
                            <span className="selling-item-category">
                              {categoryNames.get(item.category.toLowerCase()) ?? item.category}
                            </span>
                          </>
                        ) : (
                          <span className="selling-item-placeholder">Enter an item code to load product</span>
                        )}
                      </div>

                      <div className="selling-item-total">
                        <span className="selling-card-field-label">Total</span>
                        <strong>{formatMoney(rowTotal)}</strong>
                      </div>
                    </div>

                    <div className="selling-item-card-controls">
                      <div className="selling-item-control selling-item-qty-group">
                        <span className="selling-card-field-label">Qty</span>
                        <div className="selling-qty-row">
                          <div className="selling-qty-stepper">
                            <button
                              type="button"
                              className="selling-qty-btn"
                              aria-label="Decrease quantity"
                              disabled={parsedQty <= 1}
                              onClick={() => updateRow(row.id, 'quantity', String(Math.max(1, parsedQty - 1)))}
                            >
                              −
                            </button>
                            <input
                              className={`table-input selling-qty-input ${rowErrors.quantity ? 'input-error' : ''}`}
                              type="number"
                              min="1"
                              step="1"
                              value={row.quantity}
                              onChange={(event) => updateRow(row.id, 'quantity', event.target.value)}
                              onBlur={() => {
                                const q = Number(row.quantity)
                                if (!row.quantity.trim() || (Number.isFinite(q) && q < 1)) {
                                  updateRow(row.id, 'quantity', '1')
                                }
                              }}
                              aria-label="Quantity"
                            />
                            <button
                              type="button"
                              className="selling-qty-btn"
                              aria-label="Increase quantity"
                              disabled={availQty !== null && parsedQty >= availQty}
                              onClick={() => updateRow(row.id, 'quantity', String(parsedQty + 1))}
                            >
                              +
                            </button>
                          </div>
                          {availQty !== null && (
                            <span className={`selling-avail-badge ${availTone}`}>
                              (Avail: {availQty})
                            </span>
                          )}
                        </div>
                        {rowErrors.quantity && <small className="field-error">{rowErrors.quantity}</small>}
                      </div>

                      <div className="selling-item-control selling-item-price-group">
                        <span className="selling-card-field-label">Selling Price</span>
                        <div className="selling-price-wrap">
                          <span className="selling-price-prefix">LKR</span>
                          <input
                            className={`table-input selling-price-input ${rowErrors.sellingPrice ? 'input-error' : ''}`}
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
                      </div>

                      <div className="selling-item-control selling-item-worker-group">
                        <span className="selling-card-field-label">Sold By</span>
                        <select
                          className={`table-select selling-worker-select ${rowErrors.workerId ? 'input-error' : ''}`}
                          value={workers.some((worker) => worker.id === row.workerId) ? row.workerId : defaultWorkerId}
                          onChange={(event) => updateRow(row.id, 'workerId', event.target.value)}
                          aria-label="Worker who sold this item"
                        >
                          <option value="">Select</option>
                          {workers.map((worker) => <option key={worker.id} value={worker.id}>{worker.name}</option>)}
                        </select>
                        {rowErrors.workerId && <small className="field-error">{rowErrors.workerId}</small>}
                      </div>

                      <div className="selling-item-remove-wrap">
                        <button
                          type="button"
                          className="selling-item-remove-btn"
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
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14M10 11v5m4-5v5" />
                          </svg>
                          Remove
                        </button>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
            <datalist id="stock-item-codes">
              {sortedStock.map((item) => (
                <option key={item.id} value={item.code}>{item.name} — {getAvailableQuantity(item)} available</option>
              ))}
            </datalist>
            <button type="button" className="button button-add-line" onClick={() => setRows((current) => [...current, createRow(defaultWorkerId)])}>
              <span>+</span> Add next item
            </button>
          </section>

          <section
            className={`panel exchange-lookup-card ${!returnsExchangeAllowed ? 'sub-locked-card' : ''}`}
            aria-labelledby="exchange-section-title"
          >
            <div className="exchange-lookup-header">
              <div className="section-title">
                <div className="section-icon exchange-lookup-icon">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 1l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3" /></svg>
                </div>
                <div>
                  <h2 id="exchange-section-title">Returns / Exchange (10-Day Policy)</h2>
                  <p>
                    {returnsExchangeAllowed
                      ? 'Enter a bill number from the last 10 days to open the return & exchange window.'
                      : 'Upgrade to Medium Scale to process 10-day returns and exchanges. Past returns remain readable.'}
                  </p>
                </div>
              </div>
              {returnsExchangeAllowed ? (
                <span className="exchange-lookup-policy-pill">10-Day Policy</span>
              ) : (
                <button
                  type="button"
                  className="sub-feature-lock-badge"
                  onClick={openReturnsUpgrade}
                >
                  🔒 Medium Plan
                </button>
              )}
            </div>

            {returnsExchangeAllowed ? (
              <>
                <div className="exchange-lookup-form-row">
                  <div className="exchange-lookup-prefix-wrap">
                    <span className="exchange-lookup-prefix">BILL-</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      className="exchange-lookup-input"
                      placeholder="e.g. 1005 or 10001"
                      aria-label="Original bill number digits"
                      disabled={isReadOnly}
                      value={billIdDigits}
                      onChange={(event) => {
                        const raw = event.target.value.replace(/^bill-/i, '')
                        setBillIdDigits(raw.replace(/\D/g, ''))
                        setExchangeLookupError('')
                      }}
                      onPaste={(event) => {
                        event.preventDefault()
                        const pasted = event.clipboardData.getData('text').trim().replace(/^bill-/i, '')
                        setBillIdDigits(pasted.replace(/\D/g, ''))
                        setExchangeLookupError('')
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          void handleLookupOriginalBill()
                        }
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className="button exchange-lookup-find-btn"
                    disabled={lookingUpBill || isReadOnly}
                    onClick={() => void handleLookupOriginalBill()}
                  >
                    {lookingUpBill ? 'Finding...' : 'Find Bill'}
                  </button>
                </div>
                {exchangeLookupError && (
                  <p className="exchange-lookup-error" role="alert">{exchangeLookupError}</p>
                )}
              </>
            ) : (
              <div className="sub-locked-panel-row">
                <span>10-day returns &amp; exchanges are unlocked on the Medium Scale plan.</span>
                <button
                  type="button"
                  className="sub-upgrade-inline-btn"
                  onClick={openReturnsUpgrade}
                >
                  Unlock Returns / Exchange
                </button>
              </div>
            )}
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
          <button type="submit" className="button button-primary generate-button" disabled={isReadOnly || workers.length === 0 || stock.length === 0 || savingBill || completedBill !== null}>
            {isReadOnly ? 'Read-Only Mode' : savingBill ? 'Saving bill...' : editingBill ? 'Save Changes' : 'Complete Bill'} <span>→</span>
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

        {printWarning && (
          <div className="print-warning-toast" role="alert">
            <span>{printWarning}</span>
            <button
              type="button"
              className="print-warning-dismiss"
              aria-label="Dismiss print warning"
              onClick={() => setPrintWarning('')}
            >
              ×
            </button>
          </div>
        )}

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
              {selectedDayBills.map((bill) => {
                const priorBillYear = getPriorSriLankaBillYear(bill.createdAt, currentSLYear)
                return (
                <tr key={bill.billNumber}>
                  <td><span className="history-bill-number">{bill.billNumber}</span></td>
                  <td>
                    <div className="badge-stack">
                      {priorBillYear !== null && (
                        <span className="prior-year-return-badge" style={PRIOR_YEAR_BADGE_STYLE}>
                          {priorBillYear} • Return Only
                        </span>
                      )}
                      {bill.is_exchange && (
                        <span className="exchange-badge">
                          EXCHANGE{bill.original_bill_number ? ` · Ref: ${bill.original_bill_number}` : ''}
                        </span>
                      )}
                      <span className={`payment-method-badge ${bill.is_exchange && bill.grandTotal === 0 ? 'nopay' : bill.paymentMethod === 'card' ? 'card' : 'cash'}`}>
                        {bill.is_exchange && bill.grandTotal === 0 ? 'NO PAY' : bill.paymentMethod.toUpperCase()}
                      </span>
                    </div>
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
                        className="button button-history-receipt button-print-bill"
                        aria-label={`Print bill ${bill.billNumber}`}
                        onClick={() => triggerThermalPrint(bill)}
                      >
                        Print Bill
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
                        onClick={() => openWhatsAppBill(bill, shopName, bill.customerPhone ?? '', effectiveBillFooterText)}
                      >
                        WhatsApp
                      </button>
                      <button
                        type="button"
                        className="button button-history-receipt button-history-sms"
                        aria-label={`Send ${bill.billNumber} via SMS`}
                        onClick={() => openSmsBill(bill, shopName, bill.customerPhone ?? '', effectiveBillFooterText)}
                      >
                        SMS
                      </button>
                    </div>
                  </td>
                </tr>
                )
              })}
              {selectedDayBills.length === 0 && (
                <tr>
                  <td className="history-empty" colSpan={7}>No sales recorded for this day.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {exchangeLookup && (
        <div
          className="exchange-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !savingExchange) resetExchangeState()
          }}
        >
          <section
            className="exchange-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="exchange-modal-title"
          >
            <header className="exchange-modal-header">
              <div className="exchange-modal-heading">
                <div className="exchange-modal-title-row">
                  <h2 id="exchange-modal-title">Return / Exchange</h2>
                  <span className="exchange-modal-bill-badge">{exchangeLookup.bill_number}</span>
                  <span className="scanner-ready-pill" title="Scan a bill barcode or return item code">
                    <i className="scanner-ready-dot" aria-hidden="true" />
                    Scanner Ready (Scan Bill or Item)
                  </span>
                  <span className="exchange-modal-eligible-badge">
                    {exchangeLookup.days_ago === 0 ? 'Today' : `${exchangeLookup.days_ago} days ago`} (Eligible)
                  </span>
                  {(() => {
                    const lookupPriorYear = getPriorSriLankaBillYear(
                      exchangeLookup.created_at,
                      currentSLYear,
                    )
                    return lookupPriorYear !== null ? (
                      <span className="prior-year-return-badge" style={PRIOR_YEAR_BADGE_STYLE}>
                        {lookupPriorYear} • Return Only
                      </span>
                    ) : null
                  })()}
                </div>
                <p className="exchange-modal-subtitle">
                  Original bill date:{' '}
                  {new Date(exchangeLookup.created_at).toLocaleString('en-LK', {
                    timeZone: api.SRI_LANKA_TIME_ZONE,
                  })}
                  {exchangeLookup.customer_phone ? ` · Customer: ${exchangeLookup.customer_phone}` : ''}
                </p>
              </div>
              <button
                type="button"
                className="exchange-modal-close"
                aria-label="Close return and exchange modal"
                disabled={savingExchange}
                onClick={resetExchangeState}
              >
                ×
              </button>
            </header>

            <div className="exchange-modal-body">
              {scanToast && (
                <div className={`scan-toast is-${scanToast.tone}`} role="status" aria-live="polite">
                  <span>{scanToast.text}</span>
                  <button
                    type="button"
                    className="scan-toast-dismiss"
                    aria-label="Dismiss scan message"
                    onClick={() => setScanToast(null)}
                  >
                    ×
                  </button>
                </div>
              )}
              {/* Step 1: Original Bill Items */}
              <div className="exchange-modal-section">
                <h3 className="exchange-modal-section-title">1. Items on {exchangeLookup.bill_number}</h3>
                <div className="table-scroll">
                  <table className="data-table exchange-modal-table">
                    <thead>
                      <tr>
                        <th>CODE</th>
                        <th>ITEM</th>
                        <th className="align-right">SOLD PRICE</th>
                        <th className="align-right">RETURNED</th>
                        <th className="align-right">REMAINING</th>
                        <th className="align-right">ACTION</th>
                      </tr>
                    </thead>
                    <tbody>
                      {exchangeLookup.items.map((item, index) => {
                        const addedQty = returnedQtyByCode.get(normalizeItemCode(item.item_code)) ?? 0
                        const selectable = item.remaining_returnable_qty > 0
                        return (
                          <tr key={`${item.item_code}-${index}`}>
                            <td><span className="item-code">{item.item_code}</span></td>
                            <td>{item.item_name}</td>
                            <td className="align-right">{formatMoney(item.sold_unit_price)}</td>
                            <td className="align-right">{item.already_returned_qty}</td>
                            <td className="align-right">
                              <strong>{item.remaining_returnable_qty}</strong>
                              {addedQty > 0 && <small className="exchange-modal-selected-tag"> ({addedQty} selected)</small>}
                            </td>
                            <td className="align-right">
                              <button
                                type="button"
                                className="exchange-modal-select-btn"
                                disabled={!selectable}
                                onClick={() => {
                                  setReturnCodeInput(item.item_code)
                                  setReturnQtyInput('1')
                                  setReturnItemError('')
                                }}
                              >
                                Select
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Step 2: Returned Items */}
              <div className="exchange-modal-section">
                <h3 className="exchange-modal-section-title">2. Returned Items</h3>
                <div className="exchange-modal-add-row">
                  <input
                    className="exchange-modal-input exchange-modal-code-input"
                    placeholder="Item code"
                    aria-label="Returned item code"
                    value={returnCodeInput}
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(event) => {
                      const nextCode = event.target.value
                      setReturnCodeInput(nextCode)
                      if (normalizeItemCode(nextCode) !== normalizeItemCode(returnCodeInput)) {
                        setReturnQtyInput('1')
                      }
                      setReturnItemError('')
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        handleAddReturnItem()
                      }
                    }}
                  />
                  <input
                    className="exchange-modal-input exchange-modal-qty-input"
                    type="number"
                    min="1"
                    step="1"
                    aria-label="Return quantity"
                    value={returnQtyInput}
                    onChange={(event) => {
                      setReturnQtyInput(event.target.value)
                      setReturnItemError('')
                    }}
                    onBlur={() => {
                      const qty = Number(returnQtyInput)
                      if (!returnQtyInput.trim() || (Number.isFinite(qty) && qty < 1)) {
                        setReturnQtyInput('1')
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="exchange-modal-secondary-btn"
                    onClick={handleAddReturnItem}
                  >
                    Add Return
                  </button>
                </div>
                {returnItemError && (
                  <p className="exchange-lookup-error" role="alert">{returnItemError}</p>
                )}
                {returnCart.length > 0 && (
                  <div className="table-scroll">
                    <table className="data-table exchange-modal-table">
                      <thead>
                        <tr>
                          <th>CODE</th>
                          <th>ITEM</th>
                          <th className="align-right">QTY</th>
                          <th className="align-right">SOLD PRICE (LKR)</th>
                          <th className="align-right">CREDIT (LKR)</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {returnCart.map((row) => (
                          <tr key={row.id}>
                            <td><span className="item-code">{row.itemCode}</span></td>
                            <td>{row.itemName}</td>
                            <td className="align-right">{row.quantity}</td>
                            <td className="align-right">{formatMoney(row.unitPrice)}</td>
                            <td className="align-right exchange-modal-credit"><strong>−{formatMoney(row.lineTotal)}</strong></td>
                            <td className="align-right">
                              <button
                                type="button"
                                className="exchange-modal-remove-btn"
                                aria-label={`Remove returned ${row.itemCode}`}
                                onClick={() => setReturnCart((current) => current.filter((entry) => entry.id !== row.id))}
                              >
                                ×
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="exchange-modal-subtotal">
                      <span>Total Return Credit</span>
                      <strong className="exchange-modal-credit">−{formatMoney(exchangeReturnCredit)}</strong>
                    </div>
                  </div>
                )}
              </div>

              {/* Step 3: Replacement / New Exchange Items */}
              <div className="exchange-modal-section">
                <h3 className="exchange-modal-section-title">3. Replacement / New Items</h3>
                <div className="exchange-modal-add-row exchange-modal-add-new-row">
                  <input
                    className="exchange-modal-input exchange-modal-code-input"
                    list="stock-item-codes"
                    placeholder="Item code"
                    aria-label="Replacement item code"
                    value={newCodeInput}
                    autoComplete="off"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(event) => {
                      const nextCode = event.target.value
                      setNewCodeInput(nextCode)
                      if (normalizeItemCode(nextCode) !== normalizeItemCode(newCodeInput)) {
                        setNewQtyInput('1')
                      }
                      setNewItemError('')
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        handleAddExchangeNewItem()
                      }
                    }}
                  />
                  <input
                    className="exchange-modal-input exchange-modal-qty-input"
                    type="number"
                    min="1"
                    step="1"
                    aria-label="Replacement quantity"
                    value={newQtyInput}
                    onChange={(event) => {
                      setNewQtyInput(event.target.value)
                      setNewItemError('')
                    }}
                    onBlur={() => {
                      const qty = Number(newQtyInput)
                      if (!newQtyInput.trim() || (Number.isFinite(qty) && qty < 1)) {
                        setNewQtyInput('1')
                      }
                    }}
                  />
                  <div className="exchange-modal-price-wrap">
                    <span className="exchange-modal-price-prefix">LKR</span>
                    <input
                      className="exchange-modal-price-input"
                      type="number"
                      min="0.01"
                      step="0.01"
                      placeholder="Selling price"
                      aria-label="Replacement selling price"
                      value={newPriceInput}
                      onChange={(event) => {
                        setNewPriceInput(event.target.value)
                        setNewItemError('')
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          handleAddExchangeNewItem()
                        }
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    className="exchange-modal-secondary-btn"
                    onClick={handleAddExchangeNewItem}
                  >
                    Add New Item
                  </button>
                </div>
                {newCodeInput.trim() && (() => {
                  const matchedStock = getStockItem(newCodeInput)
                  return matchedStock ? (
                    <p className="exchange-modal-stock-hint">
                      {matchedStock.name} — {Math.max(0, getExchangeAvailableStock(matchedStock))} available (incl. returns)
                    </p>
                  ) : null
                })()}
                {newItemError && (
                  <p className="exchange-lookup-error" role="alert">{newItemError}</p>
                )}
                {exchangeNewCart.length > 0 && (
                  <div className="table-scroll">
                    <table className="data-table exchange-modal-table">
                      <thead>
                        <tr>
                          <th>CODE</th>
                          <th>ITEM</th>
                          <th className="align-right">QTY</th>
                          <th className="align-right">UNIT PRICE (LKR)</th>
                          <th className="align-right">AMOUNT (LKR)</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {exchangeNewCart.map((row) => (
                          <tr key={row.id}>
                            <td><span className="item-code">{row.itemCode}</span></td>
                            <td>{row.itemName}</td>
                            <td className="align-right">{row.quantity}</td>
                            <td className="align-right">{formatMoney(row.sellingPrice)}</td>
                            <td className="align-right"><strong>{formatMoney(row.rowTotal)}</strong></td>
                            <td className="align-right">
                              <button
                                type="button"
                                className="exchange-modal-remove-btn"
                                aria-label={`Remove replacement ${row.itemCode}`}
                                onClick={() => setExchangeNewCart((current) => current.filter((entry) => entry.id !== row.id))}
                              >
                                ×
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="exchange-modal-subtotal">
                      <span>New Items Total</span>
                      <strong>{formatMoney(exchangeNewItemsTotal)}</strong>
                    </div>
                  </div>
                )}
              </div>

              {/* Step 4: Exchange Calculation Summary */}
              <div className="exchange-modal-section exchange-modal-summary">
                <h3 className="exchange-modal-section-title">4. Exchange Summary</h3>
                <div className="exchange-modal-breakdown">
                  <div className="exchange-modal-summary-row">
                    <span>New Items Total</span>
                    <strong>{formatMoney(exchangeNewItemsTotal)}</strong>
                  </div>
                  <div className="exchange-modal-summary-row">
                    <span>Returned Items Credit</span>
                    <strong className="exchange-modal-credit">− {formatMoney(exchangeReturnCredit)}</strong>
                  </div>
                  {exchangeUnusedCredit > 0 && (
                    <div className="exchange-modal-no-refund" role="status">
                      No Cash Refund Policy — Unused credit: {formatMoney(exchangeUnusedCredit)} (not refunded)
                    </div>
                  )}
                  <div className="exchange-modal-summary-row exchange-modal-total-row">
                    <span>Extra to Pay</span>
                    <strong>{formatMoney(exchangeExtraToPay)}</strong>
                  </div>
                </div>

                <div className="exchange-modal-checkout-grid">
                  <label className="exchange-modal-field">
                    <span>Served By</span>
                    <select
                      className="exchange-modal-input"
                      value={exchangeWorkerId}
                      onChange={(event) => setExchangeWorkerId(event.target.value)}
                    >
                      <option value="">Select a worker</option>
                      {workers.map((worker) => (
                        <option key={worker.id} value={worker.id}>{worker.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="exchange-modal-field">
                    <span>Customer Mobile Number <small className="exchange-modal-optional">OPTIONAL</small></span>
                    <input
                      className="exchange-modal-input"
                      type="tel"
                      autoComplete="tel"
                      maxLength={30}
                      value={exchangeCustomerPhone}
                      onChange={(event) => setExchangeCustomerPhone(event.target.value)}
                      placeholder="e.g. 077 123 4567"
                    />
                  </label>
                </div>

                {exchangeExtraToPay === 0 ? (
                  <p className="exchange-modal-zero-note">
                    No extra payment required ({formatMoney(0)}). No card commission applies.
                  </p>
                ) : (
                  <>
                    <fieldset className="payment-method-selector">
                      <legend>Payment Method (Extra to Pay)</legend>
                      <div className="payment-method-options">
                        {(['cash', 'card'] as const).map((method) => (
                          <label
                            key={`exchange-${method}`}
                            className={`payment-method-option ${exchangePaymentMethod === method ? 'active' : ''}`}
                          >
                            <input
                              className="sr-only"
                              type="radio"
                              name="exchange-payment-method"
                              value={method}
                              checked={exchangePaymentMethod === method}
                              onChange={() => setExchangePaymentMethod(method)}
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
                    {exchangePaymentMethod === 'card' && (
                      <p className="exchange-modal-commission-note">
                        Internal note — {cardCommissionRate}% bank commission on extra paid: {formatMoney(exchangeCardCommissionEstimate)}
                      </p>
                    )}
                  </>
                )}

                {exchangeSubmitError && (
                  <p className="exchange-lookup-error" role="alert">{exchangeSubmitError}</p>
                )}
              </div>
            </div>

            <footer className="exchange-modal-footer">
              <button
                type="button"
                className="exchange-modal-cancel-btn"
                disabled={savingExchange}
                onClick={resetExchangeState}
              >
                Cancel / Close
              </button>
              <button
                type="button"
                className="exchange-modal-complete-btn"
                disabled={
                  isReadOnly ||
                  savingExchange ||
                  returnCart.length === 0 ||
                  exchangeNewCart.length === 0 ||
                  workers.length === 0 ||
                  completedBill !== null
                }
                onClick={() => void handleCompleteExchange()}
              >
                {savingExchange ? 'Completing Exchange...' : 'Complete Exchange'} →
              </button>
            </footer>
          </section>
        </div>
      )}

      {receipt && (() => {
        const receiptPriorYear = getPriorSriLankaBillYear(receipt.createdAt, currentSLYear)
        return (
          <BillReceipt
            bill={receipt}
            shopId={shopId}
            shopName={shopName}
            brandLogoDataUrl={brandLogoDataUrl}
            ownerName={ownerName}
            shopPhoneNumber={shopPhoneNumber}
            billFooterText={effectiveBillFooterText}
            billFooterAlign={effectiveBillFooterAlign}
            receiptSettings={receiptSettings}
            title="Bill receipt"
            description={
              receiptPriorYear !== null
                ? `${receiptPriorYear} • Return Only — Archived prior-year bill (eligible for 10-day return/exchange only).`
                : 'Review this completed customer bill.'
            }
            onClose={() => {
              setReceipt(null)
            }}
          />
        )
      })()}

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
                  <h2 id="completed-bill-title">
                    {completedBill.is_exchange ? 'Exchange Receipt' : 'Bill Receipt'}
                  </h2>
                  <div className="completed-bill-badges">
                    <span className="completed-bill-number">{completedBill.billNumber}</span>
                    {completedBill.is_exchange && (
                      <span className="exchange-badge">EXCHANGE</span>
                    )}
                    {(() => {
                      const completedPriorYear = getPriorSriLankaBillYear(
                        completedBill.createdAt,
                        currentSLYear,
                      )
                      return completedPriorYear !== null ? (
                        <span className="prior-year-return-badge" style={PRIOR_YEAR_BADGE_STYLE}>
                          {completedPriorYear} • Return Only
                        </span>
                      ) : null
                    })()}
                  </div>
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
                  {completedBill.is_exchange && completedBill.original_bill_number && (
                    <div><span>Original Bill</span><strong>{completedBill.original_bill_number}</strong></div>
                  )}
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
                      <span className={`completed-payment-badge ${completedBill.is_exchange && completedBill.grandTotal === 0 ? 'nopay' : completedBill.paymentMethod}`}>
                        {completedBill.is_exchange && completedBill.grandTotal === 0 ? 'NO PAY' : completedBill.paymentMethod.toUpperCase()}
                      </span>
                    </strong>
                  </div>
                </div>

                {completedBill.is_exchange ? (
                  <>
                    <p className="completed-receipt-section-title">Returned Items</p>
                    <table className="completed-receipt-table">
                      <thead>
                        <tr>
                          <th>Code</th>
                          <th>Item</th>
                          <th>Qty</th>
                          <th>Sold Price</th>
                          <th>Credit</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(completedBill.returned_items ?? []).map((item, index) => (
                          <tr key={`${item.item_code}-${index}`}>
                            <td>{item.item_code}</td>
                            <td>{item.item_name}</td>
                            <td>{item.quantity}</td>
                            <td>{formatMoney(item.unit_price)}</td>
                            <td>-{formatMoney(item.line_total)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="completed-receipt-subtotal">
                      <span>Return Credit Subtotal</span>
                      <strong>-{formatMoney(completedBill.return_credit_amount ?? 0)}</strong>
                    </div>

                    <p className="completed-receipt-section-title">New Items</p>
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
                    <div className="completed-receipt-subtotal">
                      <span>New Items Total</span>
                      <strong>{formatMoney(completedBill.new_items_total ?? completedBill.grandTotal)}</strong>
                    </div>

                    {(completedBill.return_credit_amount ?? 0) > (completedBill.new_items_total ?? completedBill.grandTotal) && (
                      <p className="exchange-no-refund-banner">
                        No Cash Refund — Unused Credit: {formatMoney((completedBill.return_credit_amount ?? 0) - (completedBill.new_items_total ?? completedBill.grandTotal))}
                      </p>
                    )}

                    <div className="completed-receipt-grand-total">
                      <span>Extra Paid (LKR)</span>
                      <strong>{formatMoney(completedBill.grandTotal)}</strong>
                    </div>
                  </>
                ) : (
                  <>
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
                  </>
                )}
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
                  onClick={() => openSmsBill(completedBill, shopName, completedCustomerPhone, effectiveBillFooterText)}
                >
                  Send via SMS
                </button>
                <button
                  type="button"
                  className="button completed-action-whatsapp"
                  onClick={() => openWhatsAppBill(completedBill, shopName, completedCustomerPhone, effectiveBillFooterText)}
                >
                  Send via WhatsApp
                </button>
                <button
                  type="button"
                  className="button completed-action-print"
                  onClick={() => triggerThermalPrint(completedBill, { markCompletedPrinted: true })}
                >
                  Print Bill
                </button>
                <button
                  type="button"
                  className="button completed-action-pdf"
                  onClick={() => handleDownloadBillPdf(completedBill)}
                >
                  Download PDF
                </button>
                {!completedBill.is_exchange &&
                  getPriorSriLankaBillYear(completedBill.createdAt, currentSLYear) === null && (
                  <button
                    type="button"
                    className="button completed-action-edit"
                    disabled={isReadOnly}
                    onClick={() => startEditingBill(completedBill)}
                  >
                    Edit Bill
                  </button>
                )}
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
