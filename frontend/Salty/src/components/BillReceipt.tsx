import { useState } from 'react'
import type { Bill } from '../types'

interface BillReceiptProps {
  bill: Bill
  shopName?: string
  ownerName: string
  shopPhoneNumber: string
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
  shopName,
  ownerName,
  shopPhoneNumber,
  title,
  description,
  onClose,
}: BillReceiptProps) {
  const [pdfError, setPdfError] = useState('')
  const receiptBrand = shopName?.trim() || 'SALTY'

  async function downloadReceipt() {
    try {
      const { downloadBillReceiptPdf } = await import('../utils/pdfExport')
      downloadBillReceiptPdf({
        shopName: receiptBrand,
        ownerName,
        shopPhoneNumber,
        bill,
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
        <div className="receipt-modal-toolbar no-print">
          <div>
            <span className="receipt-check">✓</span>
            <div>
              <h2 id="receipt-title">{title}</h2>
              <p>{description}</p>
            </div>
          </div>
          <button type="button" className="icon-button" aria-label="Close receipt" onClick={onClose}>×</button>
        </div>
        <div className="receipt-paper" id="printable-receipt">
          <div className="receipt-brand">
            <div className="brand-mark">{receiptBrand.slice(0, 1).toUpperCase()}</div>
            <strong>{receiptBrand.toUpperCase()}</strong>
            <span>READY-MADE CLOTHING</span>
          </div>
          <div className="receipt-title"><h2>CUSTOMER RECEIPT</h2><span>{bill.billNumber}</span></div>
          <div className="receipt-meta">
            <span>Date <strong>{new Date(bill.createdAt).toLocaleString()}</strong></span>
            <span>Customer <strong>{bill.customerName || 'Walk-in customer'}</strong></span>
          </div>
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
          <p className="receipt-thanks">Thank you for shopping with us!</p>
        </div>
        <div className="receipt-actions no-print">
          <button type="button" className="button button-secondary" onClick={onClose}>Done</button>
          <button type="button" className="button button-primary" onClick={() => window.print()}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2m-10-4h10v8H7z" /></svg>
            Print Receipt
          </button>
          <button type="button" className="button button-primary" onClick={downloadReceipt}>
            Download Bill PDF
          </button>
        </div>
        {pdfError && <p className="form-error no-print" role="alert">{pdfError}</p>}
      </section>
    </div>
  )
}
