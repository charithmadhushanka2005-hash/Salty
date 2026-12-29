import type { Bill, ReceiptAlign, ReceiptSettings } from '../types'
import {
  DEFAULT_BILL_FOOTER_TEXT,
  parseFooterLines,
  type FooterTextSpan,
} from './billFooterFormat'
import type { DevicePrinterSettings, ReceiptPaperWidth } from './printerSettings'

export interface PrintableThermalBillItem {
  code: string
  name: string
  quantity: number
  sellingPrice: number
  workerName: string
  rowTotal: number
}

export interface PrintableThermalReturnItem {
  item_code: string
  item_name: string
  quantity: number
  unit_price: number
  line_total: number
}

export interface PrintableThermalBill {
  billNumber: string
  createdAt: string
  customerName: string
  customerPhone?: string | null
  paymentMethod: Bill['paymentMethod']
  grandTotal: number
  is_exchange?: boolean
  original_bill_number?: string | null
  return_credit_amount?: number
  new_items_total?: number
  items: PrintableThermalBillItem[]
  returned_items?: PrintableThermalReturnItem[]
  discountAmount?: number
  paidAmount?: number
  balanceAmount?: number
}

export interface ThermalBillPrintOptions {
  bill: PrintableThermalBill
  shopName: string
  receiptSettings?: ReceiptSettings | null
  deviceSettings: DevicePrinterSettings
}

export interface ThermalTestPrintOptions {
  shopName: string
  receiptSettings?: ReceiptSettings | null
  deviceSettings: DevicePrinterSettings
}

export function getReceiptColumnWidth(paperWidth: ReceiptPaperWidth): number {
  return paperWidth === '58mm' ? 32 : 48
}

export function toAsciiSafe(input: string | null | undefined): string {
  if (!input) return ''
  return input
    .replace(/\u00A0/g, ' ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u00D7/g, 'x')
    .replace(/\u2022/g, '-')
    .replace(/[^\x20-\x7E\n]/g, '')
}

export function normalizeBillBarcodeValue(billNumber: string): string {
  return toAsciiSafe(billNumber).trim().toUpperCase().replace(/\s+/g, '')
}

function formatAmount(value: number): string {
  const safe = Number.isFinite(value) ? value : 0
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe)
}

function formatReceiptDateTime(value: string): string {
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime())) return toAsciiSafe(value)
  const local = new Date(parsed.getTime() - parsed.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')
  return local
}

export function wrapPlainText(text: string, maxWidth: number): string[] {
  const safe = toAsciiSafe(text).replace(/\s+/g, ' ').trim()
  if (!safe) return []
  const words = safe.split(' ')
  const lines: string[] = []
  let current = ''

  for (const word of words) {
    if (word.length > maxWidth) {
      if (current) {
        lines.push(current)
        current = ''
      }
      for (let i = 0; i < word.length; i += maxWidth) {
        lines.push(word.slice(i, i + maxWidth))
      }
      continue
    }
    if (!current) {
      current = word
    } else if (current.length + 1 + word.length <= maxWidth) {
      current = `${current} ${word}`
    } else {
      lines.push(current)
      current = word
    }
  }
  if (current) lines.push(current)
  return lines
}

