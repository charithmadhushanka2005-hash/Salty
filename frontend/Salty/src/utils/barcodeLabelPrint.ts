import type { LabelDarkness, LabelPrinterSettings } from './printerSettings'

export interface BarcodeLabelItem {
  itemId: number
  code: string
  name: string
  sellingPrice: number
  quantity: number
  bottomText: string
  bottomBold: boolean
  bottomUppercase: boolean
}

export interface PrintBarcodeLabelsOptions {
  items: BarcodeLabelItem[]
  shopName: string
  labelSettings: LabelPrinterSettings
}

const DOTS_PER_MM = 8 // 203 DPI

const DARKNESS_TO_TSPL_DENSITY: Record<LabelDarkness, number> = {
  low: 6,
  medium: 10,
  high: 14,
}

export function sanitizeTsplText(input: string | null | undefined): string {
  if (!input) return ''
  return input
    .replace(/\u00A0/g, ' ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, "'")
    .replace(/"/g, "'")
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u00D7/g, 'x')
    .replace(/\u2022/g, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeLabelBarcodeValue(code: string): string {
  return sanitizeTsplText(code).toUpperCase().replace(/\s+/g, '')
}

function formatStickerPrice(value: number): string {
  const safe = Number.isFinite(value) ? value : 0
  return `LKR ${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe)}`
}

function trimToMaxChars(text: string, maxChars: number): string {
  const clean = sanitizeTsplText(text)
  if (clean.length <= maxChars) return clean
  return maxChars > 1 ? clean.slice(0, maxChars - 1).trimEnd() + '.' : clean.slice(0, maxChars)
}

function formatNumberMm(val: number): string {
  const rounded = Math.round(val * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : String(rounded)
}

export function pairTwoUpLabels(
  items: BarcodeLabelItem[],
): Array<[BarcodeLabelItem, BarcodeLabelItem | null]> {
  const flat: BarcodeLabelItem[] = []
  for (const item of items) {
    const qty = Math.max(0, Math.floor(Number.isFinite(item.quantity) ? item.quantity : 0))
    for (let i = 0; i < qty; i += 1) {
      flat.push({ ...item, quantity: 1 })
    }
  }
  const rows: Array<[BarcodeLabelItem, BarcodeLabelItem | null]> = []
  for (let i = 0; i < flat.length; i += 2) {
    rows.push([flat[i], flat[i + 1] ?? null])
  }
  return rows
}

function estimateCenteredTextX(slotX: number, slotWidthDots: number, text: string, charWidthDots: number): number {
  const textWidth = text.length * charWidthDots
  return Math.max(slotX + 8, slotX + Math.round((slotWidthDots - textWidth) / 2))
}

function estimateCode128Dots(value: string, narrow: number): number {
  // Code 128B: Start (11) + N chars (11 each) + Checksum (11) + Stop (13)
  return (value.length * 11 + 35) * narrow
}

function renderTsplSlot(
  lines: string[],
  item: BarcodeLabelItem,
  shopName: string,
  slotX: number,
  labelSettings: LabelPrinterSettings,
): void {
  const slotW = Math.round(labelSettings.labelWidthMm * DOTS_PER_MM)
  const slotH = Math.round(labelSettings.labelHeightMm * DOTS_PER_MM)
  const topPad = 10
  const bottomPad = 10
  const usableW = Math.max(80, slotW - 16)
  const maxCharsFont1 = Math.max(8, Math.floor(usableW / 8))
  const maxCharsFont2 = Math.max(6, Math.floor(usableW / 12))

  let cursorY = topPad
  const safeShop = sanitizeTsplText(shopName).toUpperCase()
  const safeName = sanitizeTsplText(item.name)
  const barcodeVal = normalizeLabelBarcodeValue(item.code)
  const showPrice = labelSettings.showPrice && Number.isFinite(item.sellingPrice) && item.sellingPrice > 0
  const rawBottom = sanitizeTsplText(item.bottomText).slice(0, 32)
  const bottomText = item.bottomUppercase ? rawBottom.toUpperCase() : rawBottom

  // Reserve vertical space at the bottom for human-readable code, price, and bottom text.
  const codeLineH = 16
  const priceLineH = showPrice ? 20 : 0
  const bottomLineH = bottomText ? 16 : 0
  const bottomReserve = codeLineH + priceLineH + bottomLineH + bottomPad

  if (labelSettings.showShopName && safeShop) {
    const line = trimToMaxChars(safeShop, maxCharsFont2)
    const x = estimateCenteredTextX(slotX, slotW, line, 12)
    lines.push(`TEXT ${x},${cursorY},"2",0,1,1,"${line}"`)
    cursorY += 20
  }

  if (safeName) {
    const line = trimToMaxChars(safeName, maxCharsFont1)
    const x = estimateCenteredTextX(slotX, slotW, line, 8)
    lines.push(`TEXT ${x},${cursorY},"1",0,1,1,"${line}"`)
    cursorY += 15
  }

  // Fit barcode cleanly inside remaining middle band with protected quiet zones.
  const barcodeAreaH = slotH - cursorY - bottomReserve - 4
  const barcodeHeight = Math.max(28, Math.min(84, barcodeAreaH))
  const narrow = 2
  const wide = 2
  const bcWidthDots = estimateCode128Dots(barcodeVal, narrow)
  const bcX = Math.max(slotX + 10, slotX + Math.round((slotW - bcWidthDots) / 2))

  lines.push(`BARCODE ${bcX},${cursorY},"128",${barcodeHeight},0,0,${narrow},${wide},"${barcodeVal}"`)
  cursorY += barcodeHeight + 4

  // Human-readable item code centered directly under bars.
  const codeX = estimateCenteredTextX(slotX, slotW, barcodeVal, 8)
  lines.push(`TEXT ${codeX},${cursorY},"1",0,1,1,"${barcodeVal}"`)
  cursorY += codeLineH

  if (showPrice) {
    const priceStr = trimToMaxChars(formatStickerPrice(item.sellingPrice), maxCharsFont2)
    const priceX = estimateCenteredTextX(slotX, slotW, priceStr, 12)
    // Double-strike slight offset for crisp thermal bold price.
    lines.push(`TEXT ${priceX},${cursorY},"2",0,1,1,"${priceStr}"`)
    lines.push(`TEXT ${priceX + 1},${cursorY},"2",0,1,1,"${priceStr}"`)
    cursorY += priceLineH
  }

  if (bottomText) {
    const bLine = trimToMaxChars(bottomText, maxCharsFont1)
    const bottomY = Math.max(cursorY, slotH - bottomPad - 12)
    const bX = estimateCenteredTextX(slotX, slotW, bLine, 8)
    lines.push(`TEXT ${bX},${bottomY},"1",0,1,1,"${bLine}"`)
    if (item.bottomBold) {
      lines.push(`TEXT ${bX + 1},${bottomY},"1",0,1,1,"${bLine}"`)
    }
  }
}

export function buildTsplCommands(
  items: BarcodeLabelItem[],
  shopName: string,
  labelSettings: LabelPrinterSettings,
): string {
  const validItems = items.filter(
    (item) => normalizeLabelBarcodeValue(item.code).length > 0 && Math.floor(item.quantity) > 0,
  )
  if (validItems.length === 0) return ''

  const isTwoUp = labelSettings.columns === 2
  const totalWidthMm = isTwoUp
    ? labelSettings.labelWidthMm * 2 + labelSettings.columnGapMm
    : labelSettings.labelWidthMm
  const density = DARKNESS_TO_TSPL_DENSITY[labelSettings.darkness] ?? 10
  const offsetXDots = Math.round(labelSettings.offsetXMm * DOTS_PER_MM)
  const offsetYDots = Math.round(labelSettings.offsetYMm * DOTS_PER_MM)

  const lines: string[] = [
    `SIZE ${formatNumberMm(totalWidthMm)} mm, ${formatNumberMm(labelSettings.labelHeightMm)} mm`,
    `GAP ${formatNumberMm(labelSettings.gapMm)} mm, 0 mm`,
    `DENSITY ${density}`,
    'SPEED 4',
    'DIRECTION 1',
    `REFERENCE ${offsetXDots},${offsetYDots}`,
  ]

  if (isTwoUp) {
    const rightSlotX = Math.round((labelSettings.labelWidthMm + labelSettings.columnGapMm) * DOTS_PER_MM)
    const pairs = pairTwoUpLabels(validItems)
    for (const [left, right] of pairs) {
      lines.push('CLS')
      renderTsplSlot(lines, left, shopName, 0, labelSettings)
      if (right !== null) {
        renderTsplSlot(lines, right, shopName, rightSlotX, labelSettings)
      }
      lines.push('PRINT 1,1')
    }
  } else {
    for (const item of validItems) {
      const qty = Math.max(1, Math.floor(item.quantity))
      lines.push('CLS')
      renderTsplSlot(lines, item, shopName, 0, labelSettings)
      lines.push(`PRINT 1,${qty}`)
    }
  }

  return `${lines.join('\r\n')}\r\n`
}

function asciiToBase64(text: string): string {
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i) & 0x7f
  }
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function sendViaRawBtTspl(tspl: string): void {
  const base64 = asciiToBase64(tspl)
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

async function generateStickerSvg(
  barcodeVal: string,
  labelSettings: LabelPrinterSettings,
): Promise<string> {
  const { default: JsBarcode } = await import('jsbarcode')
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const barHeight = Math.max(18, Math.min(36, Math.round(labelSettings.labelHeightMm * 1.15)))
  const barWidth = labelSettings.labelWidthMm <= 34 ? 1.1 : 1.4
  JsBarcode(svg, barcodeVal, {
    format: 'CODE128',
    background: '#FFFFFF',
    lineColor: '#000000',
    displayValue: false,
    height: barHeight,
    width: barWidth,
    margin: 4,
  })
  svg.setAttribute('style', 'max-width:94%;max-height:100%;height:auto;display:block;margin:0 auto;')
  return new XMLSerializer().serializeToString(svg)
}

function renderStickerSlotHtml(
  item: BarcodeLabelItem | null,
  svgMarkup: string,
  shopName: string,
  labelSettings: LabelPrinterSettings,
): string {
  if (item === null) {
    return '<div class="lbl-slot lbl-blank"></div>'
  }
  const barcodeVal = normalizeLabelBarcodeValue(item.code)
  const showPrice = labelSettings.showPrice && Number.isFinite(item.sellingPrice) && item.sellingPrice > 0
  const rawBottom = sanitizeTsplText(item.bottomText).slice(0, 32)
  const bottomText = item.bottomUppercase ? rawBottom.toUpperCase() : rawBottom

  return `<div class="lbl-slot">
    ${labelSettings.showShopName ? `<div class="lbl-shop">${escapeHtml(sanitizeTsplText(shopName).toUpperCase())}</div>` : ''}
    <div class="lbl-name">${escapeHtml(sanitizeTsplText(item.name))}</div>
    <div class="lbl-bc">${svgMarkup}</div>
    <div class="lbl-code">${escapeHtml(barcodeVal)}</div>
    ${showPrice ? `<div class="lbl-price">${escapeHtml(formatStickerPrice(item.sellingPrice))}</div>` : ''}
    ${bottomText ? `<div class="lbl-note" style="font-weight:${item.bottomBold ? 800 : 500};">${escapeHtml(bottomText)}</div>` : ''}
  </div>`
}

async function printLabelsViaBrowserIframe(options: PrintBarcodeLabelsOptions): Promise<void> {
  const { items, shopName, labelSettings } = options
  const validItems = items.filter(
    (item) => normalizeLabelBarcodeValue(item.code).length > 0 && Math.floor(item.quantity) > 0,
  )
  if (validItems.length === 0) {
    throw new Error('Add at least one barcode label to print.')
  }

  // Generate each unique item code SVG once.
  const svgCache = new Map<string, string>()
  for (const item of validItems) {
    const code = normalizeLabelBarcodeValue(item.code)
    if (!svgCache.has(code)) {
      svgCache.set(code, await generateStickerSvg(code, labelSettings))
    }
  }

  const isTwoUp = labelSettings.columns === 2
  const pageWidthMm = isTwoUp
    ? labelSettings.labelWidthMm * 2 + labelSettings.columnGapMm
    : labelSettings.labelWidthMm
  const pageHeightMm = labelSettings.labelHeightMm
  const pagesHtml: string[] = []

  if (isTwoUp) {
    const pairs = pairTwoUpLabels(validItems)
    for (const [left, right] of pairs) {
      const leftSvg = svgCache.get(normalizeLabelBarcodeValue(left.code)) ?? ''
      const rightSvg = right ? (svgCache.get(normalizeLabelBarcodeValue(right.code)) ?? '') : ''
      pagesHtml.push(
        `<div class="lbl-page is-2up">` +
          renderStickerSlotHtml(left, leftSvg, shopName, labelSettings) +
          `<div class="lbl-col-gap"></div>` +
          renderStickerSlotHtml(right, rightSvg, shopName, labelSettings) +
        `</div>`,
      )
    }
  } else {
    for (const item of validItems) {
      const qty = Math.max(1, Math.floor(item.quantity))
      const svg = svgCache.get(normalizeLabelBarcodeValue(item.code)) ?? ''
      for (let i = 0; i < qty; i += 1) {
        pagesHtml.push(
          `<div class="lbl-page">` +
            renderStickerSlotHtml(item, svg, shopName, labelSettings) +
          `</div>`,
        )
      }
    }
  }

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Barcode Labels</title>
  <style>
    @page { size: ${formatNumberMm(pageWidthMm)}mm ${formatNumberMm(pageHeightMm)}mm; margin: 0; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: #FFFFFF !important;
      color: #000000 !important;
      font-family: Helvetica, Arial, sans-serif;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .lbl-page {
      width: ${formatNumberMm(pageWidthMm)}mm;
      height: ${formatNumberMm(pageHeightMm)}mm;
      padding: 0;
      margin: 0;
      display: flex;
      align-items: stretch;
      justify-content: flex-start;
      background: #FFFFFF;
      overflow: hidden;
      page-break-after: always;
      break-after: page;
    }
    .lbl-page:last-child {
      page-break-after: auto;
      break-after: auto;
    }
    .lbl-col-gap {
      width: ${formatNumberMm(labelSettings.columnGapMm)}mm;
      flex: 0 0 ${formatNumberMm(labelSettings.columnGapMm)}mm;
    }
    .lbl-slot {
      width: ${formatNumberMm(labelSettings.labelWidthMm)}mm;
      height: ${formatNumberMm(pageHeightMm)}mm;
      flex: 0 0 ${formatNumberMm(labelSettings.labelWidthMm)}mm;
      padding: 1.2mm 1.5mm;
      transform: translate(${formatNumberMm(labelSettings.offsetXMm)}mm, ${formatNumberMm(labelSettings.offsetYMm)}mm);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: space-between;
      text-align: center;
      overflow: hidden;
      background: #FFFFFF;
      color: #000000;
    }
    .lbl-blank {
      visibility: hidden;
    }
    .lbl-shop {
      width: 100%;
      font-size: 6.5pt;
      font-weight: 800;
      line-height: 1.05;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .lbl-name {
      width: 100%;
      font-size: 6pt;
      font-weight: 600;
      line-height: 1.05;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .lbl-bc {
      width: 100%;
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .lbl-code {
      font-size: 6.2pt;
      font-weight: 700;
      letter-spacing: 0.08em;
      line-height: 1.05;
    }
    .lbl-price {
      font-size: 7.5pt;
      font-weight: 800;
      line-height: 1.05;
    }
    .lbl-note {
      width: 100%;
      font-size: 5.8pt;
      line-height: 1.05;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  </style>
</head>
<body>${pagesHtml.join('')}</body>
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
    throw new Error('Could not open the label print frame in this browser.')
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
        reject(new Error('Could not trigger browser label print.'))
      } finally {
        window.setTimeout(cleanup, 60_000)
      }
    }, 120)
  })
}

export async function printBarcodeLabels(options: PrintBarcodeLabelsOptions): Promise<void> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Barcode label printing is only available in the browser.')
  }
  if (options.labelSettings.engine === 'rawbt_tspl') {
    const tspl = buildTsplCommands(options.items, options.shopName, options.labelSettings)
    if (!tspl) {
      throw new Error('Add at least one barcode label to print.')
    }
    sendViaRawBtTspl(tspl)
    return
  }
  await printLabelsViaBrowserIframe(options)
}
