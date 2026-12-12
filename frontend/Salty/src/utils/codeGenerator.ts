import type { Category, StockItem } from '../types'

const CATEGORY_PREFIX: Record<Category, string> = {
  Shirts: 'sh',
  Denims: 'de',
  Trousers: 'tr',
  Shorts: 'so',
  Sarongs: 'sa',
  Underwear: 'un',
  Others: 'ot',
}

export function generateItemCode(category: Category, items: StockItem[]): string {
  const prefix = CATEGORY_PREFIX[category]
  const highestSequence = items.reduce((highest, item) => {
    if (item.category !== category) return highest
    const match = new RegExp(`^${prefix}(\\d+)$`, 'i').exec(item.code)
    return match ? Math.max(highest, Number(match[1])) : highest
  }, 0)

  return `${prefix}${String(highestSequence + 1).padStart(3, '0')}`
}
