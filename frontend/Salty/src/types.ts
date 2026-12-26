export type Category = string

export interface ShopCategory {
  id: number
  name: string
  code_prefix: string
  is_default: boolean
  created_at: string
}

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

export interface BillReturnItem {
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
  originalWorkerId?: number | null
  originalWorkerName?: string | null
}

export interface ReturnLookupItem {
  item_code: string
  item_name: string
  sold_qty: number
  already_returned_qty: number
  remaining_returnable_qty: number
  sold_unit_price: number
}

export interface ReturnLookupResponse {
  bill_id: number
  bill_number: string
  created_at: string
  days_ago: number
  grand_total: number
  payment_method: PaymentMethod
  customer_phone?: string | null
  worker_name: string
  items: ReturnLookupItem[]
}

export interface ExchangeReturnItemInput {
  item_code: string
  quantity: number
}

export interface ExchangeBillCreate {
  original_bill_id: number
  returned_items: ExchangeReturnItemInput[]
  new_items: Array<{
    item_code: string
    quantity: number
    selling_price: number
    worker_id: string
  }>
  payment_method: PaymentMethod
  customer_name?: string
  customer_phone?: string
}

export interface Bill {
  id: number
  billNumber: string
  createdAt: string
  customerName: string
  customerPhone?: string | null
  paymentMethod: PaymentMethod
  cardCommissionRate: number
  cardCommissionAmount: number
  items: BillLineItem[]
  grandTotal: number
  is_exchange?: boolean
  original_bill_id?: number | null
  original_bill_number?: string | null
  return_credit_amount?: number
  new_items_total?: number
  returned_items?: BillReturnItem[]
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
