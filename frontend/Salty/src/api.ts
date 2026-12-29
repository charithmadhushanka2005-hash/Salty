import type {
  AuthResponse,
  AuthUser,
  Bill,
  BillLineItem,
  BillReturnItem,
  Category,
  ExchangeBillCreate,
  HostOverview,
  HostShopSummary,
  HostSubscriptionUpdate,
  OwnerVerifySudoResponse,
  PaymentMethod,
  ReceiptSettings,
  ReceiptSettingsUpdatePayload,
  ReturnLookupResponse,
  ShopCategory,
  StockBatchAction,
  StockItem,
  Worker,
  YearlyReportMeta,
  YearlyReportPayload,
} from './types'
import { normalizeItemCode } from './utils/itemCode'

export { normalizeItemCode }

export const SRI_LANKA_TIME_ZONE = 'Asia/Colombo'
const SRI_LANKA_OFFSET_MS = (5 * 60 + 30) * 60 * 1000

export interface SriLankaDateParts {
  year: number
  month: number
  day: number
  hour: number
  dateKey: string
  monthKey: string
}

export function getSriLankaDateParts(date: Date = new Date()): SriLankaDateParts {
  const shifted = new Date(date.getTime() + SRI_LANKA_OFFSET_MS)
  const year = shifted.getUTCFullYear()
  const month = shifted.getUTCMonth() + 1
  const day = shifted.getUTCDate()
  const hour = shifted.getUTCHours()
  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  return {
    year,
    month,
    day,
    hour,
    dateKey: `${year}-${mm}-${dd}`,
    monthKey: `${year}-${mm}`,
  }
}

export function getCurrentSriLankaYear(now: Date = new Date()): number {
  return getSriLankaDateParts(now).year
}

export function getSriLankaDateKey(date: Date = new Date()): string {
  return getSriLankaDateParts(date).dateKey
}

export function getSriLankaMonthKey(date: Date = new Date()): string {
  return getSriLankaDateParts(date).monthKey
}

export function getBillSriLankaYear(createdAt: string): number | null {
  const parsed = new Date(createdAt)
  if (!Number.isFinite(parsed.getTime())) return null
  return getSriLankaDateParts(parsed).year
}

export function sriLankaMidnight(year: number, month1Based: number, day: number): Date {
  return new Date(Date.UTC(year, month1Based - 1, day) - SRI_LANKA_OFFSET_MS)
}

const API_BASE_URL = (
  import.meta.env.VITE_API_URL ||
  (import.meta.env.PROD ? '/api' : 'http://localhost:8000/api')
).replace(/\/+$/, '')

export const WAKE_UP_STATUS_MESSAGE =
  'Waking up server (usually takes 30–50 seconds)...'
export const AUTH_TOKEN_STORAGE_KEY = 'salty_auth_token'
export const AUTH_USER_STORAGE_KEY = 'salty_auth_user'
const OWNER_TOKEN_STORAGE_KEY = 'salty_owner_unlock'

export class ApiError extends Error {
  status: number
  code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export function isOwnerTokenError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403)
  )
}

interface StoredOwnerToken {
  shopId: number
  token: string
  expiresAt: number
}