function formatItemPricingLine(
  unitPrice: number,
  quantity: number,
  lineTotal: number,
  width: number,
  options?: { negative?: boolean; multiplySymbol?: string },
): { escPosLines: string[]; displayText: string; fitsSingleLine: boolean } {
  const negPrefix = options?.negative ? '-' : ''
  const unitStr = formatAmount(unitPrice)
  const totalStr = `${negPrefix}${formatAmount(lineTotal)}`
  const qtyStr = String(quantity)
  const asciiCore = `${unitStr} x ${qtyStr} = ${totalStr}`
  const displaySym = options?.multiplySymbol ?? '×'
  const displayCore = `${unitStr} ${displaySym} ${qtyStr} = ${totalStr}`

  if (asciiCore.length + 2 <= width) {
    return {
      escPosLines: [`  ${asciiCore}`],
      displayText: displayCore,
      fitsSingleLine: true,
    }
  }
  if (asciiCore.length <= width) {
    return {
      escPosLines: [asciiCore],
      displayText: displayCore,
      fitsSingleLine: true,
    }
  }
  return {
    escPosLines: [`${unitStr} x ${qtyStr}`, `= ${totalStr}`],
    displayText: displayCore,
    fitsSingleLine: false,
  }
}
function formatTwoColumnLine(left: string, right: string, width: number): string {
  const cleanLeft = toAsciiSafe(left)
  const cleanRight = toAsciiSafe(right)
  if (cleanLeft.length + cleanRight.length + 1 <= width) {
    const gap = width - cleanLeft.length - cleanRight.length
    return `${cleanLeft}${' '.repeat(gap)}${cleanRight}`
  }
  const availableLeft = Math.max(0, width - cleanRight.length - 1)
  if (availableLeft === 0) {
    return cleanRight.slice(0, width)
  }
  return `${cleanLeft.slice(0, availableLeft)} ${cleanRight}`
}

interface StyledAsciiSegment {
  text: string
  bold: boolean
}

function wrapStyledSpans(spans: FooterTextSpan[], maxWidth: number): StyledAsciiSegment[][] {
  if (spans.length === 0) return [[]]

  const tokens: Array<{ text: string; bold: boolean; isSpace: boolean }> = []
  for (const span of spans) {
    const ascii = toAsciiSafe(span.text)
    if (!ascii) continue
    const bold = span.style === 'bold' || span.style === 'bolditalic'
    const parts = ascii.match(/\S+|\s+/g) ?? []
    for (const part of parts) {
      tokens.push({
        text: part,
        bold,
        isSpace: part.trim().length === 0,
      })
    }
  }

  const lines: StyledAsciiSegment[][] = []
  let currentLine: StyledAsciiSegment[] = []
  let currentLen = 0

  const pushSegment = (line: StyledAsciiSegment[], text: string, bold: boolean) => {
    if (!text) return
    const last = line[line.length - 1]
    if (last && last.bold === bold) {
      last.text += text
    } else {
      line.push({ text, bold })
    }
  }

  const flush = () => {
    while (currentLine.length > 0 && currentLine[currentLine.length - 1].text.trim().length === 0) {
      currentLine.pop()
    }
    if (currentLine.length > 0) {
      const last = currentLine[currentLine.length - 1]
      last.text = last.text.replace(/[ \t]+$/g, '')
    }
    lines.push(currentLine)
    currentLine = []
    currentLen = 0
  }

  for (const token of tokens) {
    if (token.isSpace && currentLen === 0) continue

    if (!token.isSpace && currentLen > 0 && currentLen + token.text.length > maxWidth) {
      flush()
    }

    if (!token.isSpace && token.text.length > maxWidth) {
      let idx = 0
      while (idx < token.text.length) {
        const take = Math.min(maxWidth - currentLen, token.text.length - idx)
        pushSegment(currentLine, token.text.slice(idx, idx + take), token.bold)
        currentLen += take
        idx += take
        if (currentLen >= maxWidth) flush()
      }
      continue
    }

    if (token.isSpace && currentLen + token.text.length > maxWidth) {
      flush()
      continue
    }

    pushSegment(currentLine, token.text, token.bold)
    currentLen += token.text.length
  }

  if (currentLine.length > 0 || lines.length === 0) {
    flush()
  }

  return lines
}

function getCashierNames(bill: PrintableThermalBill): string {
  const names = [
    ...new Set(
      bill.items
        .map((item) => toAsciiSafe(item.workerName).trim())
        .filter((name) => name && name.toLowerCase() !== 'unassigned'),
    ),
  ]
  return names.join(', ')
}

function getPaymentLabel(bill: PrintableThermalBill): string {
  if (bill.is_exchange && bill.grandTotal === 0) return 'NO PAY'
  return bill.paymentMethod === 'card' ? 'CARD' : 'CASH'
}

