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

export interface Bill {
  billNumber: string
  createdAt: string
  customerName: string
  items: BillLineItem[]
  grandTotal: number
}
