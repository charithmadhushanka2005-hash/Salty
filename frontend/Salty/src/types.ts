export type Category = string

export interface ShopCategory {
  id: number
  name: string
  code_prefix: string
  is_default: boolean
  created_at: string
}

export type StockBatchAction =
  | 'updated_in_place'
  | 'restocked_same_price'
  | 'restocked_existing_batch'
  | 'created_price_batch'

export interface StockItem {
  id: string
  code: string
  category: Category
  name: string
  quantity: number
  buyingPrice: number
  buyingPriceMissing?: boolean
  batchAction?: StockBatchAction | null
  sourceItemCode?: string | null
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

export type PlanTier = 'mini' | 'medium' | 'large'
export type AccessStatus = 'active' | 'suspended'
export type EffectiveSubscriptionStatus = 'active' | 'trial' | 'expired' | 'suspended'
export type SubscriptionFeatureKey =
  | 'returns_exchange'
  | 'dashboard_extended_periods'
  | 'bank_commission'
  | 'pdf_full_suite'
  | 'backup_restore'
  | 'custom_bill_footer'

export interface SubscriptionLimits {
  max_workers: number | null
  max_items_per_category: number | null
  max_workers_override: number | null
  max_items_per_category_override: number | null
}

export interface SubscriptionFeatures {
  returns_exchange: boolean
  dashboard_extended_periods: boolean
  bank_commission: boolean
  pdf_full_suite: boolean
  backup_restore: boolean
  custom_bill_footer: boolean
}

export type ReceiptAlign = 'left' | 'center'

export interface ReceiptSettings {
  bill_footer_text: string
  effective_bill_footer_text: string
  bill_footer_align: ReceiptAlign
  barcode_label_note: string
  effective_barcode_label_note: string
  barcode_label_note_bold: boolean
  barcode_label_note_uppercase: boolean
  default_bill_footer_text: string
}

export interface ReceiptSettingsUpdatePayload {
  bill_footer_text: string
  bill_footer_align: ReceiptAlign
  barcode_label_note: string
  barcode_label_note_bold: boolean
  barcode_label_note_uppercase: boolean
}

export interface SubscriptionUsage {
  workers_count: number
  total_stock_items: number
  category_counts: Record<string, number>
}

export interface ShopSubscription {
  plan: PlanTier
  is_trial: boolean
  access_status: AccessStatus
  effective_status: EffectiveSubscriptionStatus
  plan_expires_at: string | null
  days_remaining: number | null
  limits: SubscriptionLimits
  features: SubscriptionFeatures
  usage: SubscriptionUsage
  admin_note?: string | null
}

export interface AuthUser {
  id: number
  shop_name: string
  owner_name: string
  phone_number: string
  role: UserRole | string
  card_commission_rate: number
  brand_logo_data_url?: string | null
  subscription?: ShopSubscription | null
  receipt_settings?: ReceiptSettings | null
}

export interface OwnerVerifySudoResponse {
  owner_token: string
  expires_in_seconds: number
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
  subscription: ShopSubscription
}

export interface HostSubscriptionUpdate {
  plan?: PlanTier
  is_trial?: boolean
  plan_expires_at?: string | null
  extend_days?: number
  clear_expiry?: boolean
  max_workers_override?: number | null
  max_items_per_category_override?: number | null
  admin_note?: string | null
}

export interface HostOverview {
  total_shops: number
  total_stock_items: number
  total_bills: number
  shops: HostShopSummary[]
}

export interface YearlyReportMeta {
  id: number
  report_year: number
  generated_at: string
  bill_number_from?: string | null
  bill_number_to?: string | null
  total_archived_bills: number
  net_profit: number
  gross_income: number
}

export interface YearlyReportHeaderMeta {
  shop_name: string
  owner_name: string
  report_year: number
  date_range: string
  generated_at: string
  bill_number_from?: string | null
  bill_number_to?: string | null
  total_archived_bills: number
}

export interface YearlyExecutiveSummary {
  total_bills: number
  regular_bills: number
  exchange_bills: number
  net_units_sold: number
  returned_units: number
  gross_income: number
  net_cogs: number
  card_commission: number
  net_profit: number
  profit_margin_pct: number
  avg_bill_value: number
  unused_exchange_credit: number
}

export interface YearlyPaymentBreakdown {
  cash_bills: number
  cash_total: number
  card_bills: number
  card_gross_total: number
  card_commission_deducted: number
  card_net_total: number
  avg_card_commission_rate_pct: number
  zero_pay_exchange_bills: number
}

export interface YearlyMonthRow {
  month: number
  month_name: string
  month_short: string
  bills: number
  regular_bills: number
  exchange_bills: number
  net_units: number
  returned_units: number
  gross_income: number
  net_cogs: number
  card_commission: number
  net_profit: number
  profit_margin_pct: number
}

export interface YearlyMonthHighlight {
  month: number
  month_name: string
  bills: number
  gross_income: number
  net_profit: number
}

export interface YearlyMonthlyBreakdown {
  months: YearlyMonthRow[]
  best_month: YearlyMonthHighlight
  slowest_month: YearlyMonthHighlight
}

export interface YearlyDayOfWeekRow {
  day_index: number
  day: string
  bills: number
  net_units: number
  gross_income: number
  net_profit: number
}

export interface YearlyCategoryRow {
  category: string
  net_qty: number
  revenue: number
  share_pct: number
  cogs: number
  profit: number
  margin_pct: number
}

export interface YearlyProductRow {
  item_code: string
  item_name: string
  category: string
  sold_qty: number
  returned_qty: number
  net_qty: number
  revenue: number
  cogs: number
  profit: number
  margin_pct: number
}

export interface YearlyWorkerRow {
  worker_id?: number | null
  worker_name: string
  bills_handled: number
  net_units: number
  revenue: number
  cogs: number
  profit: number
  share_pct: number
}

export interface YearlyReturnedProductRow {
  item_code: string
  item_name: string
  category: string
  returned_qty: number
  return_credit: number
}

export interface YearlyReturnsSummary {
  exchange_count: number
  returned_units: number
  return_credit_total: number
  new_items_total: number
  extra_paid_total: number
  unused_credit_total: number
  top_returned_products: YearlyReturnedProductRow[]
}

export interface YearlyStockCategoryRow {
  category: string
  skus: number
  units: number
  inventory_cost: number
  out_of_stock_count: number
}

export interface YearlyStockSnapshot {
  total_skus: number
  total_units: number
  total_inventory_cost: number
  out_of_stock_count: number
  by_category: YearlyStockCategoryRow[]
}

export interface YearlyReportPayload {
  meta: YearlyReportHeaderMeta
  executive_summary: YearlyExecutiveSummary
  payment_breakdown: YearlyPaymentBreakdown
  monthly_breakdown: YearlyMonthlyBreakdown
  day_of_week_pattern: YearlyDayOfWeekRow[]
  category_breakdown: YearlyCategoryRow[]
  product_breakdown: YearlyProductRow[]
  worker_breakdown: YearlyWorkerRow[]
  returns_summary: YearlyReturnsSummary
  stock_snapshot: YearlyStockSnapshot
}
