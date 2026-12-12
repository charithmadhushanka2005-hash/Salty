import type { Bill, BillLineItem, Category, StockItem, Worker } from './types'

const API_BASE_URL = (
  import.meta.env.VITE_API_URL || 'http://localhost:8000/api'
).replace(/\/+$/, '')

interface ApiErrorDetail {
  msg: string
}

interface ApiErrorResponse {
  detail?: string | ApiErrorDetail[]
}

interface ApiStockItem {
  id: number
  code: string
  name: string
  category: Category
  buying_price: number
  quantity: number
}

interface ApiWorker {
  id: number
  name: string
  is_active: boolean
}

interface ApiBillItem {
  item_code: string
  item_name: string
  category: Category
  quantity: number
  buying_price: number
  selling_price: number
  worker_id: number
  worker_name: string
  row_total: number
}

interface ApiBill {
  bill_number: string
  created_at: string
  customer_name: string
  items: ApiBillItem[]
  grand_total: number
}

export interface SaleRequest {
  item_code: string
  quantity: number
  selling_price: number
  worker_id: string
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as ApiErrorResponse | null
    const detail = body?.detail
    const message = Array.isArray(detail)
      ? detail.map((entry) => entry.msg).join(' ')
      : detail
    throw new Error(message || `Request failed (${response.status}).`)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

function mapStock(item: ApiStockItem): StockItem {
  return {
    id: String(item.id),
    code: item.code,
    name: item.name,
    category: item.category,
    buyingPrice: item.buying_price,
    quantity: item.quantity,
  }
}

function mapWorker(worker: ApiWorker): Worker {
  return { id: String(worker.id), name: worker.name }
}

function mapBillItem(item: ApiBillItem): BillLineItem {
  return {
    code: item.item_code,
    name: item.item_name,
    category: item.category,
    quantity: item.quantity,
    buyingPrice: item.buying_price,
    sellingPrice: item.selling_price,
    workerId: String(item.worker_id),
    workerName: item.worker_name,
    rowTotal: item.row_total,
  }
}

function mapBill(bill: ApiBill): Bill {
  return {
    billNumber: bill.bill_number,
    createdAt: bill.created_at,
    customerName: bill.customer_name,
    items: bill.items.map(mapBillItem),
    grandTotal: bill.grand_total,
  }
}

export async function getStock(): Promise<StockItem[]> {
  const stock = await request<ApiStockItem[]>('/stock')
  return stock.map(mapStock)
}

export async function getNextStockCode(category: Category): Promise<string> {
  const result = await request<{ code: string }>(`/stock/next-code/${encodeURIComponent(category)}`)
  return result.code
}

export async function createStockItem(input: {
  category: Category
  name: string
  buying_price: number
  quantity: number
}): Promise<StockItem> {
  return mapStock(await request<ApiStockItem>('/stock', {
    method: 'POST',
    body: JSON.stringify(input),
  }))
}

export async function restockItem(id: string, quantity: number): Promise<StockItem> {
  return mapStock(await request<ApiStockItem>(`/stock/${id}/restock`, {
    method: 'PATCH',
    body: JSON.stringify({ quantity }),
  }))
}

export async function updateStockItem(id: string, input: { name?: string; buying_price?: number }): Promise<StockItem> {
  return mapStock(await request<ApiStockItem>(`/stock/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  }))
}

export async function deleteStockItem(id: string): Promise<void> {
  await request<void>(`/stock/${id}`, { method: 'DELETE' })
}

export async function getWorkers(): Promise<Worker[]> {
  const workers = await request<ApiWorker[]>('/workers')
  return workers.map(mapWorker)
}

export async function createWorker(name: string): Promise<Worker> {
  return mapWorker(await request<ApiWorker>('/workers', {
    method: 'POST',
    body: JSON.stringify({ name }),
  }))
}

export async function renameWorker(id: string, name: string): Promise<Worker> {
  return mapWorker(await request<ApiWorker>(`/workers/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ name }),
  }))
}

export async function removeWorker(id: string): Promise<void> {
  await request<void>(`/workers/${id}`, { method: 'DELETE' })
}

export async function getBills(): Promise<Bill[]> {
  const bills = await request<ApiBill[]>('/bills')
  return bills.map(mapBill)
}

export async function createBill(customerName: string, items: SaleRequest[]): Promise<Bill> {
  const bill = await request<ApiBill>('/bills', {
    method: 'POST',
    body: JSON.stringify({
      customer_name: customerName,
      items: items.map((item) => ({
        ...item,
        worker_id: Number(item.worker_id),
      })),
    }),
  })
  return mapBill(bill)
}

export async function seedSampleBills(): Promise<number> {
  const result = await request<{ bills_added: number }>('/bills/seed-sample', { method: 'POST' })
  return result.bills_added
}
