import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'
import type { Bill, ShopCategory } from '../types'

export interface PdfColumn {
  key: string
  header: string
  align?: 'left' | 'center' | 'right'
}

export interface PdfSection {
  title: string
  columns: PdfColumn[]
  rows: Array<Record<string, string | number>>
  afterTable?: string
}

export interface PdfSummaryCard {
  label: string
  value: string
}

export interface BrandedPdfOptions {
  shopName: string
  ownerName: string
  shopPhoneNumber: string
  reportTitle: string
  filename: string
  summaryCards?: PdfSummaryCard[]
  sections: PdfSection[]
  categories?: ShopCategory[]
  closingText?: string
  orientation?: 'portrait' | 'landscape'
}

export interface ReceiptPdfOptions {
  shopName: string
  ownerName: string
  shopPhoneNumber: string
  bill: Bill
}

const NAVY: [number, number, number] = [15, 23, 42]
const SLATE: [number, number, number] = [248, 250, 252]
const BORDER: [number, number, number] = [203, 213, 225]
const MARGIN = 14

function categoryDisplayName(value: string, categories: ShopCategory[] = []): string {
  const category = categories.find(
    (entry) => entry.name.toLowerCase() === value.trim().toLowerCase(),
  )
  return category?.name ?? value
}

export function formatPdfMoney(value: number): string {
  return `LKR ${new Intl.NumberFormat('en-LK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value)}`
}

