import type { Bill, BillReturnItem, ShopCategory, StockItem, Worker } from '../types'
import { normalizeItemCode } from './itemCode'

export interface Totals {
  quantity: number
  income: number
  profit: number
  cost: number
  bankCommission: number
}

export interface ProductTotals extends Totals {
  code: string
  name: string
  category: string
}

export interface CategoryTotals extends Totals {
  category: string
}

export interface WorkerTotals extends Totals {
  key: string
  id?: string
  name: string
  billsHandled: number
  share: number
}

const EMPTY_TOTALS: Totals = {
  quantity: 0,
  income: 0,
  profit: 0,
  cost: 0,
  bankCommission: 0,
}

export function emptyTotals(): Totals {
  return { ...EMPTY_TOTALS }
}

export function roundCurrency(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100
  return Object.is(rounded, -0) ? 0 : rounded
}

export function isZeroBreakdownRow(quantity: number, income: number, cost: number): boolean {
  return quantity === 0 && Math.abs(income) < 0.005 && Math.abs(cost) < 0.005
}

export function computeCategorySharePct(
  categoryNetQuantity: number,
  totalNetQuantity: number,
): number {
  if (
    !Number.isFinite(categoryNetQuantity) ||
    !Number.isFinite(totalNetQuantity) ||
    totalNetQuantity <= 0 ||
    categoryNetQuantity <= 0
  ) {
    return 0
  }
  const pct = (categoryNetQuantity / totalNetQuantity) * 100
  return Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0
}

export function billReturnedCost(bill: Bill): number {
  return (bill.returned_items ?? []).reduce(
    (total, item) => total + item.buying_price * item.quantity,
    0,
  )
}

export function unusedExchangeCreditForBills(bills: Bill[]): number {
  return roundCurrency(
    bills.reduce((total, bill) => {
      if (!bill.is_exchange) return total
      const credit = bill.return_credit_amount ?? 0
      const newTotal = bill.new_items_total ?? 0
      return total + Math.max(0, credit - newTotal)
    }, 0),
  )
}

export function billItemCommissions(bill: Bill): number[] {
  if (bill.paymentMethod !== 'card' || bill.cardCommissionAmount <= 0) {
    return bill.items.map(() => 0)
  }
  const itemRevenues = bill.items.map((item) => item.sellingPrice * item.quantity)
  const totalItemRevenue = itemRevenues.reduce((total, revenue) => total + revenue, 0)
  if (totalItemRevenue <= 0) return bill.items.map(() => 0)

  let allocatedCommission = 0
  return itemRevenues.map((revenue, index) => {
    if (index === itemRevenues.length - 1) {
      return roundCurrency(bill.cardCommissionAmount - allocatedCommission)
    }
    const allocation = Math.round(
      (bill.cardCommissionAmount * revenue / totalItemRevenue + Number.EPSILON) * 100,
    ) / 100
    allocatedCommission += allocation
    return allocation
  })
}

export function computeTotalsForBills(bills: Bill[]): Totals {
  const totals = bills.reduce((current, bill) => {
    current.income += bill.grandTotal
    if (bill.paymentMethod === 'card') {
      current.bankCommission += bill.cardCommissionAmount
    }
    for (const item of bill.items) {
      current.quantity += item.quantity
      current.cost += item.buyingPrice * item.quantity
    }
    for (const ret of bill.returned_items ?? []) {
      current.quantity -= ret.quantity
      current.cost -= ret.buying_price * ret.quantity
    }
    return current
  }, emptyTotals())
  totals.income = roundCurrency(totals.income)
  totals.cost = roundCurrency(totals.cost)
  totals.bankCommission = roundCurrency(totals.bankCommission)
  totals.profit = roundCurrency(totals.income - totals.cost - totals.bankCommission)
  return totals
}

function buildCategoryMaps(shopCategories: ShopCategory[]) {
  const canonicalByName = new Map<string, string>()
  const nameByPrefix = new Map<string, string>()
  for (const cat of shopCategories) {
    const trimmedName = cat.name.trim()
    if (!trimmedName) continue
    canonicalByName.set(trimmedName.toLowerCase(), trimmedName)
    const prefix = cat.code_prefix.trim().toLowerCase()
    if (prefix) nameByPrefix.set(prefix, trimmedName)
  }
  return { canonicalByName, nameByPrefix }
}

function canonicalCategoryName(
  rawCategory: string | null | undefined,
  canonicalByName: Map<string, string>,
): string {
  const trimmed = (rawCategory ?? '').trim()
  if (!trimmed) return 'Uncategorized'
  return canonicalByName.get(trimmed.toLowerCase()) ?? trimmed
}

