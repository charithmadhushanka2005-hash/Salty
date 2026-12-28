import type { Bill } from '../types'
import { formatFooterForSms, formatFooterForWhatsApp } from './billFooterFormat'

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

export interface ReceiptMessageOptions {
  footerText?: string | null
  channel?: 'whatsapp' | 'sms'
}

export function formatReadableReceiptText(
  bill: Bill,
  shopName: string,
  options: ReceiptMessageOptions = {},
): string {
  const channel = options.channel ?? 'whatsapp'
  const formattedFooter = channel === 'sms'
    ? formatFooterForSms(options.footerText)
    : formatFooterForWhatsApp(options.footerText)
  const workerNames = [...new Set(
    bill.items
      .map((item) => item.workerName.trim())
      .filter((name) => name && name.toLowerCase() !== 'unassigned'),
  )]
  const shopHeader = channel === 'sms'
    ? shopName.trim().toUpperCase()
    : `*${shopName.trim().toUpperCase()}*`
  const lines = [
    shopHeader,
    bill.is_exchange ? 'EXCHANGE RECEIPT' : `Bill No: ${bill.billNumber}`,
    ...(bill.is_exchange ? [`Bill No: ${bill.billNumber}`] : []),
    ...(bill.is_exchange && bill.original_bill_number
      ? [`Original Bill: ${bill.original_bill_number}`]
      : []),
    `Date: ${formatReceiptDate(bill.createdAt)}`,
  ]

  if (workerNames.length > 0) {
    lines.push(`Served By: ${workerNames.join(', ')}`)
  }

  if (bill.is_exchange) {
    const returnedItems = bill.returned_items ?? []
    const returnCredit = bill.return_credit_amount ?? 0
    const newItemsTotal = bill.new_items_total ?? bill.grandTotal
    const unusedCredit = Math.max(0, returnCredit - newItemsTotal)

    lines.push(
      '------------------------',
      'Returned Items:',
      ...returnedItems.map(
        (item, index) =>
          `${index + 1}. ${item.item_name} (${item.item_code}) x ${item.quantity} = -LKR ${formatLkr(item.line_total)}`,
      ),
      `Return Credit: -LKR ${formatLkr(returnCredit)}`,
      '------------------------',
      'New Items:',
      ...bill.items.map(
        (item, index) =>
          `${index + 1}. ${item.name} (${item.code}) x ${item.quantity} = LKR ${formatLkr(item.rowTotal)}`,
      ),
      `New Items Total: LKR ${formatLkr(newItemsTotal)}`,
      '------------------------',
    )
    if (unusedCredit > 0) {
      lines.push(`No Cash Refund — Unused Credit: LKR ${formatLkr(unusedCredit)}`)
    }
    const extraPaidLine = `EXTRA PAID: LKR ${formatLkr(bill.grandTotal)}`
    lines.push(
      channel === 'sms' ? extraPaidLine : `*${extraPaidLine}*`,
      '',
      formattedFooter,
    )
    return lines.join('\n')
  }

  const totalLine = `TOTAL: LKR ${formatLkr(bill.grandTotal)}`
  lines.push(
    '------------------------',
    ...bill.items.map(
      (item, index) =>
        `${index + 1}. ${item.name} x ${item.quantity} = LKR ${formatLkr(item.rowTotal)}`,
    ),
    '------------------------',
    channel === 'sms' ? totalLine : `*${totalLine}*`,
    '',
    formattedFooter,
  )

  return lines.join('\n')
}

export function openWhatsAppBill(
  bill: Bill,
  shopName: string,
  customerPhone?: string,
  footerText?: string | null,
): void {
  const message = encodeURIComponent(
    formatReadableReceiptText(bill, shopName, { footerText, channel: 'whatsapp' }),
  )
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
  footerText?: string | null,
): void {
  const message = encodeURIComponent(
    formatReadableReceiptText(bill, shopName, { footerText, channel: 'sms' }),
  )
  const phone = customerPhone?.trim() ? formatSmsPhone(customerPhone) : ''
  window.open(`sms:${phone}?body=${message}`, '_blank', 'noopener,noreferrer')
}
