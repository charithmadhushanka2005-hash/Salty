import { useEffect, useRef, useState, type FormEvent } from 'react'
import * as api from '../api'
import type { AuthUser, ReceiptAlign, ReceiptSettings } from '../types'
import {
  DEFAULT_BILL_FOOTER_TEXT,
  EXCHANGE_POLICY_FOOTER_TEMPLATE,
  MAX_BARCODE_LABEL_NOTE_LENGTH,
  MAX_BILL_FOOTER_LENGTH,
  applyInlineWrap,
  applyLinePrefix,
  formatFooterForSms,
  formatFooterForWhatsApp,
  parseFooterLines,
  type FooterInlineMarker,
} from '../utils/billFooterFormat'
import { hasFeature } from '../utils/planAccess'
import {
  LABEL_PRESET_SPECS,
  MAX_RECEIPT_HEADER_ADDRESS_LENGTH,
  MAX_RECEIPT_HEADER_PHONE_LENGTH,
  loadDevicePrinterSettings,
  resetDevicePrinterSettings,
  saveDevicePrinterSettings,
  type DevicePrinterSettings,
  type LabelDarkness,
  type LabelPrinterEngine,
  type LabelRollColumns,
  type LabelRollPreset,
  type ReceiptPaperWidth,
  type ReceiptPrinterEngine,
} from '../utils/printerSettings'
import {
  buildThermalReceiptLines,
  createSampleTestBill,
  printTestThermalReceipt,
} from '../utils/thermalBillPrint'
import type { UpgradePromptContext } from './UpgradeModal'

interface OwnerPageProps {
  user: AuthUser
  isReadOnly?: boolean
  onLogoChange: (brandLogoDataUrl: string | null) => void
  onReceiptSettingsChange: (receiptSettings: ReceiptSettings) => void
  onOpenUpgrade: (prompt: UpgradePromptContext) => void
}

type PreviewTab = 'whatsapp' | 'sms' | 'pdf'

// Crisp deterministic Code 128 visual bar widths (sum = 123 modules) representing "DE001".
const SAMPLE_BARCODE_MODULES = [
  2, 1, 1, 2, 1, 4, // Start B
  1, 1, 2, 3, 2, 2, // D
  2, 1, 2, 2, 2, 2, // E
  1, 2, 2, 2, 2, 2, // 0
  1, 2, 2, 2, 2, 2, // 0
  1, 2, 1, 3, 2, 2, // 1
  2, 3, 1, 1, 2, 2, // checksum visual
  2, 3, 3, 1, 1, 1, 2, // Stop
]

function buildBarcodeBars(modules: number[]): Array<{ x: number; width: number }> {
  const bars: Array<{ x: number; width: number }> = []
  let x = 0
  for (let i = 0; i < modules.length; i += 1) {
    const w = modules[i]
    if (i % 2 === 0) {
      bars.push({ x, width: w })
    }
    x += w
  }
  return bars
}

const SAMPLE_BARCODE_BARS = buildBarcodeBars(SAMPLE_BARCODE_MODULES)
const SAMPLE_BARCODE_TOTAL_WIDTH = SAMPLE_BARCODE_MODULES.reduce((sum, w) => sum + w, 0)

function renderParsedFooterLines(text: string) {
  return parseFooterLines(text).map((line, lineIndex) => (
    <div key={lineIndex} className={line.spans.length === 0 ? 'owner-receipt-preview-spacer' : undefined}>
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
  ))
}

const MAX_LOGO_BYTES = 250_000
const PNG_PREFERENCE_BYTES = 150_000

function dataUrlByteLength(dataUrl: string): number {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  return atob(base64).length
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    const objectUrl = URL.createObjectURL(file)
    image.onload = () => {
      URL.revokeObjectURL(objectUrl)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error('The selected file is not a supported image.'))
    }
    image.src = objectUrl
  })
}

