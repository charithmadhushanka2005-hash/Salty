import { useState } from 'react'
import type { Bill, ReceiptAlign, ReceiptSettings } from '../types'
import { parseFooterLines } from '../utils/billFooterFormat'
import { loadDevicePrinterSettings } from '../utils/printerSettings'
import { printThermalBill } from '../utils/thermalBillPrint'

interface BillReceiptProps {
  bill: Bill
  shopId?: number
  shopName?: string
  brandLogoDataUrl: string | null
  ownerName: string
  shopPhoneNumber: string
  billFooterText?: string | null
  billFooterAlign?: ReceiptAlign
  receiptSettings?: ReceiptSettings | null
  title: string
  description: string
  onClose: () => void
}

function formatMoney(value: number) {
  return new Intl.NumberFormat('en-LK', {
    style: 'currency',
    currency: 'LKR',
    maximumFractionDigits: 2,
  }).format(value)
}

export default function BillReceipt({
  bill,
  shopId,
  shopName,
  brandLogoDataUrl,
  ownerName,
  shopPhoneNumber,
  billFooterText,
  billFooterAlign = 'center',
  receiptSettings,
  title,
  description,
  onClose,
}: BillReceiptProps) {
  const [pdfError, setPdfError] = useState('')
  const receiptBrand = shopName?.trim() || 'SALTY'
  const effectiveFooterText = billFooterText ?? receiptSettings?.effective_bill_footer_text ?? null
  const footerLines = parseFooterLines(effectiveFooterText)
  const resolvedAlign: ReceiptAlign = (billFooterAlign ?? receiptSettings?.bill_footer_align) === 'left' ? 'left' : 'center'

  async function handlePrintThermalBill() {
    try {
      const deviceSettings = loadDevicePrinterSettings(shopId ?? 0)
      const effectiveSettings: ReceiptSettings | null = receiptSettings ?? (
        effectiveFooterText
          ? {
            bill_footer_text: effectiveFooterText,
            effective_bill_footer_text: effectiveFooterText,
            bill_footer_align: resolvedAlign,
            barcode_label_note: '',
            effective_barcode_label_note: '',
            barcode_label_note_bold: false,
            barcode_label_note_uppercase: false,
            default_bill_footer_text: 'Thank you for shopping with us!',
          }
          : null
      )
      await printThermalBill({
        bill,
        shopName: receiptBrand,
        receiptSettings: effectiveSettings,
        deviceSettings,
      })
      setPdfError('')
    } catch (error) {
      setPdfError(error instanceof Error ? error.message : 'Could not print the thermal bill.')
    }
  }

  async function downloadReceipt() {
    try {
      const { downloadBillReceiptPdf } = await import('../utils/pdfExport')
      downloadBillReceiptPdf({
        shopName: receiptBrand,
        brandLogoDataUrl,
        ownerName,
        shopPhoneNumber,
        bill,
        billFooterText,
        billFooterAlign: resolvedAlign,
      })
      setPdfError('')
    } catch (error) {
      setPdfError(error instanceof Error ? error.message : 'Could not generate the bill PDF.')
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section className="receipt-modal" role="dialog" aria-modal="true" aria-labelledby="receipt-title">
        <div className="receipt-modal-toolbar">
          <div>
            <span className="receipt-check">✓</span>
            <div>
              <h2 id="receipt-title">{title}</h2>
              <p>{description}</p>
            </div>
          </div>
          <button type="button" className="icon-button" aria-label="Close receipt" onClick={onClose}>×</button>
        </div>
        <div className="receipt-paper">
          <div className="receipt-brand">
            <div className="brand-mark">{receiptBrand.slice(0, 1).toUpperCase()}</div>
            <strong>{receiptBrand.toUpperCase()}</strong>
            <span>READY-MADE CLOTHING</span>
          </div>
          <div className="receipt-title">
            <h2>{bill.is_exchange ? 'EXCHANGE RECEIPT' : 'CUSTOMER RECEIPT'}</h2>
            <span>{bill.billNumber}</span>
          </div>
          <div className="receipt-meta">
            <span>Date <strong>{new Date(bill.createdAt).toLocaleString()}</strong></span>
            <span>Customer <strong>{bill.customerName || 'Walk-in customer'}</strong></span>
            {bill.is_exchange && bill.original_bill_number && (
              <span>Original Bill <strong>{bill.original_bill_number}</strong></span>
            )}
          </div>
          {bill.is_exchange ? (
            <>
              <p className="receipt-section-label">Returned Items</p>
              <table className="receipt-table">
                <thead><tr><th>ITEM</th><th>QTY</th><th>SOLD PRICE</th><th>CREDIT</th></tr></thead>
                <tbody>{(bill.returned_items ?? []).map((item, index) => (
                  <tr key={`${item.item_code}-${index}`}>
                    <td><strong>{item.item_name}</strong><small>{item.item_code}</small></td>
                    <td>{item.quantity}</td>
                    <td>{formatMoney(item.unit_price)}</td>
                    <td>-{formatMoney(item.line_total)}</td>
                  </tr>
                ))}</tbody>
              </table>
              <div className="receipt-subtotal">
                <span>Return Credit</span>
                <strong>-{formatMoney(bill.return_credit_amount ?? 0)}</strong>
              </div>
              <p className="receipt-section-label">New Items</p>
              <table className="receipt-table">
                <thead><tr><th>ITEM</th><th>QTY</th><th>PRICE</th><th>AMOUNT</th></tr></thead>
                <tbody>{bill.items.map((item, index) => (
                  <tr key={`${item.code}-${index}`}>
                    <td><strong>{item.name}</strong><small>{item.code} · Sold by {item.workerName}</small></td>
                    <td>{item.quantity}</td>
                    <td>{formatMoney(item.sellingPrice)}</td>
                    <td>{formatMoney(item.rowTotal)}</td>
                  </tr>
                ))}</tbody>
              </table>
              <div className="receipt-subtotal">
                <span>New Items Total</span>
                <strong>{formatMoney(bill.new_items_total ?? bill.grandTotal)}</strong>
              </div>
              {(bill.return_credit_amount ?? 0) > (bill.new_items_total ?? bill.grandTotal) && (
                <p className="receipt-no-refund-note">
                  No Cash Refund — Unused Credit: {formatMoney((bill.return_credit_amount ?? 0) - (bill.new_items_total ?? bill.grandTotal))}
                </p>
              )}
              <div className="receipt-grand-total"><span>Extra Paid</span><strong>{formatMoney(bill.grandTotal)}</strong></div>
            </>
          ) : (
            <>
              <table className="receipt-table">
                <thead><tr><th>ITEM</th><th>QTY</th><th>PRICE</th><th>AMOUNT</th></tr></thead>
                <tbody>{bill.items.map((item, index) => (
                  <tr key={`${item.code}-${index}`}>
                    <td><strong>{item.name}</strong><small>{item.code} · Sold by {item.workerName}</small></td>
                    <td>{item.quantity}</td>
                    <td>{formatMoney(item.sellingPrice)}</td>
                    <td>{formatMoney(item.rowTotal)}</td>
                  </tr>
                ))}</tbody>
              </table>
              <div className="receipt-grand-total"><span>Grand total</span><strong>{formatMoney(bill.grandTotal)}</strong></div>
            </>
          )}
          <div className="receipt-thanks" style={{ textAlign: resolvedAlign }}>
            {footerLines.map((line, lineIndex) => (
              <div key={lineIndex} className={line.spans.length === 0 ? 'receipt-thanks-spacer' : undefined}>
                {line.spans.map((span, spanIndex) => {
                  const isBold = span.style === 'bold' || span.style === 'bolditalic'
                  const isItalic = span.style === 'italic' || span.style === 'bolditalic'
                  return (
                    <span
                      key={spanIndex}
                      style={{
                        fontWeight: isBold ? 700 : 400,
                        fontStyle: isItalic ? 'italic' : 'normal',
                        textDecoration: span.strike ? 'line-through' : 'none',
                      }}
                    >
                      {span.text}
                    </span>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
        <div className="receipt-actions">
          <button type="button" className="button button-secondary" onClick={onClose}>Done</button>
          <button type="button" className="button button-secondary button-print-bill" onClick={handlePrintThermalBill}>
            Print Bill
          </button>
          <button type="button" className="button button-primary" onClick={downloadReceipt}>
            Download Bill PDF
          </button>
        </div>
        {pdfError && <p className="form-error" role="alert">{pdfError}</p>}
      </section>
    </div>
  )
}
