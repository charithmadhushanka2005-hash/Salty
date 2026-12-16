import type { Bill } from '../types'

function formatLkr(value: number): string {
  return new Intl.NumberFormat('en-LK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)
}

function formatReceiptDate(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value

  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')
  return localDate
}

export function formatWhatsAppPhone(rawPhone: string): string {
  const phone = rawPhone.replace(/[\s+()[\].-]/g, '')
  return /^0\d{9}$/.test(phone) ? `94${phone.slice(1)}` : phone
}

export function formatSmsPhone(rawPhone: string): string {
  return rawPhone.replace(/[\s-]/g, '')
}

export function formatReadableReceiptText(bill: Bill, shopName: string): string {
  const workerNames = [...new Set(
    bill.items
      .map((item) => item.workerName.trim())
      .filter((name) => name && name.toLowerCase() !== 'unassigned'),
  )]
  const lines = [
    `*${shopName.trim().toUpperCase()}*`,
    `Bill No: ${bill.billNumber}`,
    `Date: ${formatReceiptDate(bill.createdAt)}`,
  ]

  if (workerNames.length > 0) {
    lines.push(`Served By: ${workerNames.join(', ')}`)
  }

  lines.push(
    '------------------------',
    ...bill.items.map(
      (item, index) =>
        `${index + 1}. ${item.name} x ${item.quantity} = LKR ${formatLkr(item.rowTotal)}`,
    ),
    '------------------------',
    `*TOTAL: LKR ${formatLkr(bill.grandTotal)}*`,
    '',
    'Thank you for shopping with us!',
  )

  return lines.join('\n')
}

export function openWhatsAppBill(
  bill: Bill,
  shopName: string,
  customerPhone?: string,
): void {
  const message = encodeURIComponent(formatReadableReceiptText(bill, shopName))
  const phone = customerPhone?.trim() ? formatWhatsAppPhone(customerPhone) : ''
  const url = phone
    ? `https://wa.me/${phone}?text=${message}`
    : `https://wa.me/?text=${message}`
  window.open(url, '_blank', 'noopener,noreferrer')
}

export function openSmsBill(
  bill: Bill,
  shopName: string,
  customerPhone?: string,
): void {
  const message = encodeURIComponent(formatReadableReceiptText(bill, shopName))
  const phone = customerPhone?.trim() ? formatSmsPhone(customerPhone) : ''
  window.open(`sms:${phone}?body=${message}`, '_blank', 'noopener,noreferrer')
}
