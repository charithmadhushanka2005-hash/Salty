import type {
  AuthResponse,
  AuthUser,
  Bill,
  BillLineItem,
  Category,
  HostOverview,
  StockItem,
  Worker,
} from './types'

const API_BASE_URL = (
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD ? '/api' : 'http://localhost:8000/api')
).replace(/\/+$/, '')

export const WAKE_UP_STATUS_MESSAGE =
  'Connecting to server (may take ~30s if waking up)...'
export const AUTH_TOKEN_STORAGE_KEY = 'salty_auth_token'
export const AUTH_USER_STORAGE_KEY = 'salty_auth_user'

const MAX_GET_RETRIES = 3
const RETRY_DELAYS_MS = [3000, 6000, 10000]
const REQUEST_TIMEOUT_MS = 10000
const AUTH_REQUEST_TIMEOUT_MS = 45000
const SLOW_REQUEST_THRESHOLD_MS = 1500
const RETRYABLE_STATUS_CODES = new Set([502, 503, 504])

type StatusListener = (status: string) => void
type UnauthorizedListener = () => void

const statusListeners = new Set<StatusListener>()
const unauthorizedListeners = new Set<UnauthorizedListener>()
const wakingRequestIds = new Set<number>()
let nextRequestId = 0
let currentStatus = ''

export function getStoredAuthToken(): string | null {
  try {
    return window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}

export function getStoredAuthUser(): AuthUser | null {
  try {
    const raw = window.localStorage.getItem(AUTH_USER_STORAGE_KEY)
    if (!raw) return null
    return JSON.parse(raw) as AuthUser
  } catch {
    return null
  }
}

export function saveAuthSession(auth: AuthResponse): void {
  try {
    window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, auth.access_token)
    window.localStorage.setItem(AUTH_USER_STORAGE_KEY, JSON.stringify(auth.user))
  } catch (error) {
    clearAuthSession()
    throw new Error('Could not store your login session in this browser.', { cause: error })
  }
}

export function clearAuthSession(): void {
  try {
    window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY)
    window.localStorage.removeItem(AUTH_USER_STORAGE_KEY)
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

function notifyUnauthorized(): void {
  clearAuthSession()
  for (const listener of unauthorizedListeners) {
    listener()
  }
}

function publishStatus() {
  const nextStatus = wakingRequestIds.size > 0 ? WAKE_UP_STATUS_MESSAGE : ''
  if (nextStatus === currentStatus) return
  currentStatus = nextStatus
  for (const listener of statusListeners) {
    listener(currentStatus)
  }
}

export function getConnectionStatus(): string {
  return currentStatus
}

export function subscribeConnectionStatus(listener: StatusListener): () => void {
  statusListeners.add(listener)
  listener(currentStatus)
  return () => {
    statusListeners.delete(listener)
  }
}

class RetryableRequestError extends Error {}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  if (init?.signal) {
    return fetch(url, {
      cache: 'no-store',
      ...init,
    })
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      cache: 'no-store',
      ...init,
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }
}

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

export interface HealthStatus {
  status: string
  database_type: 'postgresql' | 'sqlite_temporary' | string
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase()
  const canRetry = method === 'GET' && !init?.signal
  const maxAttempts = canRetry ? MAX_GET_RETRIES + 1 : 1
  const requestId = ++nextRequestId
  const slowTimer = setTimeout(() => {
    wakingRequestIds.add(requestId)
    publishStatus()
  }, SLOW_REQUEST_THRESHOLD_MS)

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const token = getStoredAuthToken()
        const response = await fetchWithTimeout(`${API_BASE_URL}${path}`, {
          ...init,
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...init?.headers,
          },
        }, path.startsWith('/auth/login') || path.startsWith('/auth/register')
          ? AUTH_REQUEST_TIMEOUT_MS
          : REQUEST_TIMEOUT_MS)

        if (!response.ok) {
          if (canRetry && RETRYABLE_STATUS_CODES.has(response.status) && attempt < maxAttempts - 1) {
            throw new RetryableRequestError(`Server unavailable (${response.status}).`)
          }
          if (response.status === 401) {
            notifyUnauthorized()
          }
          const body = await response.json().catch(() => null) as ApiErrorResponse | null
          const detail = body?.detail
          const message = Array.isArray(detail)
            ? detail.map((entry) => entry.msg).join(' ')
            : detail
          throw new Error(message || `Request failed (${response.status}).`)
        }

        if (response.status === 204) return undefined as T
        return await (response.json() as Promise<T>)
      } catch (error) {
        const isNetworkOrTimeoutError =
          error instanceof RetryableRequestError ||
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === 'AbortError')

        if (canRetry && isNetworkOrTimeoutError && attempt < maxAttempts - 1) {
          wakingRequestIds.add(requestId)
          publishStatus()
          const retryDelay = RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]
          await delay(retryDelay)
          continue
        }

        if (error instanceof DOMException && error.name === 'AbortError') {
          throw new Error('Request timed out while waiting for the server.')
        }
        throw error
      }
    }
    throw new Error('Could not reach the server.')
  } finally {
    clearTimeout(slowTimer)
    wakingRequestIds.delete(requestId)
    publishStatus()
  }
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

export async function loginShop(input: {
  phone_number: string
  password: string
}): Promise<AuthResponse> {
  return request<AuthResponse>('/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function loginUser(input: {
  phone_number: string
  password: string
}): Promise<AuthResponse> {
  return loginShop(input)
}

export async function registerShop(input: {
  shop_name: string
  owner_name: string
  phone_number: string
  password: string
}): Promise<AuthResponse> {
  return request<AuthResponse>('/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function getCurrentUser(): Promise<AuthUser> {
  return request<AuthUser>('/auth/me')
}

export async function fetchCurrentUser(): Promise<AuthUser> {
  return getCurrentUser()
}

export async function getHostOverview(): Promise<HostOverview> {
  return request<HostOverview>('/host/overview')
}

export async function fetchHostOverview(): Promise<HostOverview> {
  return getHostOverview()
}

export async function deleteShopAsHost(shopId: number): Promise<void> {
  await request<void>(`/host/shops/${shopId}`, { method: 'DELETE' })
}

export async function getHealth(): Promise<HealthStatus> {
  return request<HealthStatus>('/health')
}

export async function downloadDatabaseBackup(): Promise<string> {
  const token = getStoredAuthToken()
  const response = await fetchWithTimeout(`${API_BASE_URL}/backup/export`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  })
  if (response.status === 401) {
    notifyUnauthorized()
    throw new Error('Authentication required. Please log in.')
  }
  if (!response.ok) {
    throw new Error(`Backup download failed (${response.status}).`)
  }
  const disposition = response.headers.get('content-disposition') || ''
  const match = /filename="?([^"]+)"?/i.exec(disposition)
  const today = new Date().toISOString().slice(0, 10)
  const filename = match?.[1] || `salty-store-backup-${today}.json`
  const blob = await response.blob()
  const objectUrl = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = objectUrl
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
  return filename
}