export function safePdfFilename(value: string): string {
  const safe = value
    .normalize('NFKD')
    .replace(/[<>:"/\\|?*]/g, '-')
    .split('')
    .map((character) => character.charCodeAt(0) < 32 ? '-' : character)
    .join('')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return safe || 'Salty-POS-Report'
}

export function generateBrandedPdf(options: BrandedPdfOptions): void {
  const doc = new jsPDF({ orientation: options.orientation ?? 'portrait', unit: 'mm', format: 'a4' })
  const pageWidth = doc.internal.pageSize.getWidth()
  const pageHeight = doc.internal.pageSize.getHeight()
  const generatedAt = new Date().toLocaleString('en-LK', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })

  doc.setTextColor(...NAVY)
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(18)
  doc.text(options.shopName || 'Salty POS', MARGIN, 17, { maxWidth: pageWidth - MARGIN * 2 })

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(9)
  doc.setTextColor(71, 85, 105)
  doc.text(
    `Owner: ${options.ownerName || '—'}  |  Phone: ${options.shopPhoneNumber || '—'}`,
    MARGIN,
    25,
    { maxWidth: pageWidth - MARGIN * 2 },
  )

  doc.setTextColor(...NAVY)
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(13)
  doc.text(options.reportTitle, MARGIN, 36, { maxWidth: pageWidth - MARGIN * 2 })

  doc.setFont('helvetica', 'normal')
  doc.setFontSize(8)
  doc.setTextColor(100, 116, 139)
  doc.text(`Generated: ${generatedAt}`, MARGIN, 43)
  doc.setDrawColor(56, 189, 248)
  doc.setLineWidth(0.8)
  doc.line(MARGIN, 49, pageWidth - MARGIN, 49)

  let cursorY = 57
  const summaryCards = options.summaryCards ?? []
  if (summaryCards.length > 0) {
    const columnCount = Math.min(3, summaryCards.length)
    const gap = 4
    const cardWidth = (pageWidth - MARGIN * 2 - gap * (columnCount - 1)) / columnCount
    const cardHeight = 19
    for (let index = 0; index < summaryCards.length; index += 1) {
      const row = Math.floor(index / columnCount)
      const column = index % columnCount
      const x = MARGIN + column * (cardWidth + gap)
      const y = cursorY + row * (cardHeight + gap)
      const card = summaryCards[index]
      doc.setFillColor(...SLATE)
      doc.setDrawColor(...BORDER)
      doc.setLineWidth(0.25)
      doc.roundedRect(x, y, cardWidth, cardHeight, 2, 2, 'FD')
      doc.setTextColor(71, 85, 105)
      doc.setFont('helvetica', 'normal')
      doc.setFontSize(7.5)
      doc.text(card.label, x + 3, y + 6, { maxWidth: cardWidth - 6 })
      doc.setTextColor(...NAVY)
      doc.setFont('helvetica', 'bold')
      doc.setFontSize(10)
      doc.text(card.value, x + 3, y + 14, { maxWidth: cardWidth - 6 })
    }
    cursorY += Math.ceil(summaryCards.length / columnCount) * (cardHeight + gap) + 3
  }

  for (const section of options.sections) {
    if (cursorY > pageHeight - 38) {
      doc.addPage()
      cursorY = MARGIN
    }
    doc.setTextColor(...NAVY)
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(11)
    doc.text(section.title, MARGIN, cursorY, { maxWidth: pageWidth - MARGIN * 2 })

    const columnStyles = Object.fromEntries(
      section.columns.flatMap((column, index) =>
        column.align ? [[index, { halign: column.align }]] : [],
      ),
    )
    let tableFinalY = cursorY + 10
    autoTable(doc, {
      head: [section.columns.map((column) => column.header)],
      body: section.rows.map((row) =>
        section.columns.map((column) => {
          const value = row[column.key]
          if (column.key === 'category' && typeof value === 'string') {
            return categoryDisplayName(value, options.categories)
          }
          return String(value ?? '—')
        }),
      ),
      startY: cursorY + 3,
      margin: { left: MARGIN, right: MARGIN, bottom: 17 },
      theme: 'grid',
      showHead: 'everyPage',
      headStyles: {
        fillColor: NAVY,
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        lineColor: BORDER,
        lineWidth: 0.2,
      },
      alternateRowStyles: { fillColor: SLATE },
      styles: {
        font: 'helvetica',
        fontSize: 7.5,
        cellPadding: 2,
        lineColor: BORDER,
        lineWidth: 0.15,
        overflow: 'linebreak',
      },
      columnStyles,
      didDrawPage: ({ cursor }) => {
        if (cursor) tableFinalY = cursor.y
      },
    })

    cursorY = tableFinalY + 7
    if (section.afterTable) {
      if (cursorY > pageHeight - 20) {
        doc.addPage()
        cursorY = MARGIN
      }
      doc.setTextColor(...NAVY)
      doc.setFont('helvetica', 'bold')
      doc.setFontSize(10)
      doc.text(section.afterTable, MARGIN, cursorY, {
        maxWidth: pageWidth - MARGIN * 2,
        align: 'right',
      })
      cursorY += 9
    }
  }

  if (options.closingText) {
    if (cursorY > pageHeight - 22) {
      doc.addPage()
      cursorY = MARGIN
    }
    doc.setTextColor(71, 85, 105)
    doc.setFont('helvetica', 'italic')
    doc.setFontSize(9)
    doc.text(options.closingText, MARGIN, cursorY, {
      maxWidth: pageWidth - MARGIN * 2,
      align: 'center',
    })
  }

  const pageCount = doc.getNumberOfPages()
  for (let page = 1; page <= pageCount; page += 1) {
    doc.setPage(page)
    doc.setTextColor(100, 116, 139)
    doc.setFont('helvetica', 'normal')
    doc.setFontSize(8)
    doc.text(
      `Generated by Salty POS • Page ${page} of ${pageCount}`,
      pageWidth - MARGIN,
      pageHeight - 8,
      { align: 'right' },
    )
  }

  doc.save(`${safePdfFilename(options.filename)}.pdf`)
}

export function downloadBillReceiptPdf({
  shopName,
  ownerName,
  shopPhoneNumber,
  bill,
}: ReceiptPdfOptions): void {
  const servedBy = [...new Set(
    bill.items.map((item) => item.workerName.trim()).filter(Boolean),
  )].join(', ') || 'Unassigned'
  const createdAt = new Date(bill.createdAt)

  generateBrandedPdf({
    shopName,
    ownerName,
    shopPhoneNumber,
    reportTitle: 'Customer Receipt',
    filename: `${bill.billNumber}-Receipt`,
    summaryCards: [
      { label: 'Bill Number', value: bill.billNumber },
      {
        label: 'Date & Time',
        value: Number.isFinite(createdAt.getTime()) ? createdAt.toLocaleString('en-LK') : '—',
      },
      { label: 'Served By', value: servedBy },
      { label: 'Grand Total', value: formatPdfMoney(bill.grandTotal) },
    ],
    sections: [
      {
        title: 'Purchased Items',
        columns: [
          { key: 'code', header: 'Code' },
          { key: 'itemName', header: 'Item Name' },
          { key: 'quantity', header: 'Qty', align: 'right' },
          { key: 'unitPrice', header: 'Unit Price (LKR)', align: 'right' },
          { key: 'amount', header: 'Amount (LKR)', align: 'right' },
        ],
        rows: bill.items.map((item) => ({
          code: item.code,
          itemName: item.name,
          quantity: item.quantity,
          unitPrice: formatPdfMoney(item.sellingPrice),
          amount: formatPdfMoney(item.rowTotal),
        })),
        afterTable: `Grand Total: ${formatPdfMoney(bill.grandTotal)}`,
      },
    ],
    closingText: 'Thank you for shopping with us!',
  })
}