export function getStoredOwnerToken(shopId: number): { token: string; expiresAt: number } | null {
  try {
    const raw = window.sessionStorage.getItem(OWNER_TOKEN_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredOwnerToken>
    if (
      typeof parsed.token !== 'string' ||
      typeof parsed.expiresAt !== 'number' ||
      parsed.shopId !== shopId ||
      parsed.expiresAt <= Date.now()
    ) {
      window.sessionStorage.removeItem(OWNER_TOKEN_STORAGE_KEY)
      return null
    }
    return { token: parsed.token, expiresAt: parsed.expiresAt }
  } catch {
    return null
  }
}

export function saveOwnerToken(shopId: number, token: string, expiresInSeconds: number): number {
  const expiresAt = Date.now() + Math.max(0, expiresInSeconds - 15) * 1000
  try {
    window.sessionStorage.setItem(
      OWNER_TOKEN_STORAGE_KEY,
      JSON.stringify({ shopId, token, expiresAt } satisfies StoredOwnerToken),
    )
  } catch {
    // Session storage may be unavailable; the token still lives in React state.
  }
  return expiresAt
}

export function clearOwnerToken(): void {
  try {
    window.sessionStorage.removeItem(OWNER_TOKEN_STORAGE_KEY)
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function updateStoredAuthUser(user: AuthUser): void {
  try {
    if (window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)) {
      window.localStorage.setItem(AUTH_USER_STORAGE_KEY, JSON.stringify(user))
    }
  } catch {
    // Ignore storage quota errors; in-memory state is already updated.
  }
}
const MAX_BACKUP_BYTES = 10 * 1024 * 1024

const MAX_RETRIES = 5
const RETRY_DELAYS_MS = [2000, 4000, 6000, 8000, 10000]
const REQUEST_TIMEOUT_MS = 15000
const SLOW_REQUEST_THRESHOLD_MS = 1500
const RETRYABLE_STATUS_CODES = new Set([502, 503, 504])

type StatusListener = (status: string) => void
type UnauthorizedListener = () => void
type SubscriptionErrorListener = (code: 'ACCOUNT_SUSPENDED' | 'PLAN_EXPIRED') => void

const statusListeners = new Set<StatusListener>()
const unauthorizedListeners = new Set<UnauthorizedListener>()
const subscriptionErrorListeners = new Set<SubscriptionErrorListener>()
const wakingRequestIds = new Set<number>()
let nextRequestId = 0
let currentStatus = ''
let connectionProblem = false

export function getStoredAuthToken(): string | null {
  let token: string | null
  try {
    token = window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
  if (!token) return null
  if (!hasValidTokenExpiry(token)) {
    clearAuthSession()
    return null
  }
  return token
}

export function getStoredAuthUser(): AuthUser | null {
  try {
    const token = window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)
    if (!token || !hasValidTokenExpiry(token)) {
      clearAuthSession()
      return null
    }
    const raw = window.localStorage.getItem(AUTH_USER_STORAGE_KEY)
    if (!raw) {
      clearAuthSession()
      return null
    }
    const user: unknown = JSON.parse(raw)
    if (
      !user ||
      typeof user !== 'object' ||
      !('id' in user) ||
      typeof user.id !== 'number' ||
      !('shop_name' in user) ||
      typeof user.shop_name !== 'string' ||
      !('owner_name' in user) ||
      typeof user.owner_name !== 'string' ||
      !('phone_number' in user) ||
      typeof user.phone_number !== 'string' ||
      !('role' in user) ||
      typeof user.role !== 'string' ||
      !('card_commission_rate' in user) ||
      typeof user.card_commission_rate !== 'number'
    ) {
      clearAuthSession()
      return null
    }
    return user as AuthUser
  } catch {
    clearAuthSession()
    return null
  }
}

function hasValidTokenExpiry(token: string): boolean {
  const segments = token.split('.')
  if (segments.length !== 3 || !segments[1]) return false
  try {
    const base64 = segments[1].replace(/-/g, '+').replace(/_/g, '/')
    const decoded = window.atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))
    const bytes = Uint8Array.from(decoded, (character) => character.charCodeAt(0))
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!payload || typeof payload !== 'object' || !('exp' in payload)) return false
    return typeof payload.exp === 'number' && payload.exp * 1000 > Date.now()
  } catch {
    return false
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
  clearOwnerToken()
}

export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

export function subscribeSubscriptionError(listener: SubscriptionErrorListener): () => void {
  subscriptionErrorListeners.add(listener)
  return () => {
    subscriptionErrorListeners.delete(listener)
  }
}

function notifySubscriptionError(code: string | undefined): void {
  if (code !== 'ACCOUNT_SUSPENDED' && code !== 'PLAN_EXPIRED') return
  for (const listener of subscriptionErrorListeners) {
    listener(code)
  }
}

function notifyUnauthorized(): void {
  clearAuthSession()
  for (const listener of unauthorizedListeners) {
    listener()
  }
}

