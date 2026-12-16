export const CATEGORIES = [
  'Shirts',
  'Denims',
  'Trousers',
  'Shorts',
  'Sarongs',
  'Underwear',
  'Others',
] as const

export type Category = (typeof CATEGORIES)[number]

export interface StockItem {
  id: string
  code: string
  category: Category
  name: string
  quantity: number
  buyingPrice: number
  buyingPriceMissing?: boolean
}

export interface Worker {
  id: string
  name: string
}

export interface BillLineItem {
  code: string
  name: string
  category: Category
  quantity: number
  sellingPrice: number
  buyingPrice: number
  buyingPriceEstimated?: boolean
  workerId?: string
  workerName: string
  rowTotal: number
}

export type BillItem = BillLineItem

export type PaymentMethod = 'cash' | 'card'

export interface Bill {
  billNumber: string
  createdAt: string
  customerName: string
  customerPhone?: string | null
  paymentMethod: PaymentMethod
  cardCommissionRate: number
  cardCommissionAmount: number
  items: BillLineItem[]
  grandTotal: number
}

export type UserRole = 'owner' | 'host'

export interface AuthUser {
  id: number
  shop_name: string
  owner_name: string
  phone_number: string
  role: UserRole | string
  card_commission_rate: number
}

export interface AuthResponse {
  access_token: string
  token_type: string
  user: AuthUser
}

export interface HostShopSummary {
  id: number
  shop_name: string
  owner_name: string
  phone_number: string
  created_at: string
  stock_count: number
  worker_count: number
  bill_count: number
}

export interface HostOverview {
  total_shops: number
  total_stock_items: number
  total_bills: number
  shops: HostShopSummary[]
}
