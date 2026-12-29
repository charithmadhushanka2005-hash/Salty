import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import * as api from '../api'
import BillReceipt from './BillReceipt'
import YearlyReportBanner from './YearlyReportBanner'
import type { Bill, ReceiptSettings, ShopCategory, ShopSubscription, StockItem, Worker } from '../types'
import { hasFeature } from '../utils/planAccess'
import { loadDevicePrinterSettings } from '../utils/printerSettings'
import { printThermalBill } from '../utils/thermalBillPrint'
import type { UpgradePromptContext } from './UpgradeModal'
import {
  billItemCommissions,
  billReturnedCost,
  computeCategorySharePct,
  computeCategoryTotals as categoryTotalsForBills,
  computeProductTotalsMap as productTotalsForBills,
  computeTotalsForBills,
  computeWorkerTotals,
  isZeroBreakdownRow,
  unusedExchangeCreditForBills,
} from '../utils/breakdowns'
import { compareItemCodes, normalizeItemCode } from '../utils/itemCode'

type Perspective = 'daily' | 'monthly' | 'yearly'

interface DashboardPageProps {
  shopId: number
  shopName: string
  brandLogoDataUrl: string | null
  ownerName: string
  shopPhoneNumber: string
  cardCommissionRate: number
  receiptSettings?: ReceiptSettings | null
  onSaveCommissionRate: (rate: number) => Promise<void>
  stock: StockItem[]
  bills: Bill[]
  workers: Worker[]
  categories: ShopCategory[]
  subscription?: ShopSubscription | null
  isReadOnly?: boolean
  onOpenUpgrade: (prompt: UpgradePromptContext) => void
  onRefresh: () => Promise<void>
}

interface ChartPoint {
  label: string
  income: number
  profit: number
}

interface DateRange {
  start: Date
  end: Date
  startYear: number
}

function validDateKey(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function validMonthKey(value: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return false
  const year = Number(value.slice(0, 4))
  return year >= 2000 && year <= 2100
}

function validYear(value: string) {
  const year = Number(value)
  return Number.isInteger(year) && year >= 2000 && year <= 2100
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: 'LKR',
    maximumFractionDigits: 2,
  }).format(value)
}

function shortMoney(value: number) {
  if (value < 1) return 'Rs 0'
  if (value >= 1_000_000) return `Rs ${(value / 1_000_000).toFixed(1)}m`
  if (value >= 10_000) return `Rs ${(value / 1_000).toFixed(0)}k`
  if (value >= 1_000) return `Rs ${(value / 1_000).toFixed(1)}k`
  return `Rs ${Math.round(value)}`
}

function getRange(
  perspective: Perspective,
  selectedDate: string,
  selectedMonth: string,
  selectedYear: string,
): DateRange {
  if (perspective === 'daily') {
    const [year, month, day] = selectedDate.split('-').map(Number)
    return {
      start: api.sriLankaMidnight(year, month, day),
      end: api.sriLankaMidnight(year, month, day + 1),
      startYear: year,
    }
  }
  if (perspective === 'monthly') {
    const [year, month] = selectedMonth.split('-').map(Number)
    return {
      start: api.sriLankaMidnight(year, month, 1),
      end: api.sriLankaMidnight(year, month + 1, 1),
      startYear: year,
    }
  }
  const year = Number(selectedYear)
  return {
    start: api.sriLankaMidnight(year, 1, 1),
    end: api.sriLankaMidnight(year + 1, 1, 1),
    startYear: year,
  }
}

function getPreviousRange(
  perspective: Perspective,
  selectedDate: string,
  selectedMonth: string,
  selectedYear: string,
): DateRange {
  if (perspective === 'daily') {
    const [year, month, day] = selectedDate.split('-').map(Number)
    const prevStart = api.sriLankaMidnight(year, month, day - 1)
    return {
      start: prevStart,
      end: api.sriLankaMidnight(year, month, day),
      startYear: api.getSriLankaDateParts(prevStart).year,
    }
  }
  if (perspective === 'monthly') {
    const [year, month] = selectedMonth.split('-').map(Number)
    const prevStart = api.sriLankaMidnight(year, month - 1, 1)
    return {
      start: prevStart,
      end: api.sriLankaMidnight(year, month, 1),
      startYear: api.getSriLankaDateParts(prevStart).year,
    }
  }
  const year = Number(selectedYear)
  return {
    start: api.sriLankaMidnight(year - 1, 1, 1),
    end: api.sriLankaMidnight(year, 1, 1),
    startYear: year - 1,
  }
}

function billsInRange(bills: Bill[], range: DateRange) {
  return bills.filter((bill) => {
    const timestamp = new Date(bill.createdAt).getTime()
    return Number.isFinite(timestamp) && timestamp >= range.start.getTime() && timestamp < range.end.getTime()
  })
}

function formatBillDateTime(value: string): string {
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? date.toLocaleString('en-LK', { timeZone: api.SRI_LANKA_TIME_ZONE })
    : '—'
}

function formatHour(hour: number) {
  const suffix = hour < 12 ? 'a' : 'p'
  const displayedHour = hour % 12 || 12
  return `${displayedHour}${suffix}`
}

function makeChartPoints(
  bills: Bill[],
  perspective: Perspective,
  selectedMonth: string,
  selectedYear: string,
): ChartPoint[] {
  if (perspective === 'daily') {
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      label: formatHour(hour),
      income: 0,
      profit: 0,
    }))
    for (const bill of bills) {
      const parsed = new Date(bill.createdAt)
      if (!Number.isFinite(parsed.getTime())) continue
      const hour = api.getSriLankaDateParts(parsed).hour
      hours[hour].income += bill.grandTotal
      const billCost = bill.items.reduce(
        (sum, item) => sum + item.buyingPrice * item.quantity,
        0,
      ) - billReturnedCost(bill)
      const commission = bill.paymentMethod === 'card' ? bill.cardCommissionAmount : 0
      hours[hour].profit += bill.grandTotal - billCost - commission
    }
    return hours
  }

  if (perspective === 'monthly') {
    const [year, month] = selectedMonth.split('-').map(Number)
    const daysInMonth = new Date(year, month, 0).getDate()
    const days = Array.from({ length: daysInMonth }, (_, index) => ({
      label: String(index + 1),
      income: 0,
      profit: 0,
    }))
    for (const bill of bills) {
      const parsed = new Date(bill.createdAt)
      if (!Number.isFinite(parsed.getTime())) continue
      const day = api.getSriLankaDateParts(parsed).day - 1
      if (day < 0 || day >= days.length) continue
      days[day].income += bill.grandTotal
      const billCost = bill.items.reduce(
        (sum, item) => sum + item.buyingPrice * item.quantity,
        0,
      ) - billReturnedCost(bill)
      const commission = bill.paymentMethod === 'card' ? bill.cardCommissionAmount : 0
      days[day].profit += bill.grandTotal - billCost - commission
    }
    return days
  }

  const [year] = selectedYear.split('-').map(Number)
  const months = Array.from({ length: 12 }, (_, month) => ({
    label: new Date(year, month, 1).toLocaleString(undefined, { month: 'short' }),
    income: 0,
    profit: 0,
  }))
  for (const bill of bills) {
    const parsed = new Date(bill.createdAt)
    if (!Number.isFinite(parsed.getTime())) continue
    const month = api.getSriLankaDateParts(parsed).month - 1
    if (month < 0 || month >= 12) continue
    months[month].income += bill.grandTotal
    const billCost = bill.items.reduce(
      (sum, item) => sum + item.buyingPrice * item.quantity,
      0,
    ) - billReturnedCost(bill)
    const commission = bill.paymentMethod === 'card' ? bill.cardCommissionAmount : 0
    months[month].profit += bill.grandTotal - billCost - commission
  }
  return months
}