function publishStatus() {
  const nextStatus =
    wakingRequestIds.size > 0 || connectionProblem ? WAKE_UP_STATUS_MESSAGE : ''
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController()
  const externalSignal = init?.signal
  const forwardAbort = () => controller.abort()
  if (externalSignal?.aborted) {
    controller.abort()
  } else {
    externalSignal?.addEventListener('abort', forwardAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      cache: 'no-store',
      ...init,
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', forwardAbort)
  }
}

interface ApiErrorDetail {
  msg: string
}

interface ApiErrorResponse {
  detail?: string | ApiErrorDetail[]
  code?: string
}

interface ApiStockItem {
  id: number
  code: string
  name: string
  category: Category
  buying_price: number
  quantity: number
  batch_action?: StockBatchAction | null
  source_item_code?: string | null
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

interface ApiBillReturnItem {
  id: number
  item_code: string
  item_name: string
  quantity: number
  unit_price: number
  buying_price: number
  line_total: number
  original_bill_id?: number | null
  original_bill_item_id?: number | null
  category?: string | null
  original_worker_id?: number | null
  original_worker_name?: string | null
}

interface ApiBill {
  id: number
  bill_number: string
  created_at: string
  customer_name: string
  customer_phone?: string | null
  payment_method: PaymentMethod
  card_commission_rate: number
  card_commission_amount: number
  items: ApiBillItem[]
  grand_total: number
  is_exchange?: boolean
  original_bill_id?: number | null
  original_bill_number?: string | null
  return_credit_amount?: number
  new_items_total?: number
  returned_items?: ApiBillReturnItem[]
}

export interface SaleRequest {
  item_code: string
  quantity: number
  selling_price: number
  worker_id: string
}

export interface HealthStatus {
  status: string
  database: 'postgresql' | 'sqlite'
}

export interface BackupRestoreSummary {
  restored_workers: number
  restored_stock_items: number
  restored_bills: number
  restored_bill_items: number
}

async function fetchApiResponse(path: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase()
  const sessionToken = getStoredAuthToken()
  const canRetry =
    !init?.signal &&
    (method === 'GET' || (method === 'POST' && path === '/auth/login'))
  const maxAttempts = canRetry ? MAX_RETRIES + 1 : 1
  const requestId = ++nextRequestId
  const slowTimer = setTimeout(() => {
    wakingRequestIds.add(requestId)
    publishStatus()
  }, SLOW_REQUEST_THRESHOLD_MS)

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let response: Response
      try {
        response = await fetchWithTimeout(`${API_BASE_URL}${path}`, {
          ...init,
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
            ...init?.headers,
          },
        })
      } catch (error) {
        const isNetworkOrTimeoutError =
          error instanceof TypeError ||
          (error instanceof DOMException && error.name === 'AbortError')
        if (isNetworkOrTimeoutError && canRetry && attempt < maxAttempts - 1) {
          wakingRequestIds.add(requestId)
          publishStatus()
          await delay(RETRY_DELAYS_MS[attempt])
          continue
        }
        if (isNetworkOrTimeoutError) {
          connectionProblem = true
          publishStatus()
        }
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw new Error('Request timed out while waiting for the server.')
        }
        throw error
      }

      if (RETRYABLE_STATUS_CODES.has(response.status)) {
        if (canRetry && attempt < maxAttempts - 1) {
          wakingRequestIds.add(requestId)
          publishStatus()
          await delay(RETRY_DELAYS_MS[attempt])
          continue
        }
        connectionProblem = true
      } else {
        connectionProblem = false
      }
      publishStatus()
      if (
        response.status === 401 &&
        path !== '/auth/login' &&
        !path.startsWith('/owner/') &&
        (!sessionToken || getStoredAuthToken() === sessionToken)
      ) notifyUnauthorized()
      return response
    }
    throw new Error('Could not reach the server.')
  } finally {
    clearTimeout(slowTimer)
    wakingRequestIds.delete(requestId)
    publishStatus()
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetchApiResponse(path, init)
  if (!response.ok) {
    const body = await response.json().catch(() => null) as ApiErrorResponse | null
    const detail = body?.detail
    const message = Array.isArray(detail)
      ? detail.map((entry) => entry.msg).join(' ')
      : detail
    const code = typeof body?.code === 'string' ? body.code : undefined
    if (response.status === 403 && code) {
      notifySubscriptionError(code)
    }
    throw new ApiError(message || `Request failed (${response.status}).`, response.status, code)
  }
  if (response.status === 204) return undefined as T
  return await (response.json() as Promise<T>)
}