export function resolveReturnCategory(
  ret: BillReturnItem,
  stockByCode: Map<string, StockItem>,
  canonicalByName: Map<string, string>,
  nameByPrefix: Map<string, string>,
): string {
  const explicit = (ret.category ?? '').trim()
  if (explicit) return canonicalCategoryName(explicit, canonicalByName)

  const normCode = normalizeItemCode(ret.item_code)
  const stockMatch = stockByCode.get(normCode)
  if (stockMatch?.category?.trim()) {
    return canonicalCategoryName(stockMatch.category, canonicalByName)
  }

  if (normCode.length >= 2) {
    const prefixMatch = nameByPrefix.get(normCode.slice(0, 2))
    if (prefixMatch) return prefixMatch
  }

  return 'Uncategorized'
}

export function computeProductTotalsMap(
  bills: Bill[],
  stockItems: StockItem[] = [],
  shopCategories: ShopCategory[] = [],
  options: { includeZeroRows?: boolean } = {},
): Map<string, ProductTotals> {
  const stockByCode = new Map(
    stockItems.map((item) => [normalizeItemCode(item.code), item]),
  )
  const { canonicalByName, nameByPrefix } = buildCategoryMaps(shopCategories)
  const products = new Map<string, ProductTotals>()

  for (const bill of bills) {
    const commissions = billItemCommissions(bill)
    bill.items.forEach((item, index) => {
      const codeKey = normalizeItemCode(item.code)
      const lineRevenue = item.sellingPrice * item.quantity
      const lineCost = item.buyingPrice * item.quantity
      const commission = commissions[index]
      const current = products.get(codeKey) ?? {
        code: codeKey || item.code,
        name: item.name,
        category: canonicalCategoryName(item.category, canonicalByName),
        ...emptyTotals(),
      }
      current.quantity += item.quantity
      current.income += lineRevenue
      current.cost += lineCost
      current.bankCommission += commission
      current.profit += lineRevenue - lineCost - commission
      products.set(codeKey, current)
    })

    for (const ret of bill.returned_items ?? []) {
      const codeKey = normalizeItemCode(ret.item_code)
      const returnCredit = ret.line_total ?? ret.unit_price * ret.quantity
      const returnCost = ret.buying_price * ret.quantity
      const resolvedCategory = resolveReturnCategory(
        ret,
        stockByCode,
        canonicalByName,
        nameByPrefix,
      )
      const current = products.get(codeKey) ?? {
        code: codeKey || ret.item_code,
        name: ret.item_name,
        category: resolvedCategory,
        ...emptyTotals(),
      }
      if (current.category === 'Uncategorized' && resolvedCategory !== 'Uncategorized') {
        current.category = resolvedCategory
      }
      current.quantity -= ret.quantity
      current.income -= returnCredit
      current.cost -= returnCost
      current.profit -= returnCredit - returnCost
      products.set(codeKey, current)
    }
  }

  for (const [key, entry] of products) {
    entry.income = roundCurrency(entry.income)
    entry.cost = roundCurrency(entry.cost)
    entry.bankCommission = roundCurrency(entry.bankCommission)
    entry.profit = roundCurrency(entry.profit)
    if (!options.includeZeroRows && isZeroBreakdownRow(entry.quantity, entry.income, entry.cost)) {
      products.delete(key)
    }
  }

  return products
}

export function computeCategoryTotals(
  bills: Bill[],
  stockItems: StockItem[] = [],
  shopCategories: ShopCategory[] = [],
  options: { includeZeroRows?: boolean } = {},
): CategoryTotals[] {
  const stockByCode = new Map(
    stockItems.map((item) => [normalizeItemCode(item.code), item]),
  )
  const { canonicalByName, nameByPrefix } = buildCategoryMaps(shopCategories)
  const categories = new Map<string, CategoryTotals>()

  for (const bill of bills) {
    const commissions = billItemCommissions(bill)
    bill.items.forEach((item, index) => {
      const category = canonicalCategoryName(item.category, canonicalByName)
      const key = category.toLowerCase()
      const lineRevenue = item.sellingPrice * item.quantity
      const lineCost = item.buyingPrice * item.quantity
      const commission = commissions[index]
      const current = categories.get(key) ?? { category, ...emptyTotals() }
      current.quantity += item.quantity
      current.income += lineRevenue
      current.cost += lineCost
      current.bankCommission += commission
      current.profit += lineRevenue - lineCost - commission
      categories.set(key, current)
    })

    for (const ret of bill.returned_items ?? []) {
      const category = resolveReturnCategory(
        ret,
        stockByCode,
        canonicalByName,
        nameByPrefix,
      )
      const key = category.toLowerCase()
      const returnCredit = ret.line_total ?? ret.unit_price * ret.quantity
      const returnCost = ret.buying_price * ret.quantity
      const current = categories.get(key) ?? { category, ...emptyTotals() }
      current.quantity -= ret.quantity
      current.income -= returnCredit
      current.cost -= returnCost
      current.profit -= returnCredit - returnCost
      categories.set(key, current)
    }
  }

  return [...categories.values()]
    .map((entry) => ({
      ...entry,
      income: roundCurrency(entry.income),
      cost: roundCurrency(entry.cost),
      bankCommission: roundCurrency(entry.bankCommission),
      profit: roundCurrency(entry.profit),
    }))
    .filter((entry) =>
      options.includeZeroRows || !isZeroBreakdownRow(entry.quantity, entry.income, entry.cost),
    )
    .sort((a, b) => b.quantity - a.quantity || b.income - a.income)
}