async function prepareBrandLogo(file: File): Promise<string> {
  const extension = file.name.split('.').pop()?.toLowerCase()
  const acceptedTypes = ['image/png', 'image/jpeg', 'image/webp']
  if (
    !['png', 'jpg', 'jpeg', 'webp'].includes(extension ?? '') ||
    (file.type !== '' && !acceptedTypes.includes(file.type.toLowerCase()))
  ) {
    throw new Error('Choose a PNG, JPG, JPEG, or WebP image. SVG and other file types are not supported.')
  }

  const image = await loadImage(file)
  if (!image.naturalWidth || !image.naturalHeight) {
    throw new Error('The selected file does not contain a valid image.')
  }

  const scale = Math.min(256 / image.naturalWidth, 256 / image.naturalHeight, 1)
  const width = Math.max(1, Math.round(image.naturalWidth * scale))
  const height = Math.max(1, Math.round(image.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Your browser could not prepare the logo image.')
  context.drawImage(image, 0, 0, width, height)

  const png = canvas.toDataURL('image/png')
  const pngBytes = dataUrlByteLength(png)
  if (pngBytes <= PNG_PREFERENCE_BYTES) return png

  for (const quality of [0.9, 0.8, 0.7, 0.6, 0.5]) {
    const jpegCanvas = document.createElement('canvas')
    jpegCanvas.width = width
    jpegCanvas.height = height
    const jpegContext = jpegCanvas.getContext('2d')
    if (!jpegContext) throw new Error('Your browser could not prepare the logo image.')
    jpegContext.fillStyle = '#ffffff'
    jpegContext.fillRect(0, 0, width, height)
    jpegContext.drawImage(image, 0, 0, width, height)
    const jpeg = jpegCanvas.toDataURL('image/jpeg', quality)
    const jpegBytes = dataUrlByteLength(jpeg)
    if (jpegBytes <= MAX_LOGO_BYTES) return jpeg
  }
  throw new Error('The compressed logo is still too large. Choose a simpler image and try again.')
}

export default function OwnerPage({
  user,
  isReadOnly = false,
  onLogoChange,
  onReceiptSettingsChange,
  onOpenUpgrade,
}: OwnerPageProps) {
  const canCustomizeFooter = hasFeature(user.subscription, 'custom_bill_footer', user.role)
  const savedReceipt = user.receipt_settings
  const [ownerToken, setOwnerToken] = useState(
    () => api.getStoredOwnerToken(user.id)?.token ?? null,
  )
  const [sudoPassword, setSudoPassword] = useState('')
  const [currentSudoPassword, setCurrentSudoPassword] = useState('')
  const [newSudoPassword, setNewSudoPassword] = useState('')
  const [confirmSudoPassword, setConfirmSudoPassword] = useState('')
  const [normalAccountPassword, setNormalAccountPassword] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [unlocking, setUnlocking] = useState(false)
  const [savingPassword, setSavingPassword] = useState(false)
  const [savingLogo, setSavingLogo] = useState(false)
  const [footerDraft, setFooterDraft] = useState(() => savedReceipt?.bill_footer_text ?? '')
  const [footerAlign, setFooterAlign] = useState<ReceiptAlign>(
    () => savedReceipt?.bill_footer_align === 'left' ? 'left' : 'center',
  )
  const [stickerNote, setStickerNote] = useState(() => savedReceipt?.barcode_label_note ?? '')
  const [stickerBold, setStickerBold] = useState(() => Boolean(savedReceipt?.barcode_label_note_bold))
  const [stickerUppercase, setStickerUppercase] = useState(
    () => Boolean(savedReceipt?.barcode_label_note_uppercase),
  )
  const [previewTab, setPreviewTab] = useState<PreviewTab>('whatsapp')
  const [savingReceipt, setSavingReceipt] = useState(false)
  const [receiptError, setReceiptError] = useState('')
  const [receiptMessage, setReceiptMessage] = useState('')
  const [deviceSettings, setDeviceSettings] = useState<DevicePrinterSettings>(
    () => loadDevicePrinterSettings(user.id),
  )
  const [printerError, setPrinterError] = useState('')
  const [printerMessage, setPrinterMessage] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)
  const footerTextareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setDeviceSettings(loadDevicePrinterSettings(user.id))
    setPrinterError('')
    setPrinterMessage('')
  }, [user.id])

  useEffect(() => {
    setFooterDraft(savedReceipt?.bill_footer_text ?? '')
    setFooterAlign(savedReceipt?.bill_footer_align === 'left' ? 'left' : 'center')
    setStickerNote(savedReceipt?.barcode_label_note ?? '')
    setStickerBold(Boolean(savedReceipt?.barcode_label_note_bold))
    setStickerUppercase(Boolean(savedReceipt?.barcode_label_note_uppercase))
  }, [
    savedReceipt?.bill_footer_text,
    savedReceipt?.bill_footer_align,
    savedReceipt?.barcode_label_note,
    savedReceipt?.barcode_label_note_bold,
    savedReceipt?.barcode_label_note_uppercase,
  ])

  function updateLabelPreset(preset: LabelRollPreset) {
    setPrinterError('')
    setPrinterMessage('')
    setDeviceSettings((prev) => {
      if (preset === 'custom') {
        return {
          ...prev,
          labelPrinter: { ...prev.labelPrinter, preset: 'custom' },
        }
      }
      const spec = LABEL_PRESET_SPECS[preset]
      return {
        ...prev,
        labelPrinter: {
          ...prev.labelPrinter,
          preset,
          columns: spec.columns,
          labelWidthMm: spec.labelWidthMm,
          labelHeightMm: spec.labelHeightMm,
          gapMm: spec.gapMm,
          columnGapMm: spec.columnGapMm,
        },
      }
    })
  }

  function handleSaveDeviceSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPrinterError('')
    setPrinterMessage('')
    try {
      const saved = saveDevicePrinterSettings(user.id, deviceSettings)
      setDeviceSettings(saved)
      setPrinterMessage('Hardware & printer settings saved on this device.')
    } catch (cause) {
      setPrinterError(
        cause instanceof Error
          ? cause.message
          : 'Could not save printer settings on this device.',
      )
    }
  }

  function handleResetDeviceSettings() {
    setPrinterError('')
    setDeviceSettings(resetDevicePrinterSettings(user.id))
    setPrinterMessage('Device printer settings reset to defaults.')
  }

  async function handleTestPrintReceipt() {
    setPrinterError('')
    setPrinterMessage('')
    try {
      await printTestThermalReceipt({
        shopName: user.shop_name,
        receiptSettings: savedReceipt ?? null,
        deviceSettings,
      })
      setPrinterMessage(
        deviceSettings.receiptPrinter.engine === 'rawbt_escpos'
          ? 'Sent sample test receipt to RawBT (1 copy).'
          : 'Opened sample test receipt in browser print (1 copy).',
      )
    } catch (cause) {
      setPrinterError(
        cause instanceof Error ? cause.message : 'Could not run test receipt print.',
      )
    }
  }

  function lockOwnerPage(messageText = '') {
    api.clearOwnerToken()
    setOwnerToken(null)
    setSudoPassword('')
    setCurrentSudoPassword('')
    setNewSudoPassword('')
    setConfirmSudoPassword('')
    setNormalAccountPassword('')
    setReceiptError('')
    setReceiptMessage('')
    setMessage(messageText)
    setError('')
  }

  function handleProtectedError(cause: unknown, fallback: string) {
    if (cause instanceof api.ApiError && (cause.code === 'FEATURE_LOCKED' || cause.code === 'PLAN_EXPIRED' || cause.code === 'ACCOUNT_SUSPENDED')) {
      setError(cause.message)
      return
    }
    if (api.isOwnerTokenError(cause)) {
      lockOwnerPage('Your Owner Page unlock expired or is no longer valid. Enter your Owner Sudo Password to unlock it again.')
      return
    }
    setError(cause instanceof Error ? cause.message : fallback)
  }

  function applyFooterSelectionResult(result: { text: string; selectionStart: number; selectionEnd: number }) {
    if (result.text.length > MAX_BILL_FOOTER_LENGTH) {
      setReceiptError(`Bill footer text must not exceed ${MAX_BILL_FOOTER_LENGTH} characters.`)
      return
    }
    setReceiptError('')
    setReceiptMessage('')
    setFooterDraft(result.text)
    requestAnimationFrame(() => {
      const textarea = footerTextareaRef.current
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(result.selectionStart, result.selectionEnd)
    })
  }

  function handleToolbarWrap(marker: FooterInlineMarker) {
    const textarea = footerTextareaRef.current
    const start = textarea?.selectionStart ?? footerDraft.length
    const end = textarea?.selectionEnd ?? footerDraft.length
    applyFooterSelectionResult(applyInlineWrap(footerDraft, start, end, marker))
  }

  function handleToolbarList(mode: 'bullet' | 'number') {
    const textarea = footerTextareaRef.current
    const start = textarea?.selectionStart ?? footerDraft.length
    const end = textarea?.selectionEnd ?? footerDraft.length
    applyFooterSelectionResult(applyLinePrefix(footerDraft, start, end, mode))
  }

  function handleApplyTemplate(template: string) {
    setReceiptError('')
    setReceiptMessage('')
    setFooterDraft(template)
    requestAnimationFrame(() => {
      const textarea = footerTextareaRef.current
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(template.length, template.length)
    })
  }

  function handleResetReceiptDraft() {
    setFooterDraft('')
    setFooterAlign('center')
    setStickerNote('')
    setStickerBold(false)
    setStickerUppercase(false)
    setReceiptError('')
    setReceiptMessage('Default text loaded. Click Save Text Settings to apply.')
  }

  async function saveReceiptSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ownerToken || !canCustomizeFooter || isReadOnly) return

    setSavingReceipt(true)
    setReceiptError('')
    setReceiptMessage('')
    setError('')
    setMessage('')
    try {
      const updated = await api.updateOwnerReceiptSettings(
        {
          bill_footer_text: footerDraft,
          bill_footer_align: footerAlign,
          barcode_label_note: stickerNote,
          barcode_label_note_bold: stickerBold,
          barcode_label_note_uppercase: stickerUppercase,
        },
        ownerToken,
      )
      onReceiptSettingsChange(updated)
      setFooterDraft(updated.bill_footer_text)
      setFooterAlign(updated.bill_footer_align)
      setStickerNote(updated.barcode_label_note)
      setStickerBold(updated.barcode_label_note_bold)
      setStickerUppercase(updated.barcode_label_note_uppercase)
      setReceiptMessage('Receipt & barcode sticker text saved.')
    } catch (cause) {
      if (cause instanceof api.ApiError && (cause.code === 'FEATURE_LOCKED' || cause.code === 'PLAN_EXPIRED' || cause.code === 'ACCOUNT_SUSPENDED')) {
        setReceiptError(cause.message)
      } else if (api.isOwnerTokenError(cause)) {
        lockOwnerPage('Your Owner Page unlock expired or is no longer valid. Enter your Owner Sudo Password to unlock it again.')
      } else {
        setReceiptError(cause instanceof Error ? cause.message : 'Could not save receipt text settings.')
      }
    } finally {
      setSavingReceipt(false)
    }
  }

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setUnlocking(true)
    setError('')
    setMessage('')
    try {
      const result = await api.verifyOwnerSudo(sudoPassword)
      const token = result.owner_token.trim()
      if (!token || result.expires_in_seconds <= 0) {
        throw new Error('The server returned an invalid Owner Page unlock.')
      }
      api.saveOwnerToken(user.id, token, result.expires_in_seconds)
      setOwnerToken(token)
      setSudoPassword('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not unlock the Owner Page.')
    } finally {
      setUnlocking(false)
    }
  }

  async function uploadLogo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const file = fileInput.current?.files?.[0]
    if (!file || !ownerToken) return

    setSavingLogo(true)
    setError('')
    setMessage('')
    try {
      const dataUrl = await prepareBrandLogo(file)
      if (dataUrlByteLength(dataUrl) > MAX_LOGO_BYTES) {
        throw new Error('The compressed logo must be 250 KB or smaller.')
      }
      const result = await api.uploadBrandLogo(dataUrl, ownerToken)
      onLogoChange(result.brand_logo_data_url)
      setMessage('Brand logo updated. New PDFs will use this logo.')
    } catch (cause) {
      handleProtectedError(cause, 'Could not upload the brand logo.')
    } finally {
      setSavingLogo(false)
      if (fileInput.current) fileInput.current.value = ''
    }
  }

  async function resetLogo() {
    if (!ownerToken) return
    setSavingLogo(true)
    setError('')
    setMessage('')
    try {
      const result = await api.resetBrandLogo(ownerToken)
      onLogoChange(result.brand_logo_data_url)
      setMessage('The default logo will be used on new PDFs.')
    } catch (cause) {
      handleProtectedError(cause, 'Could not reset the brand logo.')
    } finally {
      setSavingLogo(false)
    }
  }

  async function changeSudoPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ownerToken) return
    if (newSudoPassword.trim().length < 6) {
      setError('New Owner Sudo Password must be at least 6 characters long.')
      return
    }
    if (newSudoPassword !== confirmSudoPassword) {
      setError('New Owner Sudo Passwords do not match.')
      return
    }
    if (
      newSudoPassword === normalAccountPassword ||
      newSudoPassword.trim() === normalAccountPassword.trim()
    ) {
      setError('Owner Sudo Password must be different from your normal account password.')
      return
    }

    setSavingPassword(true)
    setError('')
    setMessage('')
    try {
      await api.changeOwnerSudo(currentSudoPassword, newSudoPassword, ownerToken)
      lockOwnerPage('Owner Sudo Password changed. The Owner Page is locked; unlock it with the new password.')
    } catch (cause) {
      handleProtectedError(cause, 'Could not change the Owner Sudo Password.')
    } finally {
      setSavingPassword(false)
    }
  }

  if (!ownerToken) {
    return (
      <section className="page-content owner-page owner-unlock">
        <form className="panel owner-unlock-card" onSubmit={unlock}>
          <p className="eyebrow">OWNER SETTINGS</p>
          <h1>Enter Owner Sudo Password</h1>
          <p className="heading-subtitle">Unlock the protected settings for this shop.</p>
          {message && <p className="status-message" role="status">{message}</p>}
          <label className="auth-field">
            <span>Owner Sudo Password</span>
            <input
              type="password"
              value={sudoPassword}
              onChange={(event) => setSudoPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
          </label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button type="submit" className="button button-primary" disabled={unlocking}>
            {unlocking ? 'Unlocking...' : 'Unlock Owner Page'}
          </button>
        </form>
      </section>
    )
  }

  const logoDataUrl = user.brand_logo_data_url || null
  const defaultFooter = savedReceipt?.default_bill_footer_text || DEFAULT_BILL_FOOTER_TEXT
  const effectivePreviewFooter = canCustomizeFooter
    ? (footerDraft.trim() ? footerDraft : defaultFooter)
    : defaultFooter
  const effectivePreviewAlign: ReceiptAlign = canCustomizeFooter ? footerAlign : 'center'
  const whatsAppPreviewRaw = formatFooterForWhatsApp(effectivePreviewFooter)
  const smsPreviewText = formatFooterForSms(effectivePreviewFooter)
  const smsCharCount = smsPreviewText.length
  const smsSegments = smsCharCount === 0 ? 0 : Math.ceil(smsCharCount / 160)
  const normalizedDraftSticker = stickerNote.replace(/\s+/g, ' ').trim()
  const previewStickerNote = canCustomizeFooter
    ? (stickerUppercase ? normalizedDraftSticker.toUpperCase() : normalizedDraftSticker)
    : ''
  const receiptControlsDisabled = !canCustomizeFooter || isReadOnly || savingReceipt

  return (
    <div className="page-content owner-page">
      <div className="page-heading owner-page-heading">
        <div>
          <p className="eyebrow">OWNER SETTINGS</p>
          <h1>Owner Page</h1>
          <p className="heading-subtitle">Manage your shop branding and Owner Sudo Password.</p>
        </div>
        <button type="button" className="button button-secondary" onClick={() => lockOwnerPage('Owner Page locked.')}>
          Lock Owner Page
        </button>
      </div>

      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p className="status-message" role="status">{message}</p>}
      {isReadOnly && (
        <p className="sub-inline-readonly" role="status">
          Read-only mode — renew your plan to upload a logo or change your Owner Sudo Password.
        </p>
      )}

      <section className="panel owner-settings-card" aria-labelledby="owner-logo-title">
        <div>
          <p className="eyebrow">PDF BRANDING</p>
          <h2 id="owner-logo-title">Brand Logo for PDFs</h2>
          <p className="heading-subtitle">This logo appears on downloaded reports and receipts.</p>
        </div>
        <div className="owner-logo-preview">
          {logoDataUrl ? (
            <img src={logoDataUrl} alt={`${user.shop_name} logo preview`} />
          ) : (
            <span className="owner-logo-default">{user.shop_name.trim().slice(0, 1).toUpperCase() || 'S'}</span>
          )}
          <span>{logoDataUrl ? 'Custom logo active' : 'Using default logo'}</span>
        </div>
        <form className="owner-logo-form" onSubmit={uploadLogo}>
          <label className="auth-field">
            <span>Choose image (PNG, JPG, JPEG, or WebP)</span>
            <input
              ref={fileInput}
              type="file"
              accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
              required
            />
          </label>
          <div className="owner-card-actions">
            <button type="submit" className="button button-primary" disabled={savingLogo || isReadOnly}>
              {savingLogo ? 'Saving...' : 'Upload Logo'}
            </button>
            <button
              type="button"
              className="button button-secondary"
              onClick={resetLogo}
              disabled={savingLogo || !logoDataUrl || isReadOnly}
            >
              Reset to Default Logo
            </button>
          </div>
        </form>
      </section>

      <section className="panel owner-settings-card owner-receipt-card" aria-labelledby="owner-receipt-title">
        <div className="owner-receipt-header">
          <div>
            <p className="eyebrow">RECEIPTS &amp; LABELS</p>
            <h2 id="owner-receipt-title">Receipt &amp; Barcode Sticker Text</h2>
            <p className="heading-subtitle">
              Customize the footer shown on WhatsApp, SMS, and PDF receipts, plus the bottom line on 50mm × 30mm barcode stickers.
            </p>
          </div>
          {!canCustomizeFooter && (
            <button
              type="button"
              className="owner-receipt-lock-badge"
              onClick={() => onOpenUpgrade({
                title: 'Custom Bill Footer & Barcode Sticker Note',
                description: 'Personalize WhatsApp, SMS, and PDF bill footers and add a bottom note on barcode stickers with the Medium Scale plan.',
                requiredPlan: 'medium',
              })}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="4" y="11" width="16" height="10" rx="2" />
                <path d="M8 11V7a4 4 0 0 1 8 0v4" />
              </svg>
              Medium Plan
            </button>
          )}
        </div>

        <form className="owner-receipt-form" onSubmit={saveReceiptSettings}>
          <div className="owner-receipt-grid">
            <div className="owner-receipt-panel">
              <div className="owner-receipt-label-row">
                <label htmlFor="owner-bill-footer-input" className="owner-receipt-label">
                  Bill Footer Message
                </label>
                <span className={`owner-receipt-counter ${footerDraft.length >= MAX_BILL_FOOTER_LENGTH ? 'is-limit' : ''}`}>
                  {canCustomizeFooter ? `${footerDraft.length} / ${MAX_BILL_FOOTER_LENGTH}` : 'Default only'}
                </span>
              </div>

              <div className="owner-receipt-templates" aria-label="Quick footer templates">
                <span className="owner-receipt-sublabel">Starter templates:</span>
                <button
                  type="button"
                  className="owner-receipt-pill"
                  disabled={receiptControlsDisabled}
                  onClick={() => handleApplyTemplate(DEFAULT_BILL_FOOTER_TEXT)}
                >
                  Default Thank You
                </button>
                <button
                  type="button"
                  className="owner-receipt-pill"
                  disabled={receiptControlsDisabled}
                  onClick={() => handleApplyTemplate(EXCHANGE_POLICY_FOOTER_TEMPLATE)}
                >
                  10-Day Exchange Policy
                </button>
              </div>

              <div className="owner-receipt-toolbar" role="toolbar" aria-label="Bill footer formatting">
                <div className="owner-receipt-toolbar-group">
                  <button
                    type="button"
                    className="owner-receipt-tool-btn"
                    title="Bold (*text*)"
                    aria-label="Bold"
                    disabled={receiptControlsDisabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleToolbarWrap('*')}
                  >
                    <strong>B</strong>
                  </button>
                  <button
                    type="button"
                    className="owner-receipt-tool-btn"
                    title="Italic (_text_)"
                    aria-label="Italic"
                    disabled={receiptControlsDisabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleToolbarWrap('_')}
                  >
                    <em>I</em>
                  </button>
                  <button
                    type="button"
                    className="owner-receipt-tool-btn"
                    title="Strikethrough (~text~)"
                    aria-label="Strikethrough"
                    disabled={receiptControlsDisabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleToolbarWrap('~')}
                  >
                    <span style={{ textDecoration: 'line-through' }}>S</span>
                  </button>
                  <button
                    type="button"
                    className="owner-receipt-tool-btn owner-receipt-tool-btn-wide"
                    title="Bullet list (- )"
                    aria-label="Bullet list"
                    disabled={receiptControlsDisabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleToolbarList('bullet')}
                  >
                    • List
                  </button>
                  <button
                    type="button"
                    className="owner-receipt-tool-btn owner-receipt-tool-btn-wide"
                    title="Numbered list (1. )"
                    aria-label="Numbered list"
                    disabled={receiptControlsDisabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleToolbarList('number')}
                  >
                    1. List
                  </button>
                </div>

                <div className="owner-receipt-toolbar-group" role="group" aria-label="PDF footer alignment">
                  <button
                    type="button"
                    className={`owner-receipt-tool-btn owner-receipt-tool-btn-wide ${effectivePreviewAlign === 'left' ? 'is-active' : ''}`}
                    aria-pressed={effectivePreviewAlign === 'left'}
                    disabled={receiptControlsDisabled}
                    onClick={() => {
                      setReceiptError('')
                      setReceiptMessage('')
                      setFooterAlign('left')
                    }}
                  >
                    Left
                  </button>
                  <button
                    type="button"
                    className={`owner-receipt-tool-btn owner-receipt-tool-btn-wide ${effectivePreviewAlign === 'center' ? 'is-active' : ''}`}
                    aria-pressed={effectivePreviewAlign === 'center'}
                    disabled={receiptControlsDisabled}
                    onClick={() => {
                      setReceiptError('')
                      setReceiptMessage('')
                      setFooterAlign('center')
                    }}
                  >
                    Center
                  </button>
                </div>
              </div>

              <textarea
                id="owner-bill-footer-input"
                ref={footerTextareaRef}
                className="owner-receipt-textarea"
                rows={4}
                maxLength={MAX_BILL_FOOTER_LENGTH}
                disabled={receiptControlsDisabled}
                placeholder={defaultFooter}
                value={canCustomizeFooter ? footerDraft : defaultFooter}
                onChange={(event) => {
                  setReceiptError('')
                  setReceiptMessage('')
                  setFooterDraft(event.target.value)
                }}
              />
              <p className="owner-receipt-hint">
                WhatsApp syntax: <code>*bold*</code>, <code>_italic_</code>, <code>~strike~</code>, <code>- </code> bullets, <code>1. </code> numbered lists.
                {!canCustomizeFooter && ' Upgrade to Medium Scale to customize.'}
              </p>

              <div className="owner-receipt-preview-box">
                <div className="owner-receipt-preview-tabs" role="tablist" aria-label="Bill footer preview channels">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewTab === 'whatsapp'}
                    className={`owner-receipt-tab ${previewTab === 'whatsapp' ? 'is-active' : ''}`}
                    onClick={() => setPreviewTab('whatsapp')}
                  >
                    WhatsApp
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewTab === 'sms'}
                    className={`owner-receipt-tab ${previewTab === 'sms' ? 'is-active' : ''}`}
                    onClick={() => setPreviewTab('sms')}
                  >
                    SMS
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={previewTab === 'pdf'}
                    className={`owner-receipt-tab ${previewTab === 'pdf' ? 'is-active' : ''}`}
                    onClick={() => setPreviewTab('pdf')}
                  >
                    PDF Bill
                  </button>
                </div>

                {previewTab === 'whatsapp' && (
                  <div className="owner-receipt-preview-panel owner-receipt-preview-wa" role="tabpanel">
                    <div className="owner-receipt-wa-bubble">
                      {renderParsedFooterLines(whatsAppPreviewRaw)}
                    </div>
                  </div>
                )}

                {previewTab === 'sms' && (
                  <div className="owner-receipt-preview-panel owner-receipt-preview-sms" role="tabpanel">
                    <pre className="owner-receipt-sms-text">{smsPreviewText}</pre>
                    <div className="owner-receipt-sms-meta">
                      <span>Plain GSM-friendly text (markers stripped)</span>
                      <span>
                        {smsCharCount} chars{smsSegments > 0 ? ` · ${smsSegments} SMS` : ''}
                      </span>
                    </div>
                  </div>
                )}

                {previewTab === 'pdf' && (
                  <div className="owner-receipt-preview-panel owner-receipt-preview-pdf" role="tabpanel">
                    <div
                      className="owner-receipt-pdf-paper"
                      style={{ textAlign: effectivePreviewAlign }}
                    >
                      {renderParsedFooterLines(effectivePreviewFooter)}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="owner-receipt-panel owner-receipt-sticker-panel">
              <div className="owner-receipt-label-row">
                <label htmlFor="owner-sticker-note-input" className="owner-receipt-label">
                  Bottom Barcode Sticker Note
                </label>
                <span className={`owner-receipt-counter ${stickerNote.length >= MAX_BARCODE_LABEL_NOTE_LENGTH ? 'is-limit' : ''}`}>
                  {canCustomizeFooter ? `${stickerNote.length} / ${MAX_BARCODE_LABEL_NOTE_LENGTH}` : 'Locked'}
                </span>
              </div>

              <input
                id="owner-sticker-note-input"
                type="text"
                className="owner-receipt-input"
                maxLength={MAX_BARCODE_LABEL_NOTE_LENGTH}
                disabled={receiptControlsDisabled}
                placeholder="Exchange within 10 days"
                value={canCustomizeFooter ? stickerNote : ''}
                onChange={(event) => {
                  setReceiptError('')
                  setReceiptMessage('')
                  setStickerNote(event.target.value.replace(/[\r\n\t]+/g, ' '))
                }}
              />

              <div className="owner-receipt-sticker-toggles" role="group" aria-label="Barcode sticker note style">
                <button
                  type="button"
                  className={`owner-receipt-tool-btn owner-receipt-tool-btn-wide ${canCustomizeFooter && stickerBold ? 'is-active' : ''}`}
                  aria-pressed={canCustomizeFooter && stickerBold}
                  disabled={receiptControlsDisabled}
                  onClick={() => {
                    setReceiptError('')
                    setReceiptMessage('')
                    setStickerBold((prev) => !prev)
                  }}
                >
                  <strong>Bold</strong>
                </button>
                <button
                  type="button"
                  className={`owner-receipt-tool-btn owner-receipt-tool-btn-wide ${canCustomizeFooter && stickerUppercase ? 'is-active' : ''}`}
                  aria-pressed={canCustomizeFooter && stickerUppercase}
                  disabled={receiptControlsDisabled}
                  onClick={() => {
                    setReceiptError('')
                    setReceiptMessage('')
                    setStickerUppercase((prev) => !prev)
                  }}
                >
                  UPPERCASE
                </button>
              </div>

              <div className="owner-receipt-sticker-stage">
                <span className="owner-receipt-sublabel">Live 50mm × 30mm sticker preview</span>
                <div className="owner-receipt-sticker" aria-label="50mm by 30mm barcode sticker preview">
                  <div className="owner-receipt-sticker-shop">{user.shop_name}</div>
                  <div className="owner-receipt-sticker-item">Cotton Denim Jeans</div>
                  <svg
                    className="owner-receipt-sticker-barcode"
                    viewBox={`0 0 ${SAMPLE_BARCODE_TOTAL_WIDTH} 36`}
                    preserveAspectRatio="none"
                    shapeRendering="crispEdges"
                    aria-hidden="true"
                  >
                    {SAMPLE_BARCODE_BARS.map((bar, idx) => (
                      <rect key={idx} x={bar.x} y={0} width={bar.width} height={36} fill="#000000" />
                    ))}
                  </svg>
                  <div className="owner-receipt-sticker-code">DE001</div>
                  <div className="owner-receipt-sticker-price">LKR 3,500.00</div>
                  <div
                    className="owner-receipt-sticker-note"
                    style={{
                      fontWeight: canCustomizeFooter && stickerBold ? 800 : 500,
                      textTransform: canCustomizeFooter && stickerUppercase ? 'uppercase' : 'none',
                    }}
                  >
                    {previewStickerNote || '\u00A0'}
                  </div>
                </div>
              </div>
              <p className="owner-receipt-hint">
                Printed in pure black on white underneath the item price. Leave blank to hide.
              </p>
            </div>
          </div>

          {receiptError && <p className="form-error owner-receipt-feedback" role="alert">{receiptError}</p>}
          {receiptMessage && <p className="status-message owner-receipt-feedback" role="status">{receiptMessage}</p>}

          <div className="owner-receipt-actions">
            <button
              type="submit"
              className="owner-receipt-save-btn"
              disabled={receiptControlsDisabled}
            >
              {savingReceipt ? 'Saving...' : 'Save Text Settings'}
            </button>
            <button
              type="button"
              className="owner-receipt-reset-btn"
              disabled={receiptControlsDisabled}
              onClick={handleResetReceiptDraft}
            >
              Reset to Default
            </button>
          </div>
        </form>
      </section>

      <section className="panel owner-settings-card owner-printer-card" aria-labelledby="owner-printer-title">
        <div className="owner-printer-header">
          <div>
            <p className="eyebrow">HARDWARE &amp; PRINTERS</p>
            <h2 id="owner-printer-title">Hardware &amp; Printer Settings (This Device)</h2>
            <p className="heading-subtitle">
              Saved locally to <strong>this device</strong> only — your counter Android tablet and back-office Windows PC keep independent printer settings. Available on all plans.
            </p>
          </div>
          <span className="owner-printer-device-pill">This Device Only</span>
        </div>

        <form className="owner-printer-form" onSubmit={handleSaveDeviceSettings}>
          <div className="owner-printer-grid">
            {/* Subsection 1: Thermal Receipt Printer */}
            <div className="owner-printer-panel">
              <div className="owner-printer-subhead">
                <h3>Thermal Receipt Printer</h3>
                <span>Plain-text English • 1 copy</span>
              </div>

              <div className="owner-printer-fields">
                <label className="owner-printer-field">
                  <span>Receipt Header Phone (Optional)</span>
                  <input
                    type="text"
                    className="owner-receipt-input"
                    maxLength={MAX_RECEIPT_HEADER_PHONE_LENGTH}
                    placeholder="e.g. 077 123 4567"
                    value={deviceSettings.receiptHeader.phone}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        receiptHeader: {
                          ...prev.receiptHeader,
                          phone: event.target.value,
                        },
                      }))
                    }}
                  />
                </label>

                <label className="owner-printer-field">
                  <span>Receipt Header Address (Optional, up to 2 short lines)</span>
                  <textarea
                    className="owner-receipt-textarea owner-printer-textarea"
                    rows={2}
                    maxLength={MAX_RECEIPT_HEADER_ADDRESS_LENGTH}
                    placeholder={'No. 12, Main Street\nColombo 07'}
                    value={deviceSettings.receiptHeader.address}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        receiptHeader: {
                          ...prev.receiptHeader,
                          address: event.target.value,
                        },
                      }))
                    }}
                  />
                </label>

                <div className="owner-printer-row-2">
                  <label className="owner-printer-field">
                    <span>Print Mode</span>
                    <select
                      className="owner-printer-select"
                      value={deviceSettings.receiptPrinter.engine}
                      onChange={(event) => {
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          receiptPrinter: {
                            ...prev.receiptPrinter,
                            engine: event.target.value as ReceiptPrinterEngine,
                          },
                        }))
                      }}
                    >
                      <option value="rawbt_escpos">Android Tablet — Bluetooth RawBT</option>
                      <option value="browser_print">Windows PC / Wi-Fi — Browser Print</option>
                    </select>
                  </label>

                  <label className="owner-printer-field">
                    <span>Paper Width</span>
                    <select
                      className="owner-printer-select"
                      value={deviceSettings.receiptPrinter.paperWidth}
                      onChange={(event) => {
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          receiptPrinter: {
                            ...prev.receiptPrinter,
                            paperWidth: event.target.value as ReceiptPaperWidth,
                          },
                        }))
                      }}
                    >
                      <option value="80mm">80mm (48 chars)</option>
                      <option value="58mm">58mm (32 chars)</option>
                    </select>
                  </label>
                </div>
              </div>

              <div className="owner-printer-toggles">
                <label className="owner-printer-toggle">
                  <span>
                    <strong>Auto-Print Bill on Done</strong>
                    <small>Print 1 customer copy automatically when closing a completed sale.</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={deviceSettings.receiptPrinter.autoPrintOnDone}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        receiptPrinter: {
                          ...prev.receiptPrinter,
                          autoPrintOnDone: event.target.checked,
                        },
                      }))
                    }}
                  />
                </label>

                <label className="owner-printer-toggle">
                  <span>
                    <strong>Bottom Bill Barcode (Code 128)</strong>
                    <small>Scannable bill number barcode for fast 10-day return lookup.</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={deviceSettings.receiptPrinter.printBillBarcode}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        receiptPrinter: {
                          ...prev.receiptPrinter,
                          printBillBarcode: event.target.checked,
                        },
                      }))
                    }}
                  />
                </label>

                <label className="owner-printer-toggle">
                  <span>
                    <strong>Auto-Cut Paper</strong>
                    <small>Send partial cut command after printing (RawBT ESC/POS).</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={deviceSettings.receiptPrinter.autoCut}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        receiptPrinter: {
                          ...prev.receiptPrinter,
                          autoCut: event.target.checked,
                        },
                      }))
                    }}
                  />
                </label>

                <label className="owner-printer-toggle">
                  <span>
                    <strong>Open Cash Drawer (RJ11)</strong>
                    <small>Send RJ11 pulse on receipt print (RawBT ESC/POS).</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={deviceSettings.receiptPrinter.openCashDrawer}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        receiptPrinter: {
                          ...prev.receiptPrinter,
                          openCashDrawer: event.target.checked,
                        },
                      }))
                    }}
                  />
                </label>
              </div>

              {(() => {
                const sampleLayout = buildThermalReceiptLines({
                  bill: createSampleTestBill(),
                  shopName: user.shop_name,
                  receiptSettings: savedReceipt ?? null,
                  deviceSettings,
                })
                return (
                  <div className="owner-printer-preview-wrap">
                    <span className="owner-receipt-sublabel">
                      Live {deviceSettings.receiptPrinter.paperWidth} monochrome preview ({sampleLayout.width} cols)
                    </span>
                    <div
                      className={`owner-printer-paper ${deviceSettings.receiptPrinter.paperWidth === '58mm' ? 'is-58mm' : 'is-80mm'}`}
                      aria-label="Thermal receipt monochrome preview"
                    >
                      <div className="owner-printer-paper-shop">{sampleLayout.headerShopLines.join('\n')}</div>
                      {sampleLayout.headerAddressLines.map((line, i) => (
                        <div key={`addr-${i}`} className="owner-printer-paper-center">{line}</div>
                      ))}
                      {sampleLayout.headerPhoneLine && (
                        <div className="owner-printer-paper-center">{sampleLayout.headerPhoneLine}</div>
                      )}
                      <div className="owner-printer-paper-div">{'-'.repeat(sampleLayout.width)}</div>
                      <div>{sampleLayout.metaLines[0]}</div>
                      <div>{sampleLayout.metaLines[1]}</div>
                      <div className="owner-printer-paper-div">{'-'.repeat(sampleLayout.width)}</div>
                      {sampleLayout.itemBlocks[0]?.lines.slice(0, 1).map((item, i) => (
                        <div key={`item-${i}`}>
                          {item.nameLines.map((l, li) => <div key={li}>{l}</div>)}
                          <div className="owner-printer-paper-pricing">{item.detailDisplayLine}</div>
                        </div>
                      ))}
                      <div className="owner-printer-paper-div">{'-'.repeat(sampleLayout.width)}</div>
                      {sampleLayout.totalLines
                        .filter((l) => l.label === 'Subtotal' || l.label === 'Discount' || l.bold)
                        .map((line, i) => (
                          line.label !== undefined && line.value !== undefined ? (
                            <div
                              key={`tot-${i}`}
                              className={`owner-printer-paper-row${line.bold ? ' owner-printer-paper-bold' : ''}`}
                            >
                              <span>{line.label}</span>
                              <span>{line.value}</span>
                            </div>
                          ) : (
                            <div key={`tot-${i}`} className={line.bold ? 'owner-printer-paper-bold' : undefined}>
                              {line.text}
                            </div>
                          )
                        ))}
                      <div className="owner-printer-paper-div">{'-'.repeat(sampleLayout.width)}</div>
                      <div style={{ textAlign: sampleLayout.footerAlign }}>
                        {sampleLayout.footerLines.slice(0, 3).map((segs, i) => (
                          <div key={`ft-${i}`}>
                            {segs.map((seg, si) => (
                              <span key={si} style={{ fontWeight: seg.bold ? 700 : 400 }}>{seg.text}</span>
                            ))}
                          </div>
                        ))}
                      </div>
                      {deviceSettings.receiptPrinter.printBillBarcode && sampleLayout.barcodeValue && (
                        <div className="owner-printer-paper-barcode">
                          <svg
                            viewBox={`0 0 ${SAMPLE_BARCODE_TOTAL_WIDTH} 28`}
                            preserveAspectRatio="none"
                            shapeRendering="crispEdges"
                            aria-hidden="true"
                          >
                            {SAMPLE_BARCODE_BARS.map((bar, idx) => (
                              <rect key={idx} x={bar.x} y={0} width={bar.width} height={28} fill="#000000" />
                            ))}
                          </svg>
                          <span>{sampleLayout.barcodeValue}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })()}
            </div>

            {/* Subsection 2: Barcode Label Printer Defaults (Ready for Step 11) */}
            <div className="owner-printer-panel">
              <div className="owner-printer-subhead">
                <h3>Barcode Label Printer Defaults</h3>
                <span>Saved now • ready for Step 11</span>
              </div>

              <div className="owner-printer-fields">
                <div className="owner-printer-row-2">
                  <label className="owner-printer-field">
                    <span>Print Mode</span>
                    <select
                      className="owner-printer-select"
                      value={deviceSettings.labelPrinter.engine}
                      onChange={(event) => {
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            engine: event.target.value as LabelPrinterEngine,
                          },
                        }))
                      }}
                    >
                      <option value="rawbt_tspl">Android Tablet — RawBT TSPL</option>
                      <option value="browser_print">Windows PC — Browser Print</option>
                    </select>
                  </label>

                  <label className="owner-printer-field">
                    <span>Roll Columns</span>
                    <select
                      className="owner-printer-select"
                      value={String(deviceSettings.labelPrinter.columns)}
                      onChange={(event) => {
                        setPrinterError('')
                        setPrinterMessage('')
                        const cols: LabelRollColumns = event.target.value === '2' ? 2 : 1
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            columns: cols,
                            preset: 'custom',
                          },
                        }))
                      }}
                    >
                      <option value="1">1-Up (1 Column)</option>
                      <option value="2">2-Up (2 Columns)</option>
                    </select>
                  </label>
                </div>

                <label className="owner-printer-field">
                  <span>Roll Size Preset</span>
                  <select
                    className="owner-printer-select"
                    value={deviceSettings.labelPrinter.preset}
                    onChange={(event) => updateLabelPreset(event.target.value as LabelRollPreset)}
                  >
                    <option value="50x30">50×30mm</option>
                    <option value="50x25">50×25mm</option>
                    <option value="40x30">40×30mm</option>
                    <option value="38x25_2up">38×25mm (2-Up)</option>
                    <option value="30x20">30×20mm</option>
                    <option value="custom">Custom</option>
                  </select>
                </label>

                <div className="owner-printer-row-2">
                  <label className="owner-printer-field">
                    <span>Label Width (mm)</span>
                    <input
                      type="number"
                      step="0.5"
                      min={15}
                      max={110}
                      className="owner-receipt-input"
                      value={deviceSettings.labelPrinter.labelWidthMm}
                      onChange={(event) => {
                        const val = Number(event.target.value)
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            preset: 'custom',
                            labelWidthMm: Number.isFinite(val) ? val : prev.labelPrinter.labelWidthMm,
                          },
                        }))
                      }}
                    />
                  </label>

                  <label className="owner-printer-field">
                    <span>Label Height (mm)</span>
                    <input
                      type="number"
                      step="0.5"
                      min={10}
                      max={150}
                      className="owner-receipt-input"
                      value={deviceSettings.labelPrinter.labelHeightMm}
                      onChange={(event) => {
                        const val = Number(event.target.value)
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            preset: 'custom',
                            labelHeightMm: Number.isFinite(val) ? val : prev.labelPrinter.labelHeightMm,
                          },
                        }))
                      }}
                    />
                  </label>
                </div>

                <div className="owner-printer-row-2">
                  <label className="owner-printer-field">
                    <span>Row Gap (mm)</span>
                    <input
                      type="number"
                      step="0.5"
                      min={0}
                      max={15}
                      className="owner-receipt-input"
                      value={deviceSettings.labelPrinter.gapMm}
                      onChange={(event) => {
                        const val = Number(event.target.value)
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            preset: 'custom',
                            gapMm: Number.isFinite(val) ? val : prev.labelPrinter.gapMm,
                          },
                        }))
                      }}
                    />
                  </label>

                  <label className="owner-printer-field">
                    <span>Column Gap (mm)</span>
                    <input
                      type="number"
                      step="0.5"
                      min={0}
                      max={15}
                      className="owner-receipt-input"
                      value={deviceSettings.labelPrinter.columnGapMm}
                      onChange={(event) => {
                        const val = Number(event.target.value)
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            preset: 'custom',
                            columnGapMm: Number.isFinite(val) ? val : prev.labelPrinter.columnGapMm,
                          },
                        }))
                      }}
                    />
                  </label>
                </div>

                <div className="owner-printer-row-3">
                  <label className="owner-printer-field">
                    <span>Print Darkness</span>
                    <select
                      className="owner-printer-select"
                      value={deviceSettings.labelPrinter.darkness}
                      onChange={(event) => {
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            darkness: event.target.value as LabelDarkness,
                          },
                        }))
                      }}
                    >
                      <option value="low">Low</option>
                      <option value="medium">Medium</option>
                      <option value="high">High</option>
                    </select>
                  </label>

                  <label className="owner-printer-field">
                    <span>X Offset (mm)</span>
                    <input
                      type="number"
                      step="0.5"
                      min={-5}
                      max={5}
                      className="owner-receipt-input"
                      value={deviceSettings.labelPrinter.offsetXMm}
                      onChange={(event) => {
                        const val = Number(event.target.value)
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            offsetXMm: Number.isFinite(val) ? val : prev.labelPrinter.offsetXMm,
                          },
                        }))
                      }}
                    />
                  </label>

                  <label className="owner-printer-field">
                    <span>Y Offset (mm)</span>
                    <input
                      type="number"
                      step="0.5"
                      min={-5}
                      max={5}
                      className="owner-receipt-input"
                      value={deviceSettings.labelPrinter.offsetYMm}
                      onChange={(event) => {
                        const val = Number(event.target.value)
                        setPrinterError('')
                        setPrinterMessage('')
                        setDeviceSettings((prev) => ({
                          ...prev,
                          labelPrinter: {
                            ...prev.labelPrinter,
                            offsetYMm: Number.isFinite(val) ? val : prev.labelPrinter.offsetYMm,
                          },
                        }))
                      }}
                    />
                  </label>
                </div>
              </div>

              <div className="owner-printer-toggles">
                <label className="owner-printer-toggle">
                  <span>
                    <strong>Show Shop Name</strong>
                    <small>Display shop header on top of each barcode sticker.</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={deviceSettings.labelPrinter.showShopName}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        labelPrinter: {
                          ...prev.labelPrinter,
                          showShopName: event.target.checked,
                        },
                      }))
                    }}
                  />
                </label>

                <label className="owner-printer-toggle">
                  <span>
                    <strong>Show Selling Price</strong>
                    <small>Display selling price underneath the item code on stickers.</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={deviceSettings.labelPrinter.showPrice}
                    onChange={(event) => {
                      setPrinterError('')
                      setPrinterMessage('')
                      setDeviceSettings((prev) => ({
                        ...prev,
                        labelPrinter: {
                          ...prev.labelPrinter,
                          showPrice: event.target.checked,
                        },
                      }))
                    }}
                  />
                </label>
              </div>
            </div>
          </div>

          {printerError && <p className="form-error owner-receipt-feedback" role="alert">{printerError}</p>}
          {printerMessage && <p className="status-message owner-receipt-feedback" role="status">{printerMessage}</p>}

          <div className="owner-receipt-actions">
            <button type="submit" className="owner-receipt-save-btn">
              Save Device Settings
            </button>
            <button
              type="button"
              className="owner-receipt-reset-btn owner-printer-test-btn"
              onClick={handleTestPrintReceipt}
            >
              Test Print Receipt
            </button>
            <button
              type="button"
              className="owner-receipt-reset-btn"
              onClick={handleResetDeviceSettings}
            >
              Reset Defaults
            </button>
          </div>
        </form>
      </section>

      <section className="panel owner-settings-card" aria-labelledby="owner-password-title">
        <div>
          <p className="eyebrow">SECURITY</p>
          <h2 id="owner-password-title">Change Owner Sudo Password</h2>
        </div>
        <form className="owner-password-form" onSubmit={changeSudoPassword}>
          <label className="auth-field">
            <span>Current Sudo Password</span>
            <input
              type="password"
              value={currentSudoPassword}
              onChange={(event) => setCurrentSudoPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
          </label>
          <label className="auth-field">
            <span>New Sudo Password</span>
            <input
              type="password"
              value={newSudoPassword}
              onChange={(event) => setNewSudoPassword(event.target.value)}
              autoComplete="new-password"
              minLength={6}
              required
            />
          </label>
          <label className="auth-field">
            <span>Confirm New Sudo Password</span>
            <input
              type="password"
              value={confirmSudoPassword}
              onChange={(event) => setConfirmSudoPassword(event.target.value)}
              autoComplete="new-password"
              minLength={6}
              required
            />
          </label>
          <label className="auth-field">
            <span>Normal Account Password</span>
            <input
              type="password"
              value={normalAccountPassword}
              onChange={(event) => setNormalAccountPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
            <small className="auth-field-hint">Used only to ensure the new sudo password is different.</small>
          </label>
          <button type="submit" className="button button-primary" disabled={savingPassword || isReadOnly}>
            {savingPassword ? 'Changing...' : 'Change Sudo Password'}
          </button>
        </form>
      </section>
    </div>
  )
}