export interface ThermalReceiptLinesSnapshot {
  width: number
  headerShopLines: string[]
  headerAddressLines: string[]
  headerPhoneLine: string | null
  metaLines: string[]
  itemBlocks: Array<{
    heading?: string
    lines: Array<{
      nameLines: string[]
      detailLine: string
      detailLines: string[]
      detailDisplayLine: string
      detailFitsSingleLine: boolean
    }>
    subtotalLine?: string
    subtotalLabel?: string
    subtotalValue?: string
  }>
  totalLines: Array<{
    text: string
    bold: boolean
    label?: string
    value?: string
  }>
  footerAlign: ReceiptAlign
  footerLines: StyledAsciiSegment[][]
  barcodeValue: string | null
  plainLines: string[]
}

export function buildThermalReceiptLines(options: ThermalBillPrintOptions): ThermalReceiptLinesSnapshot {
  const { bill, shopName, receiptSettings, deviceSettings } = options
  const width = getReceiptColumnWidth(deviceSettings.receiptPrinter.paperWidth)
  const divider = '-'.repeat(width)

  const headerShopLines = wrapPlainText(shopName.trim().toUpperCase() || 'SALTY', width)
  const addressRaw = deviceSettings.receiptHeader.address
  const headerAddressLines = addressRaw
    ? addressRaw
      .split('\n')
      .flatMap((line) => wrapPlainText(line, width))
      .slice(0, 4)
    : []
  const phoneClean = toAsciiSafe(deviceSettings.receiptHeader.phone).trim()
  const headerPhoneLine = phoneClean ? `Tel: ${phoneClean}`.slice(0, width) : null

  const metaLines: string[] = []
  if (bill.is_exchange) {
    metaLines.push('EXCHANGE RECEIPT')
  }
  metaLines.push(...wrapPlainText(`Bill: #${bill.billNumber}`, width))
  if (bill.is_exchange && bill.original_bill_number) {
    metaLines.push(...wrapPlainText(`Orig Bill: #${bill.original_bill_number}`, width))
  }
  metaLines.push(...wrapPlainText(`Date: ${formatReceiptDateTime(bill.createdAt)}`, width))
  const cashier = getCashierNames(bill)
  if (cashier) {
    metaLines.push(...wrapPlainText(`Cashier: ${cashier}`, width))
  }
  const customerName = toAsciiSafe(bill.customerName).trim()
  if (customerName) {
    metaLines.push(...wrapPlainText(`Customer: ${customerName}`, width))
  }
  const customerPhone = toAsciiSafe(bill.customerPhone ?? '').trim()
  if (customerPhone) {
    metaLines.push(...wrapPlainText(`Phone: ${customerPhone}`, width))
  }

  const itemBlocks: ThermalReceiptLinesSnapshot['itemBlocks'] = []
  if (bill.is_exchange) {
    const returnedItems = bill.returned_items ?? []
    const returnCredit = bill.return_credit_amount ?? 0
    const newItemsTotal = bill.new_items_total ?? bill.grandTotal

    itemBlocks.push({
      heading: 'RETURNED ITEMS',
      lines: returnedItems.map((item) => {
        const code = toAsciiSafe(item.item_code).toUpperCase()
        const nameText = code ? `${item.item_name} (${code})` : item.item_name
        const pricing = formatItemPricingLine(item.unit_price, item.quantity, item.line_total, width, {
          negative: true,
        })
        return {
          nameLines: wrapPlainText(nameText, width),
          detailLine: pricing.escPosLines[0] ?? '',
          detailLines: pricing.escPosLines,
          detailDisplayLine: pricing.displayText,
          detailFitsSingleLine: pricing.fitsSingleLine,
        }
      }),
      subtotalLine: formatTwoColumnLine('Return Credit', `-${formatAmount(returnCredit)}`, width),
      subtotalLabel: 'Return Credit',
      subtotalValue: `-${formatAmount(returnCredit)}`,
    })

    itemBlocks.push({
      heading: 'NEW ITEMS',
      lines: bill.items.map((item) => {
        const code = toAsciiSafe(item.code).toUpperCase()
        const nameText = code ? `${item.name} (${code})` : item.name
        const pricing = formatItemPricingLine(item.sellingPrice, item.quantity, item.rowTotal, width)
        return {
          nameLines: wrapPlainText(nameText, width),
          detailLine: pricing.escPosLines[0] ?? '',
          detailLines: pricing.escPosLines,
          detailDisplayLine: pricing.displayText,
          detailFitsSingleLine: pricing.fitsSingleLine,
        }
      }),
      subtotalLine: formatTwoColumnLine('New Items Total', formatAmount(newItemsTotal), width),
      subtotalLabel: 'New Items Total',
      subtotalValue: formatAmount(newItemsTotal),
    })
  } else {
    itemBlocks.push({
      lines: bill.items.map((item) => {
        const code = toAsciiSafe(item.code).toUpperCase()
        const nameText = code ? `${item.name} (${code})` : item.name
        const pricing = formatItemPricingLine(item.sellingPrice, item.quantity, item.rowTotal, width)
        return {
          nameLines: wrapPlainText(nameText, width),
          detailLine: pricing.escPosLines[0] ?? '',
          detailLines: pricing.escPosLines,
          detailDisplayLine: pricing.displayText,
          detailFitsSingleLine: pricing.fitsSingleLine,
        }
      }),
    })
  }

  const totalLines: ThermalReceiptLinesSnapshot['totalLines'] = []
  const pushTwoColTotal = (label: string, value: string, bold = false) => {
    totalLines.push({
      text: formatTwoColumnLine(label, value, width),
      bold,
      label,
      value,
    })
  }
  const discountAmount = typeof bill.discountAmount === 'number' && Number.isFinite(bill.discountAmount)
    ? Math.max(0, bill.discountAmount)
    : 0

  if (bill.is_exchange) {
    const returnCredit = bill.return_credit_amount ?? 0
    const newItemsTotal = bill.new_items_total ?? bill.grandTotal
    const unusedCredit = Math.max(0, returnCredit - newItemsTotal)
    pushTwoColTotal('Subtotal', formatAmount(newItemsTotal))
    pushTwoColTotal('Return Credit', `-${formatAmount(returnCredit)}`)
    if (discountAmount > 0) {
      pushTwoColTotal('Discount', `-${formatAmount(discountAmount)}`)
    }
    if (unusedCredit > 0) {
      for (const line of wrapPlainText(
        `No Cash Refund - Unused Credit: LKR ${formatAmount(unusedCredit)}`,
        width,
      )) {
        totalLines.push({ text: line, bold: false })
      }
    }
    pushTwoColTotal('EXTRA PAID (LKR)', formatAmount(bill.grandTotal), true)
  } else {
    const subtotal = bill.grandTotal + discountAmount
    pushTwoColTotal('Subtotal', formatAmount(subtotal))
    if (discountAmount > 0) {
      pushTwoColTotal('Discount', `-${formatAmount(discountAmount)}`)
    }
    pushTwoColTotal('TOTAL (LKR)', formatAmount(bill.grandTotal), true)
  }

  pushTwoColTotal('Payment', getPaymentLabel(bill))

  if (typeof bill.paidAmount === 'number' && Number.isFinite(bill.paidAmount) && bill.paidAmount > 0) {
    pushTwoColTotal('Paid', formatAmount(bill.paidAmount))
    const balance =
      typeof bill.balanceAmount === 'number' && Number.isFinite(bill.balanceAmount)
        ? bill.balanceAmount
        : Math.max(0, bill.paidAmount - bill.grandTotal)
    pushTwoColTotal('Balance', formatAmount(balance))
  }

  const effectiveFooter = receiptSettings?.effective_bill_footer_text?.trim() || DEFAULT_BILL_FOOTER_TEXT
  const footerAlign: ReceiptAlign = receiptSettings?.bill_footer_align === 'left' ? 'left' : 'center'
  const parsedFooter = parseFooterLines(effectiveFooter)
  const footerLines = parsedFooter.flatMap((line) => wrapStyledSpans(line.spans, width))

  const normalizedBarcode = normalizeBillBarcodeValue(bill.billNumber)
  const barcodeValue =
    deviceSettings.receiptPrinter.printBillBarcode && normalizedBarcode.length > 0
      ? normalizedBarcode
      : null

  const plainLines: string[] = [
    ...headerShopLines,
    ...headerAddressLines,
    ...(headerPhoneLine ? [headerPhoneLine] : []),
    divider,
    ...metaLines,
    divider,
    ...itemBlocks.flatMap((block, idx) => [
      ...(idx > 0 ? [divider] : []),
      ...(block.heading ? [block.heading] : []),
      ...block.lines.flatMap((entry) => [...entry.nameLines, ...entry.detailLines]),
      ...(block.subtotalLine ? [block.subtotalLine] : []),
    ]),
    divider,
    ...totalLines.map((line) => line.text),
    divider,
    ...footerLines.map((segs) => segs.map((s) => s.text).join('')),
  ]

  return {
    width,
    headerShopLines,
    headerAddressLines,
    headerPhoneLine,
    metaLines,
    itemBlocks,
    totalLines,
    footerAlign,
    footerLines,
    barcodeValue,
    plainLines,
  }
}