function mapStock(item: ApiStockItem): StockItem {
  return {
    id: String(item.id),
    code: item.code,
    name: item.name,
    category: item.category,
    buyingPrice: item.buying_price,
    quantity: item.quantity,
    batchAction: item.batch_action ?? null,
    sourceItemCode: item.source_item_code ?? null,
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

function mapBillReturnItem(item: ApiBillReturnItem): BillReturnItem {
  return {
    id: item.id,
    item_code: item.item_code,
    item_name: item.item_name,
    quantity: item.quantity,
    unit_price: item.unit_price,
    buying_price: item.buying_price,
    line_total: item.line_total,
    original_bill_id: item.original_bill_id ?? null,
    original_bill_item_id: item.original_bill_item_id ?? null,
    category: item.category ?? null,
    originalWorkerId: item.original_worker_id ?? null,
    originalWorkerName: item.original_worker_name ?? null,
  }
}

function mapBill(bill: ApiBill): Bill {
  return {
    id: bill.id,
    billNumber: bill.bill_number,
    createdAt: bill.created_at,
    customerName: bill.customer_name,
    customerPhone: bill.customer_phone,
    paymentMethod: bill.payment_method,
    cardCommissionRate: bill.card_commission_rate,
    cardCommissionAmount: bill.card_commission_amount,
    items: bill.items.map(mapBillItem),
    grandTotal: bill.grand_total,
    is_exchange: Boolean(bill.is_exchange),
    original_bill_id: bill.original_bill_id ?? null,
    original_bill_number: bill.original_bill_number ?? null,
    return_credit_amount: bill.return_credit_amount ?? 0,
    new_items_total: bill.new_items_total ?? bill.grand_total,
    returned_items: (bill.returned_items ?? []).map(mapBillReturnItem),
  }
}

export async function getStock(): Promise<StockItem[]> {
  const stock = await apiFetch<ApiStockItem[]>('/stock')
  return stock.map(mapStock)
}

export async function fetchCategories(): Promise<ShopCategory[]> {
  return apiFetch<ShopCategory[]>('/categories')
}

export async function createCategory(input: {
  name: string
  code_prefix: string
}): Promise<ShopCategory> {
  return apiFetch<ShopCategory>('/categories', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function getNextStockCode(category: Category): Promise<string> {
  const result = await apiFetch<{ code: string }>(`/stock/next-code/${encodeURIComponent(category)}`)
  return result.code
}

export async function createStockItem(input: {
  category: Category
  name: string
  buying_price: number
  quantity: number
}): Promise<StockItem> {
  return mapStock(await apiFetch<ApiStockItem>('/stock', {
    method: 'POST',
    body: JSON.stringify(input),
  }))
}

export async function restockItem(
  id: string,
  quantity: number,
  ownerToken?: string,
): Promise<StockItem> {
  return mapStock(await apiFetch<ApiStockItem>(`/stock/${id}/restock`, {
    method: 'PATCH',
    headers: ownerToken ? { 'X-Owner-Token': ownerToken } : undefined,
    body: JSON.stringify({ quantity }),
  }))
}

export async function updateStockItem(
  id: string,
  input: {
    name?: string
    buying_price?: number
    added_quantity?: number
    add_quantity?: number
    quantity?: number
  },
  ownerToken?: string,
): Promise<StockItem> {
  return mapStock(await apiFetch<ApiStockItem>(`/stock/${id}`, {
    method: 'PUT',
    headers: ownerToken ? { 'X-Owner-Token': ownerToken } : undefined,
    body: JSON.stringify(input),
  }))
}

export async function deleteStockItem(id: string, ownerToken?: string): Promise<void> {
  await apiFetch<void>(`/stock/${id}`, {
    method: 'DELETE',
    headers: ownerToken ? { 'X-Owner-Token': ownerToken } : undefined,
  })
}

export async function getWorkers(): Promise<Worker[]> {
  const workers = await apiFetch<ApiWorker[]>('/workers')
  return workers.map(mapWorker)
}

export async function createWorker(name: string): Promise<Worker> {
  return mapWorker(await apiFetch<ApiWorker>('/workers', {
    method: 'POST',
    body: JSON.stringify({ name }),
  }))
}

export async function renameWorker(id: string, name: string): Promise<Worker> {
  return mapWorker(await apiFetch<ApiWorker>(`/workers/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ name }),
  }))
}

export async function removeWorker(id: string): Promise<void> {
  await apiFetch<void>(`/workers/${id}`, { method: 'DELETE' })
}

export interface BillsQuery {
  year?: number
  days?: number
  startDate?: string
  endDate?: string
  limit?: number
  offset?: number
  signal?: AbortSignal
}

export async function getBills(query: BillsQuery = {}): Promise<Bill[]> {
  const params = new URLSearchParams()
  if (query.year !== undefined) params.set('year', String(query.year))
  if (query.days !== undefined) params.set('days', String(query.days))
  if (query.startDate) params.set('start_date', query.startDate)
  if (query.endDate) params.set('end_date', query.endDate)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.offset !== undefined) params.set('offset', String(query.offset))
  const queryString = params.toString()
  const suffix = queryString ? `?${queryString}` : ''
  const bills = await apiFetch<ApiBill[]>(`/bills${suffix}`, {
    signal: query.signal,
  })
  return bills.map(mapBill)
}

export async function getAllBills(query: Omit<BillsQuery, 'limit' | 'offset'> = {}): Promise<Bill[]> {
  const pageSize = 1000
  const allBills: Bill[] = []
  let offset = 0
  while (true) {
    const page = await getBills({ ...query, limit: pageSize, offset })
    allBills.push(...page)
    if (page.length < pageSize) return allBills
    offset += page.length
  }
}

export async function createBill(
  customerName: string,
  customerPhone: string,
  paymentMethod: PaymentMethod,
  items: SaleRequest[],
): Promise<Bill> {
  const bill = await apiFetch<ApiBill>('/bills', {
    method: 'POST',
    body: JSON.stringify({
      customer_name: customerName,
      customer_phone: customerPhone,
      payment_method: paymentMethod,
      items: items.map((item) => ({
        ...item,
        item_code: normalizeItemCode(item.item_code),
        worker_id: Number(item.worker_id),
      })),
    }),
  })
  return mapBill(bill)
}

export async function updateBill(
  billId: number,
  payload: {
    customer_name: string
    customer_phone: string
    payment_method: PaymentMethod
    items: SaleRequest[]
  },
): Promise<Bill> {
  const bill = await apiFetch<ApiBill>(`/bills/${billId}`, {
    method: 'PUT',
    body: JSON.stringify({
      ...payload,
      items: payload.items.map((item) => ({
        ...item,
        item_code: normalizeItemCode(item.item_code),
        worker_id: Number(item.worker_id),
      })),
    }),
  })
  return mapBill(bill)
}

export async function lookupBillForReturn(
  billNumberDigits: string,
): Promise<ReturnLookupResponse> {
  return apiFetch<ReturnLookupResponse>(
    `/bills/return-lookup/${encodeURIComponent(billNumberDigits.trim())}`,
  )
}

export async function createExchangeBill(
  payload: ExchangeBillCreate,
): Promise<Bill> {
  const bill = await apiFetch<ApiBill>('/bills/exchange', {
    method: 'POST',
    body: JSON.stringify({
      original_bill_id: payload.original_bill_id,
      payment_method: payload.payment_method,
      customer_name: payload.customer_name ?? '',
      customer_phone: payload.customer_phone ?? '',
      returned_items: payload.returned_items.map((item) => ({
        item_code: normalizeItemCode(item.item_code),
        quantity: item.quantity,
      })),
      new_items: payload.new_items.map((item) => ({
        item_code: normalizeItemCode(item.item_code),
        quantity: item.quantity,
        selling_price: item.selling_price,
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
  return apiFetch<AuthResponse>('/auth/login', {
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
  owner_sudo_password: string
}): Promise<AuthResponse> {
  return apiFetch<AuthResponse>('/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function getCurrentUser(): Promise<AuthUser> {
  return apiFetch<AuthUser>('/auth/me')
}

export async function updateShopSettings(cardCommissionRate: number): Promise<AuthUser> {
  return apiFetch<AuthUser>('/shop/settings', {
    method: 'PATCH',
    body: JSON.stringify({ card_commission_rate: cardCommissionRate }),
  })
}

export async function fetchCurrentUser(): Promise<AuthUser> {
  return getCurrentUser()
}

export async function getHostOverview(): Promise<HostOverview> {
  return apiFetch<HostOverview>('/host/overview')
}

export interface HostStorageTable {
  table_name: string
  row_count: number
  size_bytes: number | null
  dead_tuples: number
}

export interface HostStorage {
  database: 'postgresql' | 'sqlite'
  database_size_bytes: number
  database_size_mb: number
  quota_bytes: number
  quota_percent: number
  tables: HostStorageTable[]
}

export async function getHostStorage(): Promise<HostStorage> {
  return apiFetch<HostStorage>('/host/storage')
}

export async function fetchHostOverview(): Promise<HostOverview> {
  return getHostOverview()
}

export async function deleteShopAsHost(shopId: number): Promise<void> {
  await apiFetch<void>(`/host/shops/${shopId}`, { method: 'DELETE' })
}

export async function updateHostShopSubscription(
  shopId: number,
  payload: HostSubscriptionUpdate,
): Promise<HostShopSummary> {
  return apiFetch<HostShopSummary>(`/host/shops/${shopId}/subscription`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  })
}

export async function suspendHostShop(shopId: number): Promise<HostShopSummary> {
  return apiFetch<HostShopSummary>(`/host/shops/${shopId}/suspend`, {
    method: 'POST',
  })
}

export async function unsuspendHostShop(shopId: number): Promise<HostShopSummary> {
  return apiFetch<HostShopSummary>(`/host/shops/${shopId}/unsuspend`, {
    method: 'POST',
  })
}

export async function getHealth(): Promise<HealthStatus> {
  return apiFetch<HealthStatus>('/health')
}

export async function verifyOwnerSudo(sudoPassword: string): Promise<OwnerVerifySudoResponse> {
  return apiFetch<OwnerVerifySudoResponse>('/owner/verify-sudo', {
    method: 'POST',
    body: JSON.stringify({ sudo_password: sudoPassword }),
  })
}

export async function changeOwnerSudo(
  currentSudoPassword: string,
  newSudoPassword: string,
  ownerToken: string,
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>('/owner/sudo-password', {
    method: 'PUT',
    headers: { 'X-Owner-Token': ownerToken },
    body: JSON.stringify({
      current_sudo_password: currentSudoPassword,
      new_sudo_password: newSudoPassword,
    }),
  })
}

export async function uploadBrandLogo(
  dataUrl: string,
  ownerToken: string,
): Promise<{ brand_logo_data_url: string | null }> {
  return apiFetch<{ brand_logo_data_url: string | null }>('/owner/logo', {
    method: 'PUT',
    headers: { 'X-Owner-Token': ownerToken },
    body: JSON.stringify({ brand_logo_data_url: dataUrl }),
  })
}

export async function resetBrandLogo(
  ownerToken: string,
): Promise<{ brand_logo_data_url: string | null }> {
  return apiFetch<{ brand_logo_data_url: string | null }>('/owner/logo', {
    method: 'DELETE',
    headers: { 'X-Owner-Token': ownerToken },
  })
}

export async function updateOwnerReceiptSettings(
  payload: ReceiptSettingsUpdatePayload,
  ownerToken: string,
): Promise<ReceiptSettings> {
  return apiFetch<ReceiptSettings>('/owner/receipt-settings', {
    method: 'PUT',
    headers: { 'X-Owner-Token': ownerToken },
    body: JSON.stringify(payload),
  })
}

export async function getYearlyReports(signal?: AbortSignal): Promise<YearlyReportMeta[]> {
  return apiFetch<YearlyReportMeta[]>('/yearly-reports', { signal })
}

export async function getYearlyReport(
  year: number,
  signal?: AbortSignal,
): Promise<YearlyReportPayload> {
  return apiFetch<YearlyReportPayload>(
    `/yearly-reports/${encodeURIComponent(String(year))}`,
    { signal },
  )
}

export async function deleteYearlyReport(year: number, ownerToken: string): Promise<void> {
  await apiFetch<void>(`/yearly-reports/${encodeURIComponent(String(year))}`, {
    method: 'DELETE',
    headers: { 'X-Owner-Token': ownerToken },
  })
}

export async function restoreDatabaseBackup(file: File): Promise<BackupRestoreSummary> {
  if (file.size > MAX_BACKUP_BYTES) {
    throw new Error('Backup file exceeds the 10 MB upload limit.')
  }
  let contents: string
  try {
    contents = await file.text()
  } catch {
    throw new Error('Could not read the selected backup file.')
  }

  return apiFetch<BackupRestoreSummary>('/backup/restore', {
    method: 'POST',
    body: contents,
  })
}