function TrendBadge({
  current,
  previous,
  newLabel = 'New Rising Item',
  noPriorData = false,
}: {
  current: number
  previous: number
  newLabel?: string
  noPriorData?: boolean
}) {
  if (noPriorData) return <span className="trend-badge trend-neutral">— No prior-year data</span>
  if (previous <= 0) return <span className="trend-badge trend-new">{newLabel}</span>
  const growth = ((current - previous) / previous) * 100
  const tone = growth > 0 ? 'trend-positive' : growth < 0 ? 'trend-negative' : 'trend-neutral'
  const sign = growth > 0 ? '+' : ''
  return <span className={`trend-badge ${tone}`}>{sign}{growth.toFixed(1)}%</span>
}

function SalesChart({ points, perspective }: { points: ChartPoint[]; perspective: Perspective }) {
  const left = 44
  const right = 12
  const baseline = 245
  const width = 960
  const maxAmount = Math.max(1, ...points.flatMap((point) => [point.income, Math.abs(point.profit)]))
  const slot = (width - left - right) / points.length
  const barWidth = Math.min(13, slot * (perspective === 'monthly' ? 0.29 : 0.31))
  const gap = Math.min(4, slot * 0.08)
  const valueHeight = 178
  const tickIndexes = new Set(
    perspective === 'daily'
      ? [0, 3, 6, 9, 12, 15, 18, 21, 23]
      : perspective === 'monthly'
        ? points.map((_, index) => index)
        : points.map((_, index) => index),
  )

  return (
    <div className="chart-scroll">
      <svg className="sales-chart" viewBox="0 0 960 300" role="img" aria-label="Sales income and net profit chart">
        {[0, 1, 2, 3].map((line) => {
          const y = 31 + line * 53
          return <line key={line} className="chart-gridline" x1={left} x2={width - right} y1={y} y2={y} />
        })}
        <line className="chart-axis" x1={left} x2={width - right} y1={baseline} y2={baseline} />
        {points.map((point, index) => {
          const groupWidth = barWidth * 2 + gap
          const x = left + index * slot + (slot - groupWidth) / 2
          const incomeHeight = (point.income / maxAmount) * valueHeight
          const profitHeight = point.profit >= 0
            ? (point.profit / maxAmount) * valueHeight
            : Math.min(22, (Math.abs(point.profit) / maxAmount) * 22)
          const profitY = point.profit >= 0 ? baseline - profitHeight : baseline
          const showLabel = tickIndexes.has(index)
          return (
            <g key={`${point.label}-${index}`}>
              <title>{`${point.label}: income ${formatMoney(point.income)}, net profit ${formatMoney(point.profit)}`}</title>
              <rect className="chart-income-bar" x={x} y={baseline - incomeHeight} width={barWidth} height={Math.max(0, incomeHeight)} rx="2" />
              <rect
                className={point.profit < 0 ? 'chart-profit-bar chart-loss-bar' : 'chart-profit-bar'}
                x={x + barWidth + gap}
                y={profitY}
                width={barWidth}
                height={Math.max(0, profitHeight)}
                rx="2"
              />
              {showLabel && <text className="chart-label" x={x + groupWidth / 2} y="265" textAnchor="middle">{point.label}</text>}
            </g>
          )
        })}
        <text className="chart-y-label" x="4" y="35">{shortMoney(maxAmount)}</text>
        <text className="chart-y-label" x="4" y="141">{shortMoney(maxAmount / 2)}</text>
        <text className="chart-y-label" x="4" y="249">Rs 0</text>
      </svg>
    </div>
  )
}