export function buildThermalEscPosBytes(options: ThermalBillPrintOptions): Uint8Array {
  const layout = buildThermalReceiptLines(options)
  const divider = '-'.repeat(layout.width)
  const bytes: number[] = []

  const push = (...values: number[]) => {
    for (const v of values) bytes.push(v & 0xff)
  }
  const pushAscii = (text: string) => {
    const clean = toAsciiSafe(text)
    for (let i = 0; i < clean.length; i += 1) {
      bytes.push(clean.charCodeAt(i) & 0x7f)
    }
  }
  const pushLine = (text: string) => {
    pushAscii(text)
    push(0x0a)
  }
  const setAlign = (align: 'left' | 'center' | 'right') => {
    push(0x1b, 0x61, align === 'center' ? 1 : align === 'right' ? 2 : 0)
  }
  const setBold = (enabled: boolean) => {
    push(0x1b, 0x45, enabled ? 1 : 0)
  }
  const setDoubleHeight = (enabled: boolean) => {
    push(0x1d, 0x21, enabled ? 0x01 : 0x00)
  }

  // Initialize printer (ESC @)
  push(0x1b, 0x40)

  // Header (centered, bold double-height shop name + optional plain-text lines)
  setAlign('center')
  setBold(true)
  setDoubleHeight(true)
  for (const line of layout.headerShopLines) {
    pushLine(line)
  }
  setDoubleHeight(false)
  setBold(false)
  for (const line of layout.headerAddressLines) {
    pushLine(line)
  }
  if (layout.headerPhoneLine) {
    pushLine(layout.headerPhoneLine)
  }

  setAlign('left')
  pushLine(divider)

  // Bill Metadata
  for (const line of layout.metaLines) {
    pushLine(line)
  }

  pushLine(divider)

  // Line Items
  layout.itemBlocks.forEach((block, blockIndex) => {
    if (blockIndex > 0) pushLine(divider)
    if (block.heading) {
      setBold(true)
      pushLine(block.heading)
      setBold(false)
    }
    for (const item of block.lines) {
      for (const nameLine of item.nameLines) {
        pushLine(nameLine)
      }
      for (const detailLine of item.detailLines) {
        pushLine(detailLine)
      }
    }
    if (block.subtotalLine) {
      setBold(true)
      pushLine(block.subtotalLine)
      setBold(false)
    }
  })

  pushLine(divider)

  // Totals
  for (const line of layout.totalLines) {
    if (line.bold) setBold(true)
    pushLine(line.text)
    if (line.bold) setBold(false)
  }

  pushLine(divider)

  // Custom Footer (bold preserved via ESC E, italic/strike markers cleanly stripped)
  setAlign(layout.footerAlign)
  for (const segments of layout.footerLines) {
    let boldActive = false
    for (const seg of segments) {
      if (seg.bold !== boldActive) {
        setBold(seg.bold)
        boldActive = seg.bold
      }
      pushAscii(seg.text)
    }
    if (boldActive) setBold(false)
    push(0x0a)
  }

  // Bottom Scannable Code 128 Bill Barcode
  if (layout.barcodeValue) {
    const data = layout.barcodeValue
    push(0x0a)
    setAlign('center')
    push(0x1d, 0x48, 0x02) // GS H 2 -> HRI below barcode
    push(0x1d, 0x68, 0x38) // GS h 56 -> barcode height
    push(0x1d, 0x77, 0x02) // GS w 2 -> module width
    push(0x1d, 0x6b, 0x49, data.length + 2, 0x7b, 0x42) // GS k 73 <len> {B<data>
    pushAscii(data)
    push(0x0a)
  }

  // Feed paper cleanly past tear bar
  setAlign('left')
  push(0x0a, 0x0a, 0x0a)

  // Optional RJ11 Cash Drawer kick pulse (ESC p 0 25 250)
  if (options.deviceSettings.receiptPrinter.openCashDrawer) {
    push(0x1b, 0x70, 0x00, 0x19, 0xfa)
  }

  // Optional Partial Auto-Cut (GS V 66 0)
  if (options.deviceSettings.receiptPrinter.autoCut) {
    push(0x1d, 0x56, 0x42, 0x00)
  }

  return new Uint8Array(bytes)
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function sendViaRawBtEscPos(bytes: Uint8Array): void {
  const base64 = bytesToBase64(bytes)
  const link = document.createElement('a')
  link.href = `rawbt:base64,${base64}`
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  try {
    link.click()
  } finally {
    window.setTimeout(() => {
      link.remove()
    }, 1000)
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildFooterHtml(receiptSettings: ReceiptSettings | null | undefined): {
  align: ReceiptAlign
  html: string
} {
  const effectiveFooter = receiptSettings?.effective_bill_footer_text?.trim() || DEFAULT_BILL_FOOTER_TEXT
  const align: ReceiptAlign = receiptSettings?.bill_footer_align === 'left' ? 'left' : 'center'
  const lines = parseFooterLines(effectiveFooter)
  const html = lines
    .map((line) => {
      if (line.spans.length === 0) return '<div class="r-spacer"></div>'
      const inner = line.spans
        .map((span) => {
          const isBold = span.style === 'bold' || span.style === 'bolditalic'
          const isItalic = span.style === 'italic' || span.style === 'bolditalic'
          const styles = [
            `font-weight:${isBold ? 700 : 400}`,
            `font-style:${isItalic ? 'italic' : 'normal'}`,
            span.strike ? 'text-decoration:line-through' : 'text-decoration:none',
          ].join(';')
          return `<span style="${styles}">${escapeHtml(toAsciiSafe(span.text))}</span>`
        })
        .join('')
      return `<div>${inner}</div>`
    })
    .join('')
  return { align, html }
}

async function generateCode128SvgMarkup(barcodeValue: string, paperWidth: ReceiptPaperWidth): Promise<string> {
  const { default: JsBarcode } = await import('jsbarcode')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  JsBarcode(svg, barcodeValue, {
    format: 'CODE128',
    background: '#FFFFFF',
    lineColor: '#000000',
    displayValue: true,
    fontSize: 12,
    height: 48,
    width: paperWidth === '58mm' ? 1.35 : 1.65,
    margin: 10,
  })
  svg.setAttribute('style', 'max-width:100%;height:auto;display:block;margin:0 auto;')
  return new XMLSerializer().serializeToString(svg)
}

async function printViaBrowserIframe(options: ThermalBillPrintOptions): Promise<void> {
  const { paperWidth } = options.deviceSettings.receiptPrinter
  const layout = buildThermalReceiptLines(options)
  const divider = '-'.repeat(layout.width)
  const footer = buildFooterHtml(options.receiptSettings)
  const barcodeSvg = layout.barcodeValue
    ? await generateCode128SvgMarkup(layout.barcodeValue, paperWidth)
    : ''

  const widthCss = paperWidth === '58mm' ? '58mm' : '80mm'
  const bodyWidthCss = paperWidth === '58mm' ? '54mm' : '74mm'
  const fontSizePt = paperWidth === '58mm' ? '8.5pt' : '9.5pt'
  const shopSizePt = paperWidth === '58mm' ? '12pt' : '14pt'

  const headerHtml = [
    `<div class="r-shop">${layout.headerShopLines.map(escapeHtml).join('<br/>')}</div>`,
    ...layout.headerAddressLines.map((line) => `<div class="r-header-sub">${escapeHtml(line)}</div>`),
    layout.headerPhoneLine ? `<div class="r-header-sub">${escapeHtml(layout.headerPhoneLine)}</div>` : '',
  ].join('')

  const metaHtml = layout.metaLines.map((line) => `<div class="r-pre">${escapeHtml(line)}</div>`).join('')

  const itemsHtml = layout.itemBlocks
    .map((block, index) => {
      const sep = index > 0 ? `<div class="r-div">${divider}</div>` : ''
      const heading = block.heading ? `<div class="r-bold r-pre">${escapeHtml(block.heading)}</div>` : ''
      const rows = block.lines
        .map(
          (item) =>
            `${item.nameLines.map((l) => `<div class="r-pre">${escapeHtml(l)}</div>`).join('')}` +
            `<div class="r-item-pricing${item.detailFitsSingleLine ? ' is-nowrap' : ''}">${escapeHtml(item.detailDisplayLine)}</div>`,
        )
        .join('')
      const subtotal = block.subtotalLabel && block.subtotalValue !== undefined
        ? `<div class="r-total-row r-bold"><span class="r-lbl">${escapeHtml(block.subtotalLabel)}</span><span class="r-val">${escapeHtml(block.subtotalValue)}</span></div>`
        : block.subtotalLine
          ? `<div class="r-bold r-pre">${escapeHtml(block.subtotalLine)}</div>`
          : ''
      return `${sep}${heading}${rows}${subtotal}`
    })
    .join('')

  const totalsHtml = layout.totalLines
    .map((line) => {
      if (line.label !== undefined && line.value !== undefined) {
        return `<div class="r-total-row${line.bold ? ' r-bold' : ''}"><span class="r-lbl">${escapeHtml(line.label)}</span><span class="r-val">${escapeHtml(line.value)}</span></div>`
      }
      return `<div class="r-pre${line.bold ? ' r-bold' : ''}">${escapeHtml(line.text)}</div>`
    })
    .join('')

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Receipt ${escapeHtml(options.bill.billNumber)}</title>
  <style>
    @page { size: ${widthCss} auto; margin: 0; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: ${widthCss};
      background: #FFFFFF !important;
      color: #000000 !important;
      font-family: "Courier New", Courier, monospace;
      font-size: ${fontSizePt};
      line-height: 1.28;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .r-ticket {
      width: ${bodyWidthCss};
      margin: 0 auto;
      padding: 3mm 0 6mm;
      background: #FFFFFF;
      color: #000000;
    }
    .r-shop {
      text-align: center;
      font-size: ${shopSizePt};
      font-weight: 700;
      line-height: 1.15;
      margin-bottom: 1.5mm;
      word-break: break-word;
    }
    .r-header-sub {
      text-align: center;
      font-size: ${fontSizePt};
      line-height: 1.22;
      word-break: break-word;
    }
    .r-div {
      white-space: pre;
      overflow: hidden;
      margin: 1.2mm 0;
    }
    .r-pre {
      white-space: pre-wrap;
      word-break: break-word;
    }
    .r-item-pricing {
      padding-left: 2ch;
      white-space: normal;
      word-break: break-word;
    }
    .r-item-pricing.is-nowrap {
      white-space: nowrap;
      overflow: hidden;
    }
    .r-total-row {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
      white-space: nowrap;
    }
    .r-total-row .r-lbl {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .r-total-row .r-val {
      flex: 0 0 auto;
      text-align: right;
    }
    .r-bold {
      font-weight: 700;
    }
    .r-footer {
      text-align: ${footer.align};
      word-break: break-word;
      margin-top: 1mm;
    }
    .r-spacer {
      height: 0.7em;
    }
    .r-barcode {
      margin-top: 2.5mm;
      text-align: center;
      background: #FFFFFF;
    }
  </style>
</head>
<body>
  <div class="r-ticket">
    ${headerHtml}
    <div class="r-div">${divider}</div>
    ${metaHtml}
    <div class="r-div">${divider}</div>
    ${itemsHtml}
    <div class="r-div">${divider}</div>
    ${totalsHtml}
    <div class="r-div">${divider}</div>
    <div class="r-footer">${footer.html}</div>
    ${barcodeSvg ? `<div class="r-barcode">${barcodeSvg}</div>` : ''}
  </div>
</body>
</html>`

  const iframe = document.createElement('iframe')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.style.position = 'fixed'
  iframe.style.right = '0'
  iframe.style.bottom = '0'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.style.visibility = 'hidden'
  document.body.appendChild(iframe)

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    window.setTimeout(() => {
      iframe.remove()
    }, 300)
  }

  const doc = iframe.contentDocument || iframe.contentWindow?.document
  if (!doc || !iframe.contentWindow) {
    iframe.remove()
    throw new Error('Could not open the print frame in this browser.')
  }

  doc.open()
  doc.write(html)
  doc.close()

  const win = iframe.contentWindow
  win.addEventListener('afterprint', cleanup, { once: true })

  return new Promise<void>((resolve, reject) => {
    window.setTimeout(() => {
      try {
        win.focus()
        win.print()
        resolve()
      } catch {
        cleanup()
        reject(new Error('Could not trigger browser print.'))
      } finally {
        // Fallback cleanup for browsers that do not reliably fire afterprint on iframes.
        window.setTimeout(cleanup, 60_000)
      }
    }, 120)
  })
}

export function createSampleTestBill(): PrintableThermalBill {
  return {
    billNumber: 'BILL-10001',
    createdAt: new Date().toISOString(),
    customerName: 'Sample Customer',
    customerPhone: '',
    paymentMethod: 'cash',
    grandTotal: 4700,
    is_exchange: false,
    items: [
      {
        code: 'DE001',
        name: 'Cotton Denim Jeans',
        quantity: 1,
        sellingPrice: 3500,
        workerName: 'Cashier',
        rowTotal: 3500,
      },
      {
        code: 'SH002',
        name: 'Classic Polo Shirt',
        quantity: 1,
        sellingPrice: 1200,
        workerName: 'Cashier',
        rowTotal: 1200,
      },
    ],
  }
}

export async function printThermalBill(options: ThermalBillPrintOptions): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Thermal printing is only available in the browser.')
  }
  if (options.deviceSettings.receiptPrinter.engine === 'rawbt_escpos') {
    const bytes = buildThermalEscPosBytes(options)
    sendViaRawBtEscPos(bytes)
    return
  }
  await printViaBrowserIframe(options)
}

export async function printTestThermalReceipt(options: ThermalTestPrintOptions): Promise<void> {
  await printThermalBill({
    bill: createSampleTestBill(),
    shopName: options.shopName,
    receiptSettings: options.receiptSettings,
    deviceSettings: options.deviceSettings,
  })
}