export function computeWorkerTotals(
  bills: Bill[],
  knownWorkers: Worker[] = [],
  options: {
    includeAllKnownWorkers?: boolean
    includeZeroRows?: boolean
    totalIncome?: number
  } = {},
): WorkerTotals[] {
  const workersByKey = new Map<string, Omit<WorkerTotals, 'share'>>()
  const keyByName = new Map<string, string>()

  for (const worker of knownWorkers) {
    const key = `id:${worker.id}`
    const normalizedName = worker.name.trim().toLowerCase()
    if (normalizedName) keyByName.set(normalizedName, key)
    if (options.includeAllKnownWorkers) {
      workersByKey.set(key, {
        key,
        id: worker.id,
        name: worker.name,
        billsHandled: 0,
        ...emptyTotals(),
      })
    }
  }

  const resolveWorkerBucket = (
    workerId: string | number | null | undefined,
    workerName: string | null | undefined,
  ) => {
    const cleanName = (workerName ?? '').trim() || 'Unassigned'
    const normalizedName = cleanName.toLowerCase()
    const idString =
      workerId !== null && workerId !== undefined && String(workerId).trim() !== ''
        ? String(workerId)
        : undefined
    const key = idString
      ? `id:${idString}`
      : keyByName.get(normalizedName) ?? `name:${normalizedName}`
    let bucket = workersByKey.get(key)
    if (!bucket) {
      bucket = {
        key,
        id: idString,
        name: cleanName,
        billsHandled: 0,
        ...emptyTotals(),
      }
      workersByKey.set(key, bucket)
      if (idString && normalizedName && !keyByName.has(normalizedName)) {
        keyByName.set(normalizedName, key)
      }
    }
    return bucket
  }

  for (const bill of bills) {
    const commissions = billItemCommissions(bill)
    const billWorkerKeys = new Set<string>()

    bill.items.forEach((item, index) => {
      const bucket = resolveWorkerBucket(item.workerId, item.workerName)
      const lineRevenue = item.sellingPrice * item.quantity
      const lineCost = item.buyingPrice * item.quantity
      const commission = commissions[index]
      bucket.quantity += item.quantity
      bucket.income += lineRevenue
      bucket.cost += lineCost
      bucket.bankCommission += commission
      bucket.profit += lineRevenue - lineCost - commission
      billWorkerKeys.add(bucket.key)
    })

    for (const ret of bill.returned_items ?? []) {
      const bucket = resolveWorkerBucket(ret.originalWorkerId, ret.originalWorkerName)
      const returnCredit = ret.line_total ?? ret.unit_price * ret.quantity
      const returnCost = ret.buying_price * ret.quantity
      bucket.quantity -= ret.quantity
      bucket.income -= returnCredit
      bucket.cost -= returnCost
      bucket.profit -= returnCredit - returnCost
      billWorkerKeys.add(bucket.key)
    }

    for (const key of billWorkerKeys) {
      const bucket = workersByKey.get(key)
      if (bucket) bucket.billsHandled += 1
    }
  }

  const denominator =
    options.totalIncome !== undefined
      ? options.totalIncome
      : computeTotalsForBills(bills).income

  return [...workersByKey.values()]
    .map((entry) => {
      const income = roundCurrency(entry.income)
      const cost = roundCurrency(entry.cost)
      const bankCommission = roundCurrency(entry.bankCommission)
      const profit = roundCurrency(entry.profit)
      return {
        ...entry,
        income,
        cost,
        bankCommission,
        profit,
        share: denominator > 0 ? (income / denominator) * 100 : 0,
      }
    })
    .filter((entry) => {
      if (options.includeZeroRows) return true
      return !isZeroBreakdownRow(entry.quantity, entry.income, entry.cost)
    })
    .sort((a, b) => b.income - a.income || b.quantity - a.quantity)
}