export default function DashboardPage({
  shopId,
  shopName,
  brandLogoDataUrl,
  ownerName,
  shopPhoneNumber,
  cardCommissionRate,
  receiptSettings,
  onSaveCommissionRate,
  stock,
  bills,
  workers,
  categories: shopCategories,
  subscription = null,
  isReadOnly = false,
  onOpenUpgrade,
  onRefresh,
}: DashboardPageProps) {
  const extendedPeriodsAllowed = hasFeature(subscription, 'dashboard_extended_periods')
  const bankCommissionAllowed = hasFeature(subscription, 'bank_commission')
  const pdfFullSuiteAllowed = hasFeature(subscription, 'pdf_full_suite')
  const backupRestoreAllowed = hasFeature(subscription, 'backup_restore')

  const [initialDate] = useState(() => new Date())
  const [perspective, setPerspective] = useState<Perspective>('daily')
  const activePerspective: Perspective = extendedPeriodsAllowed ? perspective : 'daily'
  const [selectedDate, setSelectedDate] = useState(() => api.getSriLankaDateKey(initialDate))
  const [selectedMonth, setSelectedMonth] = useState(() => api.getSriLankaMonthKey(initialDate))
  const [selectedYear, setSelectedYear] = useState(() => String(api.getCurrentSriLankaYear(initialDate)))
  const [selectedBill, setSelectedBill] = useState<Bill | null>(null)
  const [billPrintError, setBillPrintError] = useState('')
  const [dashboardBills, setDashboardBills] = useState<Bill[]>([])
  const [loadedBillRange, setLoadedBillRange] = useState<{
    key: string
    recentBills: Bill[]
  } | null>(null)
  const [periodBillsError, setPeriodBillsError] = useState<{
    key: string
    recentBills: Bill[]
    message: string
  } | null>(null)
  const [backupMessage, setBackupMessage] = useState('')
  const [downloadingPdf, setDownloadingPdf] = useState(false)
  const [restoringBackup, setRestoringBackup] = useState(false)
  const [commissionRateInput, setCommissionRateInput] = useState(String(cardCommissionRate))
  const [savingCommissionRate, setSavingCommissionRate] = useState(false)
  const [commissionRateError, setCommissionRateError] = useState('')
  const [commissionRateMessage, setCommissionRateMessage] = useState('')
  const backupFileInput = useRef<HTMLInputElement>(null)
  const currentSLYear = api.getCurrentSriLankaYear()
  const today = api.getSriLankaDateKey(initialDate)
  const activeDate = validDateKey(selectedDate) ? selectedDate : today
  const activeMonth = validMonthKey(selectedMonth) ? selectedMonth : api.getSriLankaMonthKey(initialDate)
  const activeYear = validYear(selectedYear) ? selectedYear : String(api.getCurrentSriLankaYear(initialDate))

  useEffect(() => {
    setCommissionRateInput(String(cardCommissionRate))
  }, [cardCommissionRate])

  const range = useMemo(
    () => getRange(activePerspective, activeDate, activeMonth, activeYear),
    [activePerspective, activeDate, activeMonth, activeYear],
  )
  const previousRange = useMemo(
    () => getPreviousRange(activePerspective, activeDate, activeMonth, activeYear),
    [activePerspective, activeDate, activeMonth, activeYear],
  )
  const previousRangeInArchivedPriorYear = previousRange.startYear < currentSLYear
  const fetchQuery = useMemo(() => {
    if (activePerspective === 'yearly') {
      const targetYear = Number(activeYear)
      return {
        key: `year:${targetYear}`,
        params: { year: targetYear } as const,
      }
    }
    const currentYearFloor = api.sriLankaMidnight(currentSLYear, 1, 1)
    const effectiveStart =
      range.startYear >= currentSLYear && previousRange.start < currentYearFloor
        ? currentYearFloor
        : previousRange.start
    const startIso = effectiveStart.toISOString()
    const endIso = range.end.toISOString()
    return {
      key: `range:${startIso}|${endIso}`,
      params: { startDate: startIso, endDate: endIso } as const,
    }
  }, [activeYear, currentSLYear, activePerspective, previousRange.start, range.end, range.startYear])
  const periodBillQueryKey = fetchQuery.key
  useEffect(() => {
    const controller = new AbortController()
    api.getAllBills({
      ...fetchQuery.params,
      signal: controller.signal,
    })
      .then((nextBills) => {
        if (controller.signal.aborted) return
        setDashboardBills(nextBills)
        setLoadedBillRange({ key: periodBillQueryKey, recentBills: bills })
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setPeriodBillsError({
            key: periodBillQueryKey,
            recentBills: bills,
            message: error instanceof Error ? error.message : 'Could not load bills for this period.',
          })
        }
      })
    return () => controller.abort()
  }, [bills, fetchQuery, periodBillQueryKey])

  const periodRangeLoaded =
    loadedBillRange?.key === periodBillQueryKey && loadedBillRange.recentBills === bills
  const periodBillsErrorMessage =
    periodBillsError?.key === periodBillQueryKey && periodBillsError.recentBills === bills
      ? periodBillsError.message
      : ''
  const loadingPeriodBills = !periodRangeLoaded && !periodBillsErrorMessage
  const periodBills = useMemo(
    () => periodRangeLoaded ? billsInRange(dashboardBills, range) : [],
    [dashboardBills, periodRangeLoaded, range],
  )
  const previousBills = useMemo(
    () =>
      periodRangeLoaded && !previousRangeInArchivedPriorYear
        ? billsInRange(dashboardBills, previousRange)
        : [],
    [dashboardBills, periodRangeLoaded, previousRange, previousRangeInArchivedPriorYear],
  )
  const noPriorYearComparisonData =
    previousRangeInArchivedPriorYear && previousBills.length === 0
  const totals = useMemo(() => computeTotalsForBills(periodBills), [periodBills])
  const chartPoints = useMemo(
    () => makeChartPoints(periodBills, activePerspective, activeMonth, activeYear),
    [periodBills, activePerspective, activeMonth, activeYear],
  )
  const products = useMemo(
    () => [...productTotalsForBills(periodBills, stock, shopCategories).values()]
      .sort((a, b) => b.quantity - a.quantity || b.income - a.income),
    [periodBills, shopCategories, stock],
  )
  const visibleProducts = useMemo(() => {
    const ranked = products.slice(0, 8)
    const visibleCodes = new Set(ranked.map((product) => product.code))
    return [
      ...ranked,
      ...products.filter((product) =>
        !visibleCodes.has(product.code) &&
        (product.quantity < 0 || product.income < 0 || product.cost < 0),
      ),
    ]
  }, [products])
  const previousProducts = useMemo(
    () => productTotalsForBills(previousBills, stock, shopCategories),
    [previousBills, shopCategories, stock],
  )
  const categories = useMemo(
    () => categoryTotalsForBills(periodBills, stock, shopCategories),
    [periodBills, shopCategories, stock],
  )
  const previousCategories = useMemo(
    () => categoryTotalsForBills(previousBills, stock, shopCategories),
    [previousBills, shopCategories, stock],
  )
  const workerTotals = useMemo(
    () => computeWorkerTotals(periodBills, workers, {
      includeAllKnownWorkers: true,
      totalIncome: totals.income,
    }),
    [periodBills, totals.income, workers],
  )
  const unusedCredit = useMemo(
    () => unusedExchangeCreditForBills(periodBills),
    [periodBills],
  )
  const risingProducts = useMemo(() => {
    if (noPriorYearComparisonData) return []
    return [...products]
      .map((product) => {
        const previousQuantity =
          previousProducts.get(normalizeItemCode(product.code))?.quantity ?? 0
        return {
          ...product,
          previousQuantity,
          increase: product.quantity - previousQuantity,
        }
      })
      .filter((product) => product.increase > 0)
      .sort((a, b) => b.increase - a.increase || b.quantity - a.quantity)
      .slice(0, 5)
  }, [noPriorYearComparisonData, previousProducts, products])
  const risingCategory = useMemo(() => {
    if (noPriorYearComparisonData) return undefined
    return categories
      .map((category) => {
        const previousQuantity = previousCategories.find((previous) => previous.category === category.category)?.quantity ?? 0
        const growth = previousQuantity === 0
          ? (category.quantity > 0 ? Number.POSITIVE_INFINITY : 0)
          : (category.quantity - previousQuantity) / previousQuantity
        return { ...category, previousQuantity, growth }
      })
      .filter((category) => category.quantity > category.previousQuantity)
      .sort((a, b) => b.growth - a.growth || b.quantity - a.quantity)[0]
  }, [categories, noPriorYearComparisonData, previousCategories])
  const dayBills = useMemo(
    () => [...periodBills].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
    [periodBills],
  )
  const dayBillIncomes = useMemo(
    () => new Map(dayBills.map((bill) => [bill.billNumber, bill.grandTotal])),
    [dayBills],
  )
  const hasEstimatedCosts = useMemo(
    () => periodBills.some((bill) => bill.items.some((item) => item.buyingPriceEstimated)),
    [periodBills],
  )
  const topCategory = categories[0]
  const profitMargin = totals.income > 0 ? (totals.profit / totals.income) * 100 : 0
  const cardSales = periodBills.reduce(
    (total, bill) => total + (bill.paymentMethod === 'card' ? bill.grandTotal : 0),
    0,
  )
  const netBankPayout = cardSales - totals.bankCommission
  const selectedPeriodLabel = activePerspective === 'daily'
    ? new Date(`${activeDate}T00:00:00`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    : activePerspective === 'monthly'
      ? new Date(`${activeMonth}-01T00:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
      : activeYear
  const chartDescription = activePerspective === 'daily'
    ? 'Sales by hour'
    : activePerspective === 'monthly'
      ? 'Sales by day'
      : 'Sales by month'

  async function handleSaveCommissionRate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isReadOnly || !bankCommissionAllowed) return
    const rate = Number(commissionRateInput)
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      setCommissionRateError('Enter a commission rate from 0 to 100%.')
      setCommissionRateMessage('')
      return
    }

    setSavingCommissionRate(true)
    setCommissionRateError('')
    setCommissionRateMessage('')
    try {
      await onSaveCommissionRate(rate)
      setCommissionRateInput(String(rate))
      setCommissionRateMessage('Commission rate saved.')
    } catch (error) {
      setCommissionRateError(
        error instanceof Error ? error.message : 'Could not save the commission rate.',
      )
    } finally {
      setSavingCommissionRate(false)
    }
  }

  async function handleDownloadPeriodReport() {
    setDownloadingPdf(true)
    try {
      const { formatPdfMoney, generateBrandedPdf } = await import('../utils/pdfExport')
      const periodName = activePerspective[0].toUpperCase() + activePerspective.slice(1)
      const productBreakdown = [...productTotalsForBills(periodBills, stock, shopCategories).values()]
        .sort((a, b) => b.quantity - a.quantity || b.income - a.income)
      const categoryBreakdown = categoryTotalsForBills(periodBills, stock, shopCategories)
      const workerBreakdown = computeWorkerTotals(periodBills, workers, {
        totalIncome: totals.income,
      })
      const unusedCredit = unusedExchangeCreditForBills(periodBills)
      const exchangeCreditNote = unusedCredit > 0
        ? `No cash refund — unused exchange credit: ${formatPdfMoney(unusedCredit)}`
        : undefined
      const rows = [...periodBills]
        .sort((first, second) => first.createdAt.localeCompare(second.createdAt))
        .flatMap((bill) => {
          const commissions = billItemCommissions(bill)
          const paymentLabel = bill.is_exchange
            ? `EXCHANGE (${bill.grandTotal === 0 ? 'NO PAY' : bill.paymentMethod.toUpperCase()}${bill.original_bill_number ? ` · Ref: ${bill.original_bill_number}` : ''})`
            : bill.paymentMethod.toUpperCase()
          const newRows = bill.items.map((item, index) => ({
            billNumber: bill.billNumber,
            paymentMethod: paymentLabel,
            dateTime: formatBillDateTime(bill.createdAt),
            servedBy: item.workerName || 'Unassigned',
            code: item.code,
            itemName: item.name,
            quantity: item.quantity,
            unitPrice: formatPdfMoney(item.sellingPrice),
            amount: formatPdfMoney(item.rowTotal),
            cost: formatPdfMoney(item.buyingPrice * item.quantity),
            commission: formatPdfMoney(commissions[index]),
            profit: formatPdfMoney(
              (item.sellingPrice - item.buyingPrice) * item.quantity - commissions[index],
            ),
          }))
          const returnRows = (bill.returned_items ?? []).map((ret) => ({
            billNumber: bill.billNumber,
            paymentMethod: `RETURN (${bill.original_bill_number || '—'})`,
            dateTime: formatBillDateTime(bill.createdAt),
            servedBy: ret.originalWorkerName || 'Unassigned',
            code: ret.item_code,
            itemName: `${ret.item_name} (Returned)`,
            quantity: -ret.quantity,
            unitPrice: formatPdfMoney(ret.unit_price),
            amount: `-${formatPdfMoney(ret.line_total)}`,
            cost: `-${formatPdfMoney(ret.buying_price * ret.quantity)}`,
            commission: formatPdfMoney(0),
            profit: formatPdfMoney(ret.buying_price * ret.quantity - ret.line_total),
          }))
          return [...returnRows, ...newRows]
        })
      generateBrandedPdf({
        shopName,
        brandLogoDataUrl,
        ownerName,
        shopPhoneNumber,
        reportTitle: `${periodName} Financial Report - ${selectedPeriodLabel}`,
        filename: `${shopName}-${periodName}-Report-${api.getSriLankaDateKey()}`,
        orientation: 'landscape',
        summaryCards: [
          { label: 'Total Bills', value: String(periodBills.length) },
          { label: 'Items Sold', value: String(totals.quantity) },
          { label: 'Total Revenue', value: formatPdfMoney(totals.income) },
          { label: 'Card Sales', value: formatPdfMoney(cardSales) },
          { label: 'Bank Commission', value: formatPdfMoney(totals.bankCommission) },
          { label: 'Net Bank Payout', value: formatPdfMoney(netBankPayout) },
          { label: 'Net Profit', value: formatPdfMoney(totals.profit) },
        ],
        sections: [{
          title: 'Itemized Bill Breakdown',
          columns: [
            { key: 'billNumber', header: 'Bill #' },
            { key: 'paymentMethod', header: 'Payment' },
            { key: 'dateTime', header: 'Date & Time' },
            { key: 'servedBy', header: 'Served By' },
            { key: 'code', header: 'Code' },
            { key: 'itemName', header: 'Item Name' },
            { key: 'quantity', header: 'Qty', align: 'right' },
            { key: 'unitPrice', header: 'Unit Price (LKR)', align: 'right' },
            { key: 'amount', header: 'Amount (LKR)', align: 'right' },
            { key: 'cost', header: 'Cost (LKR)', align: 'right' },
            { key: 'commission', header: 'Bank Commission (LKR)', align: 'right' },
            { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
          ],
          rows,
          afterTable: exchangeCreditNote,
        }, {
          title: 'Product Breakdown',
          columns: [
            { key: 'code', header: 'Code' },
            { key: 'name', header: 'Product' },
            { key: 'category', header: 'Category' },
            { key: 'quantity', header: 'Net Qty', align: 'right' },
            { key: 'income', header: 'Revenue (LKR)', align: 'right' },
            { key: 'cost', header: 'Cost (LKR)', align: 'right' },
            { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
          ],
          rows: productBreakdown.map((product) => ({
            code: product.code,
            name: product.name,
            category: product.category,
            quantity: product.quantity,
            income: formatPdfMoney(product.income),
            cost: formatPdfMoney(product.cost),
            profit: formatPdfMoney(product.profit),
          })),
          afterTable: exchangeCreditNote,
        }, {
          title: 'Category Breakdown',
          columns: [
            { key: 'category', header: 'Category' },
            { key: 'quantity', header: 'Net Qty', align: 'right' },
            { key: 'income', header: 'Revenue (LKR)', align: 'right' },
            { key: 'cost', header: 'Cost (LKR)', align: 'right' },
            { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
          ],
          rows: categoryBreakdown.map((category) => ({
            category: category.category,
            quantity: category.quantity,
            income: formatPdfMoney(category.income),
            cost: formatPdfMoney(category.cost),
            profit: formatPdfMoney(category.profit),
          })),
          afterTable: exchangeCreditNote,
        }, {
          title: 'Worker Breakdown',
          columns: [
            { key: 'name', header: 'Worker' },
            { key: 'quantity', header: 'Net Qty', align: 'right' },
            { key: 'income', header: 'Revenue (LKR)', align: 'right' },
            { key: 'cost', header: 'Cost (LKR)', align: 'right' },
            { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
          ],
          rows: workerBreakdown.map((worker) => ({
            name: worker.name,
            quantity: worker.quantity,
            income: formatPdfMoney(worker.income),
            cost: formatPdfMoney(worker.cost),
            profit: formatPdfMoney(worker.profit),
          })),
          afterTable: exchangeCreditNote,
        }],
      })
      setBackupMessage(`${periodName} report PDF downloaded.`)
    } catch (error) {
      setBackupMessage(error instanceof Error ? error.message : 'Could not generate the period report PDF.')
    } finally {
      setDownloadingPdf(false)
    }
  }

  async function handleDownloadFullStore() {
    if (!pdfFullSuiteAllowed) {
      onOpenUpgrade({
        title: 'Full Store PDF requires Medium Scale',
        description: 'Complete Store Records PDF export is available on Medium Scale and Large Scale plans. Daily & Period PDFs stay unlocked.',
        requiredPlan: 'medium',
      })
      return
    }
    setDownloadingPdf(true)
    try {
      const { formatPdfMoney, generateBrandedPdf } = await import('../utils/pdfExport')
      const activeSLYear = api.getCurrentSriLankaYear()
      const fullBills = await api.getAllBills({ year: activeSLYear })
      const fullProductBreakdown = [...productTotalsForBills(fullBills, stock, shopCategories).values()]
        .sort((a, b) => b.quantity - a.quantity || b.income - a.income)
      const fullCategoryBreakdown = categoryTotalsForBills(fullBills, stock, shopCategories)
      const fullWorkerTotals = computeWorkerTotals(fullBills, workers, {
        includeAllKnownWorkers: true,
        includeZeroRows: true,
      })
      const fullWorkerBreakdown = fullWorkerTotals.filter((worker) =>
        !isZeroBreakdownRow(worker.quantity, worker.income, worker.cost),
      )
      const fullWorkerTotalsById = new Map(
        fullWorkerTotals.flatMap((worker) => worker.id ? [[worker.id, worker] as const] : []),
      )
      const unusedCredit = unusedExchangeCreditForBills(fullBills)
      const exchangeCreditNote = unusedCredit > 0
        ? `No cash refund — unused exchange credit: ${formatPdfMoney(unusedCredit)}`
        : undefined

      const inventoryValue = stock.reduce(
        (total, item) => total + item.quantity * item.buyingPrice,
        0,
      )
      const totalUnits = stock.reduce((total, item) => total + item.quantity, 0)
      const fullStoreTotals = computeTotalsForBills(fullBills)
      const latestSellingPrice = new Map<string, { timestamp: number; price: number }>()
      for (const bill of fullBills) {
        const timestamp = new Date(bill.createdAt).getTime()
        if (!Number.isFinite(timestamp)) continue
        for (const item of bill.items) {
          const codeKey = normalizeItemCode(item.code)
          const previous = latestSellingPrice.get(codeKey)
          if (!previous || timestamp > previous.timestamp) {
            latestSellingPrice.set(codeKey, { timestamp, price: item.sellingPrice })
          }
        }
      }
      generateBrandedPdf({
        shopName,
        brandLogoDataUrl,
        ownerName,
        shopPhoneNumber,
        reportTitle: `Complete Store Records (${activeSLYear})`,
        filename: `${shopName}-Complete-Store-Records-${api.getSriLankaDateKey()}`,
        orientation: 'landscape',
        summaryCards: [
          { label: 'Stock Items', value: String(stock.length) },
          { label: 'Units in Stock', value: String(totalUnits) },
          { label: 'Inventory Value (at cost)', value: formatPdfMoney(inventoryValue) },
          { label: 'Sales Bills', value: String(fullBills.length) },
          { label: 'Total Income', value: formatPdfMoney(fullStoreTotals.income) },
          { label: 'Bank Commission', value: formatPdfMoney(fullStoreTotals.bankCommission) },
          { label: 'Net Profit', value: formatPdfMoney(fullStoreTotals.profit) },
        ],
        categories: shopCategories,
        sections: [
          {
            title: 'Section 1: Complete Stock Inventory',
            columns: [
              { key: 'code', header: 'Code' },
              { key: 'name', header: 'Item Name' },
              { key: 'category', header: 'Category' },
              { key: 'quantity', header: 'Qty', align: 'right' },
              { key: 'buyingPrice', header: 'Buying Price (LKR)', align: 'right' },
              { key: 'sellingPrice', header: 'Selling Price (LKR)', align: 'right' },
              { key: 'totalValue', header: 'Total Value (LKR)', align: 'right' },
            ],
            rows: [...stock]
              .sort((first, second) => compareItemCodes(first.code, second.code))
              .map((item) => {
                const mostRecentSale = latestSellingPrice.get(normalizeItemCode(item.code))
                return {
                  code: item.code,
                  name: item.name,
                  category: item.category,
                  quantity: item.quantity,
                  buyingPrice: formatPdfMoney(item.buyingPrice),
                  sellingPrice: mostRecentSale
                    ? formatPdfMoney(mostRecentSale.price)
                    : 'Not recorded',
                  totalValue: formatPdfMoney(item.quantity * item.buyingPrice),
                }
              }),
            afterTable: 'Selling prices show the most recent sale; unsold items are marked Not recorded.',
          },
          {
            title: 'Section 2: Workers Directory',
            columns: [
              { key: 'name', header: 'Worker Name' },
              { key: 'details', header: 'Phone / Details' },
              { key: 'billsHandled', header: 'Bills Handled', align: 'right' },
            ],
            rows: workers.map((worker) => ({
              name: worker.name,
              details: 'Not recorded',
              billsHandled: fullWorkerTotalsById.get(worker.id)?.billsHandled ?? 0,
            })),
          },
          {
            title: 'Section 3: Complete Sales History',
            columns: [
              { key: 'billNumber', header: 'Bill #' },
              { key: 'dateTime', header: 'Date & Time' },
              { key: 'paymentMethod', header: 'Payment' },
              { key: 'worker', header: 'Worker' },
              { key: 'items', header: 'Items' },
              { key: 'total', header: 'Total Amount (LKR)', align: 'right' },
              { key: 'commission', header: 'Bank Commission (LKR)', align: 'right' },
              { key: 'netProfit', header: 'Net Profit (LKR)', align: 'right' },
            ],
            rows: [...fullBills]
              .sort((first, second) => first.createdAt.localeCompare(second.createdAt))
              .map((bill) => {
                const billCost = bill.items.reduce(
                  (total, item) => total + item.buyingPrice * item.quantity,
                  0,
                ) - billReturnedCost(bill)
                const commission = bill.paymentMethod === 'card'
                  ? bill.cardCommissionAmount
                  : 0
                const paymentLabel = bill.is_exchange
                  ? `EXCHANGE (${bill.grandTotal === 0 ? 'NO PAY' : bill.paymentMethod.toUpperCase()}${bill.original_bill_number ? ` · Ref: ${bill.original_bill_number}` : ''})`
                  : bill.paymentMethod.toUpperCase()
                const billWorkers = [...new Set([
                  ...bill.items.map((item) => item.workerName.trim()),
                  ...(bill.returned_items ?? []).map((item) => item.originalWorkerName?.trim() || 'Unassigned'),
                ].filter(Boolean))]
                const itemDescriptions = [
                  ...(bill.returned_items ?? []).map((item) => `${item.item_name} (returned) × ${item.quantity}`),
                  ...bill.items.map((item) => `${item.name} × ${item.quantity}`),
                ]
                return {
                  billNumber: bill.billNumber,
                  dateTime: formatBillDateTime(bill.createdAt),
                  paymentMethod: paymentLabel,
                  worker: billWorkers.join(', ') || 'Unassigned',
                  items: itemDescriptions.join(', '),
                  total: formatPdfMoney(bill.grandTotal),
                  commission: formatPdfMoney(commission),
                  netProfit: formatPdfMoney(bill.grandTotal - billCost - commission),
                }
              }),
            afterTable: exchangeCreditNote,
          },
          {
            title: 'Section 4: Product Breakdown',
            columns: [
              { key: 'code', header: 'Code' },
              { key: 'name', header: 'Product' },
              { key: 'category', header: 'Category' },
              { key: 'quantity', header: 'Net Qty', align: 'right' },
              { key: 'income', header: 'Revenue (LKR)', align: 'right' },
              { key: 'cost', header: 'Cost (LKR)', align: 'right' },
              { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
            ],
            rows: fullProductBreakdown.map((product) => ({
              code: product.code,
              name: product.name,
              category: product.category,
              quantity: product.quantity,
              income: formatPdfMoney(product.income),
              cost: formatPdfMoney(product.cost),
              profit: formatPdfMoney(product.profit),
            })),
            afterTable: exchangeCreditNote,
          },
          {
            title: 'Section 5: Category Breakdown',
            columns: [
              { key: 'category', header: 'Category' },
              { key: 'quantity', header: 'Net Qty', align: 'right' },
              { key: 'income', header: 'Revenue (LKR)', align: 'right' },
              { key: 'cost', header: 'Cost (LKR)', align: 'right' },
              { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
            ],
            rows: fullCategoryBreakdown.map((category) => ({
              category: category.category,
              quantity: category.quantity,
              income: formatPdfMoney(category.income),
              cost: formatPdfMoney(category.cost),
              profit: formatPdfMoney(category.profit),
            })),
            afterTable: exchangeCreditNote,
          },
          {
            title: 'Section 6: Worker Breakdown',
            columns: [
              { key: 'name', header: 'Worker' },
              { key: 'quantity', header: 'Net Qty', align: 'right' },
              { key: 'income', header: 'Revenue (LKR)', align: 'right' },
              { key: 'cost', header: 'Cost (LKR)', align: 'right' },
              { key: 'profit', header: 'Net Profit (LKR)', align: 'right' },
            ],
            rows: fullWorkerBreakdown.map((worker) => ({
              name: worker.name,
              quantity: worker.quantity,
              income: formatPdfMoney(worker.income),
              cost: formatPdfMoney(worker.cost),
              profit: formatPdfMoney(worker.profit),
            })),
            afterTable: exchangeCreditNote,
          },
        ],
      })
      setBackupMessage('Full store PDF downloaded.')
    } catch (error) {
      setBackupMessage(error instanceof Error ? error.message : 'Could not generate the full store PDF.')
    } finally {
      setDownloadingPdf(false)
    }
  }

  async function handleRestoreBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    if (!file) return
    if (isReadOnly) {
      if (backupFileInput.current) backupFileInput.current.value = ''
      return
    }
    if (!backupRestoreAllowed) {
      if (backupFileInput.current) backupFileInput.current.value = ''
      onOpenUpgrade({
        title: 'Backup Restore requires Medium Scale',
        description: 'Restoring JSON backups is included in Medium Scale and Large Scale plans.',
        requiredPlan: 'medium',
      })
      return
    }

    setRestoringBackup(true)
    setBackupMessage('')
    try {
      const summary = await api.restoreDatabaseBackup(file)
      const successMessage =
        `Backup restored: ${summary.restored_stock_items} stock items, ` +
        `${summary.restored_workers} workers, ${summary.restored_bills} bills, ` +
        `and ${summary.restored_bill_items} bill items.`
      setBackupMessage(successMessage)
      try {
        await onRefresh()
      } catch (error) {
        setBackupMessage(
          `${successMessage} Dashboard refresh failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        )
      }
    } catch (error) {
      setBackupMessage(error instanceof Error ? error.message : 'Could not restore this backup.')
    } finally {
      setRestoringBackup(false)
      if (backupFileInput.current) backupFileInput.current.value = ''
    }
  }

  return (
    <div className="page-content dashboard-page dashboard-redesign">
      <div className="page-heading dashboard-heading">
        <div>
          <p className="eyebrow">BUSINESS OVERVIEW</p>
          <h1>Dashboard</h1>
          <p className="heading-subtitle">Sales, profit and product performance for your shop.</p>
        </div>
        <div className="dashboard-actions">
          <button
            type="button"
            className="button button-backup"
            onClick={handleDownloadPeriodReport}
            disabled={downloadingPdf || restoringBackup}
          >
            Download Period Report PDF
          </button>
          <button
            type="button"
            className={`button button-backup ${!pdfFullSuiteAllowed ? 'sub-locked-btn' : ''}`}
            onClick={handleDownloadFullStore}
            disabled={downloadingPdf || restoringBackup}
          >
            {!pdfFullSuiteAllowed && <span className="sub-lock-tag" aria-hidden="true">🔒 Medium</span>}
            Download Full Store PDF
          </button>
          <input
            ref={backupFileInput}
            type="file"
            accept=".json,application/json"
            className="sr-only"
            aria-label="Choose a JSON backup file to restore"
            onChange={handleRestoreBackup}
          />
          <button
            type="button"
            className={`button button-backup ${!backupRestoreAllowed ? 'sub-locked-btn' : ''}`}
            onClick={() => {
              if (!backupRestoreAllowed) {
                onOpenUpgrade({
                  title: 'Backup Restore requires Medium Scale',
                  description: 'Restoring JSON backups is included in Medium Scale and Large Scale plans.',
                  requiredPlan: 'medium',
                })
                return
              }
              backupFileInput.current?.click()
            }}
            disabled={downloadingPdf || restoringBackup || (backupRestoreAllowed && isReadOnly)}
          >
            {!backupRestoreAllowed ? (
              <span className="sub-lock-tag" aria-hidden="true">🔒 Medium</span>
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4m0 0L8 8m4-4 4 4M4 14v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" /></svg>
            )}
            {restoringBackup ? 'Restoring backup...' : 'Restore Backup'}
          </button>
        </div>
      </div>
      {backupMessage && <p className="status-message" role="status">{backupMessage}</p>}

      <YearlyReportBanner brandLogoDataUrl={brandLogoDataUrl} />

      <section className="panel period-panel">
        <div className="period-tabs" role="tablist" aria-label="Dashboard time perspective">
          {([
            ['daily', 'Daily'],
            ['monthly', 'Monthly'],
            ['yearly', 'Yearly'],
          ] as const).map(([value, label]) => {
            const isLockedTab = value !== 'daily' && !extendedPeriodsAllowed
            return (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={activePerspective === value}
                className={`period-tab ${activePerspective === value ? 'active' : ''} ${isLockedTab ? 'sub-locked-tab' : ''}`}
                onClick={() => {
                  if (isLockedTab) {
                    onOpenUpgrade({
                      title: `${label} Analytics requires Medium Scale`,
                      description: 'Monthly and Yearly dashboard analytics are unlocked on Medium Scale and Large Scale plans. Daily analytics remain free on Mini Scale.',
                      requiredPlan: 'medium',
                    })
                    return
                  }
                  setPerspective(value)
                }}
              >
                {label}
                {isLockedTab && <span className="sub-lock-dot" aria-hidden="true">🔒</span>}
              </button>
            )
          })}
        </div>
        <div className="period-control">
          {activePerspective === 'daily' && (
            <label>
              <span>Viewing date</span>
              <input type="date" value={activeDate} onChange={(event) => setSelectedDate(event.target.value)} />
            </label>
          )}
          {activePerspective === 'monthly' && (
            <label>
              <span>Viewing month</span>
              <input type="month" value={activeMonth} onChange={(event) => setSelectedMonth(event.target.value)} />
            </label>
          )}
          {activePerspective === 'yearly' && (
            <label>
              <span>Viewing year</span>
              <input type="number" min="2000" max="2100" value={activeYear} onChange={(event) => setSelectedYear(event.target.value)} />
            </label>
          )}
        </div>
      </section>

      <div className="dashboard-context"><span className="context-dot" /> Showing results for <strong>{selectedPeriodLabel}</strong></div>
      {loadingPeriodBills && <p className="status-message" role="status">Loading bills for this date range...</p>}
      {periodBillsErrorMessage && <p className="form-error" role="alert">{periodBillsErrorMessage}</p>}
      {hasEstimatedCosts && (
        <p className="legacy-cost-warning" role="status">
          Some bills predate cost tracking. Their net profit uses the current item cost where available, so treat those figures as estimates.
        </p>
      )}

      <section className="dashboard-section">
        <div className="dashboard-section-heading">
          <div><p className="eyebrow">PERFORMANCE SNAPSHOT</p><h2>Income &amp; profit overview</h2></div>
          <span className="period-count">{periodBills.length} {periodBills.length === 1 ? 'bill' : 'bills'} in period</span>
        </div>
        <div className="kpi-grid">
          <article className="panel kpi-card kpi-income">
            <div className="kpi-top"><span>Total income</span><span className="kpi-icon">↗</span></div>
            <strong>{formatMoney(totals.income)}</strong>
            <small>Sales revenue for this period</small>
          </article>
          <article className={`panel kpi-card kpi-profit ${totals.profit < 0 ? 'kpi-loss' : ''}`}>
            <div className="kpi-top"><span>Net profit</span><span className="kpi-icon">◈</span></div>
            <strong className={totals.profit < 0 ? 'negative-money' : totals.profit > 0 ? 'positive-money' : ''}>{formatMoney(totals.profit)}</strong>
            <small>
              <span className={`profit-margin-pill ${totals.profit < 0 ? 'is-loss' : totals.profit > 0 ? 'is-profit' : 'is-neutral'}`}>
                {profitMargin.toFixed(1)}% net profit margin
              </span>
            </small>
          </article>
          <article className="panel kpi-card kpi-bills">
            <div className="kpi-top"><span>Total bills issued</span><span className="kpi-icon">▤</span></div>
            <strong>{periodBills.length}</strong>
            <small>Completed customer bills</small>
          </article>
          <article className="panel kpi-card kpi-pieces">
            <div className="kpi-top"><span>Garments sold</span><span className="kpi-icon">♧</span></div>
            <strong>{totals.quantity}</strong>
            <small>Pieces sold in this period</small>
          </article>
        </div>
      </section>

      <section className={`dashboard-section panel bank-commission-panel ${!bankCommissionAllowed ? 'sub-locked-card' : ''}`}>
        <div className="dashboard-section-heading">
          <div>
            <p className="eyebrow">CARD PAYMENTS</p>
            <h2>Bank Commission</h2>
            <p>Card fees are deducted from the bank payout, not the customer bill total.</p>
          </div>
          {bankCommissionAllowed ? (
            <span className="period-count">{selectedPeriodLabel}</span>
          ) : (
            <button
              type="button"
              className="sub-feature-lock-badge"
              onClick={() => onOpenUpgrade({
                title: 'Bank Commission Tracker requires Medium Scale',
                description: 'Automated card commission payout analytics and rate customization are included in Medium Scale and Large Scale plans.',
                requiredPlan: 'medium',
              })}
            >
              🔒 Medium Plan
            </button>
          )}
        </div>
        {bankCommissionAllowed ? (
          <div className="bank-commission-content">
            <div className="bank-commission-metrics">
              <article>
                <span>Total Bank Commission</span>
                <strong>{formatMoney(totals.bankCommission)}</strong>
              </article>
              <article>
                <span>Card Sales</span>
                <strong>{formatMoney(cardSales)}</strong>
              </article>
              <article>
                <span>Net Bank Payout</span>
                <strong>{formatMoney(netBankPayout)}</strong>
              </article>
            </div>
            <form className="commission-rate-form" onSubmit={handleSaveCommissionRate}>
              <label htmlFor="card-commission-rate">Bank Card Commission Rate (%)</label>
              <div className="commission-rate-controls">
                <input
                  id="card-commission-rate"
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  disabled={isReadOnly}
                  value={commissionRateInput}
                  onChange={(event) => {
                    setCommissionRateInput(event.target.value)
                    setCommissionRateError('')
                    setCommissionRateMessage('')
                  }}
                />
                <button
                  type="submit"
                  className="button button-primary"
                  disabled={savingCommissionRate || isReadOnly}
                >
                  {savingCommissionRate ? 'Saving...' : 'Save Rate'}
                </button>
              </div>
              {commissionRateError && <p className="form-error" role="alert">{commissionRateError}</p>}
              {commissionRateMessage && <p className="commission-rate-success" role="status">{commissionRateMessage}</p>}
            </form>
          </div>
        ) : (
          <div className="sub-locked-panel-row">
            <span>Upgrade to Medium Scale to track bank commission payouts and edit card commission rates. Core Card checkout stays unlocked.</span>
            <button
              type="button"
              className="sub-upgrade-inline-btn"
              onClick={() => onOpenUpgrade({
                title: 'Bank Commission Tracker requires Medium Scale',
                description: 'Automated card commission payout analytics and rate customization are included in Medium Scale and Large Scale plans.',
                requiredPlan: 'medium',
              })}
            >
              Upgrade to Medium Scale
            </button>
          </div>
        )}
      </section>

      <section className="dashboard-section panel dashboard-chart-panel">
        <div className="dashboard-section-heading chart-section-heading">
          <div><p className="eyebrow">SALES ACTIVITY</p><h2>How sales happen</h2><p>{chartDescription} · Income and profit</p></div>
          <div className="chart-legend"><span><i className="legend-income" /> Income</span><span><i className="legend-profit" /> Net Profit</span></div>
        </div>
        <SalesChart points={chartPoints} perspective={activePerspective} />
        {activePerspective === 'daily' && (
          <div className="daily-bills-log">
            <div className="log-heading">
              <div><h3>Selected day&apos;s bills log</h3><p>{dayBills.length} {dayBills.length === 1 ? 'bill' : 'bills'} issued</p></div>
              <span className="log-date">{activeDate}</span>
            </div>
            {billPrintError && <p className="form-error" role="alert">{billPrintError}</p>}
            <div className="table-scroll">
              <table className="data-table dashboard-table bill-log-table">
                <thead><tr><th>BILL NUMBER</th><th>TIME</th><th>PAYMENT</th><th>CUSTOMER</th><th>ITEMS</th><th className="align-right">TOTAL</th><th>ACTION</th></tr></thead>
                <tbody>
                  {dayBills.map((bill) => (
                    <tr key={bill.billNumber}>
                      <td><span className="item-code">{bill.billNumber}</span></td>
                      <td>{new Date(bill.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</td>
                      <td>
                        <div className="badge-stack">
                          {bill.is_exchange && (
                            <span className="exchange-badge">
                              EXCHANGE{bill.original_bill_number ? ` · ${bill.original_bill_number}` : ''}
                            </span>
                          )}
                          <span className={`payment-method-badge ${bill.is_exchange && bill.grandTotal === 0 ? 'nopay' : bill.paymentMethod === 'card' ? 'card' : 'cash'}`}>
                            {bill.is_exchange && bill.grandTotal === 0 ? 'NO PAY' : bill.paymentMethod.toUpperCase()}
                          </span>
                        </div>
                      </td>
                      <td>{bill.customerName || 'Walk-in customer'}</td>
                      <td>
                        {(() => {
                          const netBillPieces =
                            bill.items.reduce((quantity, item) => quantity + item.quantity, 0) -
                            (bill.returned_items ?? []).reduce((qty, ret) => qty + ret.quantity, 0)
                          return `${netBillPieces} pcs`
                        })()}
                      </td>
                      <td className="align-right table-money">{formatMoney(dayBillIncomes.get(bill.billNumber) ?? 0)}</td>
                      <td>
                        <div className="dashboard-bill-actions">
                          <button type="button" className="button button-view-bill" onClick={() => setSelectedBill(bill)}>View Bill</button>
                          <button
                            type="button"
                            className="button button-view-bill button-print-bill"
                            aria-label={`Print bill ${bill.billNumber}`}
                            onClick={() => {
                              void printThermalBill({
                                bill,
                                shopName,
                                receiptSettings,
                                deviceSettings: loadDevicePrinterSettings(shopId),
                              })
                                .then(() => setBillPrintError(''))
                                .catch((error: unknown) => {
                                  setBillPrintError(error instanceof Error ? error.message : 'Could not print the thermal bill.')
                                })
                            }}
                          >
                            Print Bill
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {dayBills.length === 0 && <tr><td className="dashboard-empty" colSpan={7}>No bills were issued on this date.</td></tr>}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      <section className="dashboard-section panel">
        <div className="dashboard-section-heading">
          <div><p className="eyebrow">TEAM RESULTS</p><h2>Worker performance</h2><p>Sales contribution for {selectedPeriodLabel}</p></div>
          <span className="period-count">{workerTotals.length} {workerTotals.length === 1 ? 'worker' : 'workers'}</span>
        </div>
        <div className="table-scroll">
          <table className="data-table dashboard-table worker-performance-table">
            <thead><tr><th>WORKER NAME</th><th>PIECES SOLD</th><th>TOTAL SALES INCOME</th><th>TOTAL COST</th><th>NET PROFIT</th><th>CONTRIBUTION</th></tr></thead>
            <tbody>
              {workerTotals.map((worker) => (
                <tr
                  key={worker.key}
                  className={worker.quantity < 0 || worker.income < 0 || worker.cost < 0 ? 'breakdown-negative-row' : ''}
                >
                  <td><span className="dashboard-worker"><span className="worker-avatar">{worker.name.slice(0, 1)}</span><strong>{worker.name}</strong></span></td>
                  <td className={worker.quantity < 0 ? 'negative-money' : ''}>{worker.quantity}</td>
                  <td className={worker.income < 0 ? 'negative-money' : 'table-money'}>{formatMoney(worker.income)}</td>
                  <td className={worker.cost < 0 ? 'negative-money' : 'table-money'}>{formatMoney(worker.cost)}</td>
                  <td className={worker.profit < 0 ? 'negative-money' : worker.profit > 0 ? 'table-money positive-money' : 'table-money'}>{formatMoney(worker.profit)}</td>
                  <td>
                    <div className="contribution-cell">
                      <div className="contribution-track"><span style={{ width: `${Math.min(100, Math.max(0, worker.share))}%` }} /></div>
                      <strong>{worker.share.toFixed(1)}%</strong>
                    </div>
                  </td>
                </tr>
              ))}
              {workerTotals.length === 0 && <tr><td className="dashboard-empty" colSpan={6}>No workers have been recorded.</td></tr>}
            </tbody>
          </table>
        </div>
        {unusedCredit > 0 && (
          <p className="exchange-credit-note">
            No cash refund — unused exchange credit: {formatMoney(unusedCredit)}.
          </p>
        )}
      </section>

      <div className="dashboard-two-column">
        <section className="dashboard-section panel">
          <div className="dashboard-section-heading">
            <div><p className="eyebrow">PRODUCT RANKING</p><h2>Most selling products</h2><p>Ranked by pieces sold</p></div>
          </div>
          <div className="table-scroll">
            <table className="data-table dashboard-table product-table">
              <thead><tr><th>PRODUCT</th><th>UNITS</th><th>INCOME</th><th>COST</th><th>NET PROFIT</th></tr></thead>
              <tbody>
                {visibleProducts.map((product, index) => (
                  <tr
                    key={product.code}
                    className={[
                      index === 0 && product.quantity > 0 ? 'best-row' : '',
                      product.quantity < 0 || product.income < 0 || product.cost < 0
                        ? 'breakdown-negative-row'
                        : '',
                    ].filter(Boolean).join(' ')}
                  >
                    <td>
                      <div className="ranked-product">
                        <span className={`rank-number ${index === 0 && product.quantity > 0 ? 'rank-best' : ''}`}>{String(index + 1).padStart(2, '0')}</span>
                        <div><strong>{product.name}</strong><small>{product.code} · {product.category}</small></div>
                        {index === 0 && product.quantity > 0 && <span className="best-badge">#1 BEST</span>}
                      </div>
                    </td>
                    <td className={product.quantity < 0 ? 'negative-money' : ''}>{product.quantity}</td>
                    <td className={product.income < 0 ? 'negative-money' : 'table-money'}>{formatMoney(product.income)}</td>
                    <td className={product.cost < 0 ? 'negative-money' : 'table-money'}>{formatMoney(product.cost)}</td>
                    <td className={product.profit < 0 ? 'negative-money' : product.profit > 0 ? 'table-money positive-money' : 'table-money'}>{formatMoney(product.profit)}</td>
                  </tr>
                ))}
                {products.length === 0 && <tr><td className="dashboard-empty" colSpan={5}>No products sold in this period.</td></tr>}
              </tbody>
            </table>
          </div>
          {unusedCredit > 0 && (
            <p className="exchange-credit-note">
              No cash refund — unused exchange credit: {formatMoney(unusedCredit)}.
            </p>
          )}
        </section>

        <section className="dashboard-section panel">
          <div className="dashboard-section-heading">
            <div><p className="eyebrow">CATEGORY MIX</p><h2>Most selling categories</h2><p>All clothing categories · share by pieces</p></div>
          </div>
          <div className="category-performance-list">
            {categories.map((category, index) => {
              const share = computeCategorySharePct(category.quantity, totals.quantity)
              const isNegative =
                category.quantity < 0 || category.income < 0 || category.cost < 0
              return (
                <div className={`category-performance ${index === 0 && category.quantity > 0 ? 'category-top' : ''} ${isNegative ? 'category-performance-negative' : ''}`} key={category.category}>
                  <div className="category-performance-heading">
                    <strong>{category.category}</strong>
                    {index === 0 && category.quantity > 0 && <span className="best-badge">#1 TOP</span>}
                    <span className={`category-units ${category.quantity < 0 ? 'negative-money' : ''}`}>{category.quantity} pcs</span>
                  </div>
                  <div className="category-share-track"><span style={{ width: `${Math.min(100, Math.max(0, share))}%` }} /></div>
                  <div className="category-financials">
                    <span>Income <strong className={category.income < 0 ? 'negative-money' : ''}>{formatMoney(category.income)}</strong></span>
                    <span>Cost <strong className={category.cost < 0 ? 'negative-money' : ''}>{formatMoney(category.cost)}</strong></span>
                    <span>Net Profit <strong className={category.profit < 0 ? 'negative-money' : category.profit > 0 ? 'positive-money' : ''}>{formatMoney(category.profit)}</strong></span>
                    <small>{share.toFixed(1)}% share</small>
                  </div>
                </div>
              )
            })}
          </div>
          {topCategory && topCategory.quantity > 0 && <p className="category-leader-note">Leading category: <strong>{topCategory.category}</strong> · {topCategory.quantity} pieces</p>}
          {unusedCredit > 0 && (
            <p className="exchange-credit-note">
              No cash refund — unused exchange credit: {formatMoney(unusedCredit)}.
            </p>
          )}
        </section>
      </div>

      <section className="dashboard-section panel trends-panel">
        <div className="dashboard-section-heading">
          <div><p className="eyebrow">PERIOD-OVER-PERIOD</p><h2>New trends</h2><p>Compared with the previous {activePerspective === 'daily' ? 'day' : activePerspective === 'monthly' ? 'month' : 'year'}</p></div>
          <span className={`trend-up-indicator ${noPriorYearComparisonData ? 'is-neutral' : ''}`}>
            {noPriorYearComparisonData ? '— No prior-year data' : '↗ Growth watch'}
          </span>
        </div>
        <div className="trends-grid">
          <div className="trend-list-block">
            <h3>Trending up products</h3>
            <p className="trend-block-caption">Items with the largest increase in pieces sold</p>
            {noPriorYearComparisonData ? (
              <div className="trend-empty">— No prior-year data</div>
            ) : risingProducts.length > 0 ? (
              <div className="rising-products-list">
                {risingProducts.map((product) => (
                  <div className="rising-product-row" key={product.code}>
                    <span className="rising-arrow">↑</span>
                    <div className="rising-product-name"><strong>{product.name}</strong><small>{product.code} · {product.increase} more pieces</small></div>
                    <TrendBadge current={product.quantity} previous={product.previousQuantity} noPriorData={noPriorYearComparisonData} />
                  </div>
                ))}
              </div>
            ) : <div className="trend-empty">No products are trending up in this period.</div>}
          </div>
          <div className="trending-category-card">
            <span className="trending-icon">{noPriorYearComparisonData ? '—' : '↗'}</span>
            <p className="eyebrow">FASTEST-GROWING CATEGORY</p>
            {noPriorYearComparisonData ? (
              <>
                <h3>—</h3>
                <p>No prior-year data</p>
              </>
            ) : risingCategory ? (
              <>
                <h3>{risingCategory.category}</h3>
                <p>{risingCategory.quantity - risingCategory.previousQuantity} additional pieces sold vs. previous period</p>
                <TrendBadge current={risingCategory.quantity} previous={risingCategory.previousQuantity} newLabel="New category" noPriorData={noPriorYearComparisonData} />
              </>
            ) : (
              <>
                <h3>No category growth yet</h3>
                <p>Sales growth will appear here when a category outsells its previous period.</p>
              </>
            )}
          </div>
        </div>
      </section>

      {selectedBill && (
        <BillReceipt
          bill={selectedBill}
          shopId={shopId}
          shopName={shopName}
          brandLogoDataUrl={brandLogoDataUrl}
          ownerName={ownerName}
          shopPhoneNumber={shopPhoneNumber}
          billFooterText={receiptSettings?.effective_bill_footer_text ?? null}
          billFooterAlign={receiptSettings?.bill_footer_align ?? 'center'}
          receiptSettings={receiptSettings}
          title="Bill receipt"
          description="Review this completed customer bill."
          onClose={() => setSelectedBill(null)}
        />
      )}
    </div>
  )
}
