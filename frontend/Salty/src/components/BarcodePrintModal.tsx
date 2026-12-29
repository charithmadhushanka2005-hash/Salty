import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReceiptSettings } from '../types'
import {
  MAX_BARCODE_BOTTOM_TEXT_LENGTH,
  loadBarcodeLabelMemory,
  normalizeBarcodeBottomText,
  resolveInitialBottomNote,
  saveItemBottomNote,
} from '../utils/barcodeLabelMemory'
import type { BarcodeLabelItem } from '../utils/barcodeLabelPrint'
import { loadDevicePrinterSettings } from '../utils/printerSettings'

export interface BarcodeModalTarget {
  itemId: number
  code: string
  name: string
  stockQty: number
  initialQty?: number
}

export interface BarcodePrintModalProps {
  shopId: number
  shopName: string
  receiptSettings?: ReceiptSettings | null
  target: BarcodeModalTarget | null
  initialTab: 'single' | 'queue'
  queue: BarcodeLabelItem[]
  onQueueChange: (nextQueue: BarcodeLabelItem[]) => void
  onClose: () => void
}

function formatStickerPreviewPrice(value: number): string {
  const safe = Number.isFinite(value) ? value : 0
  return `LKR ${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe)}`
}

export default function BarcodePrintModal({
  shopId,
  shopName,
  receiptSettings,
  target,
  initialTab,
  queue,
  onQueueChange,
  onClose,
}: BarcodePrintModalProps) {
  const [tab, setTab] = useState<'single' | 'queue'>(initialTab)
  const [deviceSettings] = useState(() => loadDevicePrinterSettings(shopId))
  const [showShopName, setShowShopName] = useState(() => deviceSettings.labelPrinter.showShopName)
  const [showPrice, setShowPrice] = useState(() => deviceSettings.labelPrinter.showPrice)

  const [qty, setQty] = useState(1)
  const [priceInput, setPriceInput] = useState('')
  const [bottomText, setBottomText] = useState('')
  const [bottomBold, setBottomBold] = useState(false)
  const [bottomUppercase, setBottomUppercase] = useState(false)
  const [recentNotes, setRecentNotes] = useState<string[]>(() => loadBarcodeLabelMemory(shopId).recentNotes)

  const [printing, setPrinting] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const previewSvgRef = useRef<SVGSVGElement>(null)

  const shopDefaultNote = normalizeBarcodeBottomText(receiptSettings?.effective_barcode_label_note)

  useEffect(() => {
    setTab(target ? initialTab : 'queue')
    setFeedback('')
    setError('')
    if (target) {
      const initialNote = resolveInitialBottomNote(shopId, target.code, receiptSettings)
      setQty(Math.max(1, Math.floor(target.initialQty ?? 1)))
      const existing = queue.find(
        (entry) => entry.code.trim().toUpperCase() === target.code.trim().toUpperCase(),
      )
      setPriceInput(existing && existing.sellingPrice > 0 ? String(existing.sellingPrice) : '')
      setBottomText(initialNote.bottomText)
      setBottomBold(initialNote.bottomBold)
      setBottomUppercase(initialNote.bottomUppercase)
      setRecentNotes(loadBarcodeLabelMemory(shopId).recentNotes)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shopId, target?.itemId, target?.code, target?.initialQty, initialTab])

  useEffect(() => {
    const bodyOverflow = document.body.style.overflow
    const docOverflow = document.documentElement.style.overflow
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !printing) {
        event.preventDefault()
        onClose()
      }
    }
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = bodyOverflow
      document.documentElement.style.overflow = docOverflow
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [onClose, printing])

  const normalizedCode = target ? target.code.trim().toUpperCase() : ''
  const parsedPrice = Number(priceInput)
  const validPrice = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : 0
  const effectiveBottomText = normalizeBarcodeBottomText(bottomText)
  const previewBottomDisplay = bottomUppercase
    ? effectiveBottomText.toUpperCase()
    : effectiveBottomText

  useEffect(() => {
    if (tab !== 'single' || !normalizedCode) return
    let active = true
    void import('jsbarcode')
      .then(({ default: JsBarcode }) => {
        if (!active || !previewSvgRef.current) return
        JsBarcode(previewSvgRef.current, normalizedCode, {
          format: 'CODE128',
          background: '#FFFFFF',
          lineColor: '#000000',
          displayValue: false,
          height: 44,
          width: 1.8,
          margin: 6,
        })
      })
      .catch(() => {
        // Preview SVG failure should never break printing controls.
      })
    return () => {
      active = false
    }
  }, [tab, normalizedCode])

  const effectiveLabelSettings = useMemo(
    () => ({
      ...deviceSettings.labelPrinter,
      showShopName,
      showPrice,
    }),
    [deviceSettings.labelPrinter, showPrice, showShopName],
  )

  const engineBadgeText = useMemo(() => {
    const engineLabel = effectiveLabelSettings.engine === 'rawbt_tspl' ? 'TSPL' : 'Browser Print'
    const sizeLabel = `${effectiveLabelSettings.labelWidthMm}×${effectiveLabelSettings.labelHeightMm}mm`
    const colLabel = effectiveLabelSettings.columns === 2 ? '2-Up' : '1-Up'
    return `${engineLabel} • ${sizeLabel} • ${colLabel}`
  }, [effectiveLabelSettings])

  const totalQueuedLabels = useMemo(
    () => queue.reduce((sum, item) => sum + Math.max(0, Math.floor(item.quantity)), 0),
    [queue],
  )
  const hasOddTwoUp = effectiveLabelSettings.columns === 2 && totalQueuedLabels > 0 && totalQueuedLabels % 2 === 1

  function buildSingleItem(overrideQty?: number): BarcodeLabelItem | null {
    if (!target) return null
    return {
      itemId: target.itemId,
      code: normalizedCode,
      name: target.name,
      sellingPrice: validPrice,
      quantity: Math.max(1, Math.floor(overrideQty ?? qty)),
      bottomText: effectiveBottomText,
      bottomBold,
      bottomUppercase,
    }
  }

  function rememberCurrentNote() {
    if (!target) return
    const nextMemory = saveItemBottomNote(shopId, target.code, {
      bottomText: effectiveBottomText,
      bottomBold,
      bottomUppercase,
    })
    setRecentNotes(nextMemory.recentNotes)
  }

  async function runPrint(itemsToPrint: BarcodeLabelItem[], label: string) {
    setPrinting(true)
    setError('')
    setFeedback('')
    try {
      const { printBarcodeLabels } = await import('../utils/barcodeLabelPrint')
      await printBarcodeLabels({
        items: itemsToPrint,
        shopName,
        labelSettings: effectiveLabelSettings,
      })
      setFeedback(
        effectiveLabelSettings.engine === 'rawbt_tspl'
          ? `Sent ${label} to RawBT TSPL printer.`
          : `Opened ${label} in browser print.`,
      )
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not print barcode labels.')
    } finally {
      setPrinting(false)
    }
  }

  async function handlePrintSingle(overrideQty?: number) {
    const item = buildSingleItem(overrideQty)
    if (!item) return
    rememberCurrentNote()
    const count = item.quantity
    await runPrint([item], `${count} ${count === 1 ? 'label' : 'labels'} (${item.code})`)
  }

  function handleAddToQueue() {
    const item = buildSingleItem()
    if (!item) return
    rememberCurrentNote()
    const existingIdx = queue.findIndex(
      (entry) => entry.code.trim().toUpperCase() === item.code,
    )
    const nextQueue = existingIdx >= 0
      ? queue.map((entry, idx) => (idx === existingIdx ? item : entry))
      : [...queue, item]
    onQueueChange(nextQueue)
    setError('')
    setFeedback(`Saved ${item.code} × ${item.quantity} in Print Queue.`)
  }

  function updateQueueEntry(index: number, patch: Partial<BarcodeLabelItem>) {
    onQueueChange(
      queue.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry)),
    )
  }

  function removeQueueEntry(index: number) {
    onQueueChange(queue.filter((_, idx) => idx !== index))
  }

  async function handlePrintAllQueue() {
    if (queue.length === 0) return
    for (const entry of queue) {
      saveItemBottomNote(shopId, entry.code, {
        bottomText: entry.bottomText,
        bottomBold: entry.bottomBold,
        bottomUppercase: entry.bottomUppercase,
      })
    }
    setRecentNotes(loadBarcodeLabelMemory(shopId).recentNotes)
    await runPrint(queue, `${totalQueuedLabels} ${totalQueuedLabels === 1 ? 'label' : 'labels'}`)
  }

  async function handlePrintFirstQueueTest() {
    const first = queue[0]
    if (!first) return
    await runPrint([{ ...first, quantity: 1 }], `1 test label (${first.code})`)
  }

  return (
    <div
      className="barcode-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !printing) onClose()
      }}
    >
      <section
        className="barcode-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="barcode-modal-title"
      >
        <header className="barcode-modal-header">
          <div className="barcode-modal-heading">
            <div className="barcode-modal-title-row">
              <h2 id="barcode-modal-title">Print Barcode Labels</h2>
              <span className="barcode-modal-engine-pill">{engineBadgeText}</span>
            </div>
            <p className="barcode-modal-subtitle">
              {tab === 'single' && target
                ? `${target.name} (${normalizedCode}) · Current stock: ${target.stockQty} units`
                : `Batch queue: ${queue.length} ${queue.length === 1 ? 'item' : 'items'} · ${totalQueuedLabels} ${totalQueuedLabels === 1 ? 'label' : 'labels'}`}
            </p>
          </div>
          <button
            type="button"
            className="barcode-modal-close"
            aria-label="Close barcode print modal"
            disabled={printing}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="barcode-modal-tabs" role="tablist" aria-label="Barcode printing modes">
          {target && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'single'}
              className={`barcode-modal-tab ${tab === 'single' ? 'is-active' : ''}`}
              onClick={() => {
                setTab('single')
                setError('')
                setFeedback('')
              }}
            >
              Single Item ({normalizedCode})
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'queue'}
            className={`barcode-modal-tab ${tab === 'queue' ? 'is-active' : ''}`}
            onClick={() => {
              setTab('queue')
              setError('')
              setFeedback('')
            }}
          >
            Batch Queue ({queue.length} items • {totalQueuedLabels})
          </button>
        </div>

        <div className="barcode-modal-body">
          {tab === 'single' && target ? (
            <div className="barcode-modal-grid">
              <div className="barcode-modal-controls">
                <div className="barcode-modal-field">
                  <label htmlFor="barcode-qty-input">Number of Labels</label>
                  <div className="barcode-qty-row">
                    <button
                      type="button"
                      className="barcode-stepper-btn"
                      aria-label="Decrease label quantity"
                      disabled={qty <= 1}
                      onClick={() => setQty((prev) => Math.max(1, prev - 1))}
                    >
                      −
                    </button>
                    <input
                      id="barcode-qty-input"
                      type="number"
                      min={1}
                      max={999}
                      step={1}
                      className="barcode-modal-input barcode-qty-input"
                      value={qty}
                      onChange={(event) => {
                        const val = Number(event.target.value)
                        if (Number.isFinite(val)) setQty(Math.max(1, Math.min(999, Math.floor(val))))
                      }}
                    />
                    <button
                      type="button"
                      className="barcode-stepper-btn"
                      aria-label="Increase label quantity"
                      onClick={() => setQty((prev) => Math.min(999, prev + 1))}
                    >
                      +
                    </button>
                  </div>
                  <div className="barcode-chip-row">
                    {[1, 5, 10].map((presetQty) => (
                      <button
                        key={presetQty}
                        type="button"
                        className={`barcode-chip-btn ${qty === presetQty ? 'is-active' : ''}`}
                        onClick={() => setQty(presetQty)}
                      >
                        {presetQty}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="barcode-chip-btn"
                      onClick={() => setQty(Math.max(1, target.stockQty))}
                    >
                      Match Stock Qty ({Math.max(1, target.stockQty)})
                    </button>
                  </div>
                </div>

                <div className="barcode-modal-field">
                  <label htmlFor="barcode-price-input">Selling Price on Sticker (Optional, LKR)</label>
                  <input
                    id="barcode-price-input"
                    type="number"
                    min={0}
                    step="0.01"
                    className="barcode-modal-input"
                    placeholder="Leave blank to hide price"
                    value={priceInput}
                    onChange={(event) => setPriceInput(event.target.value)}
                  />
                </div>

                <div className="barcode-modal-field">
                  <div className="barcode-label-row">
                    <label htmlFor="barcode-bottom-input">Bottom Sticker Note</label>
                    <span className={`barcode-char-counter ${bottomText.length >= MAX_BARCODE_BOTTOM_TEXT_LENGTH ? 'is-limit' : ''}`}>
                      {bottomText.length} / {MAX_BARCODE_BOTTOM_TEXT_LENGTH}
                    </span>
                  </div>
                  <input
                    id="barcode-bottom-input"
                    type="text"
                    maxLength={MAX_BARCODE_BOTTOM_TEXT_LENGTH}
                    className="barcode-modal-input"
                    placeholder="e.g. Exchange within 10 days"
                    value={bottomText}
                    onChange={(event) => setBottomText(event.target.value.replace(/[\r\n\t]+/g, ' '))}
                  />
                  <div className="barcode-toggle-row">
                    <button
                      type="button"
                      className={`barcode-style-btn ${bottomBold ? 'is-active' : ''}`}
                      aria-pressed={bottomBold}
                      onClick={() => setBottomBold((prev) => !prev)}
                    >
                      <strong>Bold</strong>
                    </button>
                    <button
                      type="button"
                      className={`barcode-style-btn ${bottomUppercase ? 'is-active' : ''}`}
                      aria-pressed={bottomUppercase}
                      onClick={() => setBottomUppercase((prev) => !prev)}
                    >
                      UPPERCASE
                    </button>
                  </div>
                  <div className="barcode-chip-row" aria-label="Quick bottom note chips">
                    {shopDefaultNote && (
                      <button
                        type="button"
                        className="barcode-chip-btn"
                        onClick={() => {
                          setBottomText(shopDefaultNote)
                          setBottomBold(Boolean(receiptSettings?.barcode_label_note_bold))
                          setBottomUppercase(Boolean(receiptSettings?.barcode_label_note_uppercase))
                        }}
                      >
                        Shop Default
                      </button>
                    )}
                    {recentNotes.map((note) => (
                      <button
                        key={note}
                        type="button"
                        className="barcode-chip-btn"
                        onClick={() => setBottomText(note)}
                      >
                        {note}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="barcode-chip-btn"
                      onClick={() => {
                        setBottomText('')
                        setBottomBold(false)
                        setBottomUppercase(false)
                      }}
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <div className="barcode-display-toggles">
                  <label className="barcode-check-pill">
                    <input
                      type="checkbox"
                      checked={showShopName}
                      onChange={(event) => setShowShopName(event.target.checked)}
                    />
                    <span>Show Shop Name</span>
                  </label>
                  <label className="barcode-check-pill">
                    <input
                      type="checkbox"
                      checked={showPrice}
                      onChange={(event) => setShowPrice(event.target.checked)}
                    />
                    <span>Show Price</span>
                  </label>
                </div>
              </div>

              <div className="barcode-preview-stage">
                <span className="barcode-preview-label">
                  Live {effectiveLabelSettings.labelWidthMm}×{effectiveLabelSettings.labelHeightMm}mm preview
                </span>
                <div
                  className="barcode-sticker-preview"
                  style={{
                    aspectRatio: `${effectiveLabelSettings.labelWidthMm} / ${effectiveLabelSettings.labelHeightMm}`,
                  }}
                >
                  {showShopName && (
                    <div className="barcode-sticker-shop">{shopName.trim().toUpperCase() || 'SALTY'}</div>
                  )}
                  <div className="barcode-sticker-name">{target.name}</div>
                  <svg ref={previewSvgRef} className="barcode-sticker-svg" aria-label={`Code 128 barcode ${normalizedCode}`} />
                  <div className="barcode-sticker-code">{normalizedCode}</div>
                  {showPrice && validPrice > 0 && (
                    <div className="barcode-sticker-price">{formatStickerPreviewPrice(validPrice)}</div>
                  )}
                  {previewBottomDisplay && (
                    <div
                      className="barcode-sticker-note"
                      style={{ fontWeight: bottomBold ? 800 : 500 }}
                    >
                      {previewBottomDisplay}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="barcode-queue-wrap">
              {hasOddTwoUp && (
                <p className="barcode-queue-note" role="status">
                  Odd count on 2-Up roll: final right slot will stay blank.
                </p>
              )}
              {queue.length === 0 ? (
                <div className="barcode-queue-empty">
                  Your print queue is empty. Click <strong>Print Barcode</strong> on any stock item and choose <strong>+ Add to Queue</strong>.
                </div>
              ) : (
                <div className="barcode-queue-list">
                  {queue.map((entry, idx) => (
                    <div key={entry.code} className="barcode-queue-row">
                      <div className="barcode-queue-meta">
                        <strong>{entry.code}</strong>
                        <span>{entry.name}</span>
                        {entry.sellingPrice > 0 && (
                          <small>{formatStickerPreviewPrice(entry.sellingPrice)}</small>
                        )}
                      </div>
                      <div className="barcode-queue-note-edit">
                        <input
                          type="text"
                          maxLength={MAX_BARCODE_BOTTOM_TEXT_LENGTH}
                          className="barcode-modal-input"
                          placeholder="Bottom note (optional)"
                          aria-label={`Bottom note for ${entry.code}`}
                          value={entry.bottomText}
                          onChange={(event) => updateQueueEntry(idx, {
                            bottomText: event.target.value.replace(/[\r\n\t]+/g, ' '),
                          })}
                        />
                        <button
                          type="button"
                          className={`barcode-style-btn ${entry.bottomBold ? 'is-active' : ''}`}
                          aria-pressed={entry.bottomBold}
                          onClick={() => updateQueueEntry(idx, { bottomBold: !entry.bottomBold })}
                        >
                          <strong>B</strong>
                        </button>
                        <button
                          type="button"
                          className={`barcode-style-btn ${entry.bottomUppercase ? 'is-active' : ''}`}
                          aria-pressed={entry.bottomUppercase}
                          onClick={() => updateQueueEntry(idx, { bottomUppercase: !entry.bottomUppercase })}
                        >
                          AA
                        </button>
                      </div>
                      <div className="barcode-queue-qty">
                        <button
                          type="button"
                          className="barcode-stepper-btn"
                          aria-label={`Decrease quantity for ${entry.code}`}
                          disabled={entry.quantity <= 1}
                          onClick={() => updateQueueEntry(idx, { quantity: Math.max(1, entry.quantity - 1) })}
                        >
                          −
                        </button>
                        <span className="barcode-queue-qty-val">{entry.quantity}</span>
                        <button
                          type="button"
                          className="barcode-stepper-btn"
                          aria-label={`Increase quantity for ${entry.code}`}
                          onClick={() => updateQueueEntry(idx, { quantity: Math.min(999, entry.quantity + 1) })}
                        >
                          +
                        </button>
                        <button
                          type="button"
                          className="barcode-queue-remove-btn"
                          aria-label={`Remove ${entry.code} from queue`}
                          onClick={() => removeQueueEntry(idx)}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {error && <p className="barcode-modal-error" role="alert">{error}</p>}
          {feedback && <p className="barcode-modal-feedback" role="status">{feedback}</p>}
        </div>

        <footer className="barcode-modal-footer">
          {tab === 'single' && target ? (
            <>
              <button
                type="button"
                className="barcode-btn-secondary"
                disabled={printing}
                onClick={() => void handlePrintSingle(1)}
              >
                Print 1 Test
              </button>
              <button
                type="button"
                className="barcode-btn-secondary"
                disabled={printing}
                onClick={handleAddToQueue}
              >
                + Add to Queue
              </button>
              <button
                type="button"
                className="barcode-btn-primary"
                disabled={printing}
                onClick={() => void handlePrintSingle()}
              >
                {printing ? 'Printing...' : `Print Now (${qty})`}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="barcode-btn-secondary"
                disabled={printing || queue.length === 0}
                onClick={() => void handlePrintFirstQueueTest()}
              >
                Print 1 Test
              </button>
              <button
                type="button"
                className="barcode-btn-secondary"
                disabled={printing || queue.length === 0}
                onClick={() => {
                  onQueueChange([])
                  setFeedback('Print queue cleared.')
                }}
              >
                Clear Queue
              </button>
              <button
                type="button"
                className="barcode-btn-primary"
                disabled={printing || totalQueuedLabels === 0}
                onClick={() => void handlePrintAllQueue()}
              >
                {printing ? 'Printing...' : `Print All (${totalQueuedLabels} Labels)`}
              </button>
            </>
          )}
        </footer>
      </section>
    </div>
  )
}
