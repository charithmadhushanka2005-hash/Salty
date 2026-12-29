export type ReceiptPrinterEngine = 'rawbt_escpos' | 'browser_print'
export type ReceiptPaperWidth = '80mm' | '58mm'

export type LabelPrinterEngine = 'rawbt_tspl' | 'browser_print'
export type LabelRollColumns = 1 | 2
export type LabelRollPreset =
  | '50x30'
  | '50x25'
  | '40x30'
  | '38x25_2up'
  | '30x20'
  | 'custom'
export type LabelDarkness = 'low' | 'medium' | 'high'

export interface ReceiptHeaderSettings {
  phone: string
  address: string
}

export interface ReceiptPrinterSettings {
  engine: ReceiptPrinterEngine
  paperWidth: ReceiptPaperWidth
  autoPrintOnDone: boolean
  autoCut: boolean
  openCashDrawer: boolean
  printBillBarcode: boolean
}

export interface LabelPrinterSettings {
  engine: LabelPrinterEngine
  columns: LabelRollColumns
  preset: LabelRollPreset
  labelWidthMm: number
  labelHeightMm: number
  gapMm: number
  columnGapMm: number
  darkness: LabelDarkness
  offsetXMm: number
  offsetYMm: number
  showShopName: boolean
  showPrice: boolean
}

export interface DevicePrinterSettings {
  receiptHeader: ReceiptHeaderSettings
  receiptPrinter: ReceiptPrinterSettings
  labelPrinter: LabelPrinterSettings
}

export const PRINTER_SETTINGS_STORAGE_PREFIX = 'salty_device_printer_settings_v1_'
export const MAX_RECEIPT_HEADER_PHONE_LENGTH = 40
export const MAX_RECEIPT_HEADER_ADDRESS_LENGTH = 120

export interface LabelPresetSpec {
  label: string
  columns: LabelRollColumns
  labelWidthMm: number
  labelHeightMm: number
  gapMm: number
  columnGapMm: number
}

export const LABEL_PRESET_SPECS: Record<Exclude<LabelRollPreset, 'custom'>, LabelPresetSpec> = {
  '50x30': {
    label: '50×30mm',
    columns: 1,
    labelWidthMm: 50,
    labelHeightMm: 30,
    gapMm: 2,
    columnGapMm: 2,
  },
  '50x25': {
    label: '50×25mm',
    columns: 1,
    labelWidthMm: 50,
    labelHeightMm: 25,
    gapMm: 2,
    columnGapMm: 2,
  },
  '40x30': {
    label: '40×30mm',
    columns: 1,
    labelWidthMm: 40,
    labelHeightMm: 30,
    gapMm: 2,
    columnGapMm: 2,
  },
  '38x25_2up': {
    label: '38×25mm (2-Up)',
    columns: 2,
    labelWidthMm: 38,
    labelHeightMm: 25,
    gapMm: 2,
    columnGapMm: 2,
  },
  '30x20': {
    label: '30×20mm',
    columns: 1,
    labelWidthMm: 30,
    labelHeightMm: 20,
    gapMm: 2,
    columnGapMm: 2,
  },
}

const VALID_RECEIPT_ENGINES = new Set<ReceiptPrinterEngine>(['rawbt_escpos', 'browser_print'])
const VALID_PAPER_WIDTHS = new Set<ReceiptPaperWidth>(['80mm', '58mm'])
const VALID_LABEL_ENGINES = new Set<LabelPrinterEngine>(['rawbt_tspl', 'browser_print'])
const VALID_LABEL_PRESETS = new Set<LabelRollPreset>([
  '50x30',
  '50x25',
  '40x30',
  '38x25_2up',
  '30x20',
  'custom',
])
const VALID_LABEL_DARKNESS = new Set<LabelDarkness>(['low', 'medium', 'high'])

export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return /android/i.test(navigator.userAgent || '')
}

export function getPrinterSettingsStorageKey(shopId: number): string {
  return `${PRINTER_SETTINGS_STORAGE_PREFIX}${shopId}`
}

export function getDefaultDevicePrinterSettings(): DevicePrinterSettings {
  const android = isAndroidDevice()
  return {
    receiptHeader: {
      phone: '',
      address: '',
    },
    receiptPrinter: {
      engine: android ? 'rawbt_escpos' : 'browser_print',
      paperWidth: '80mm',
      autoPrintOnDone: false,
      autoCut: true,
      openCashDrawer: false,
      printBillBarcode: true,
    },
    labelPrinter: {
      engine: android ? 'rawbt_tspl' : 'browser_print',
      columns: 1,
      preset: '50x30',
      labelWidthMm: 50,
      labelHeightMm: 30,
      gapMm: 2,
      columnGapMm: 2,
      darkness: 'medium',
      offsetXMm: 0,
      offsetYMm: 0,
      showShopName: true,
      showPrice: true,
    },
  }
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(num)) return fallback
  const clamped = Math.min(max, Math.max(min, num))
  return Math.round(clamped * 10) / 10
}

function sanitizePhoneHeader(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, MAX_RECEIPT_HEADER_PHONE_LENGTH)
}

function sanitizeAddressHeader(value: unknown): string {
  if (typeof value !== 'string') return ''
  const lines = value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 2)
  return lines.join('\n').slice(0, MAX_RECEIPT_HEADER_ADDRESS_LENGTH)
}

function normalizeSettings(raw: unknown): DevicePrinterSettings {
  const defaults = getDefaultDevicePrinterSettings()
  if (!raw || typeof raw !== 'object') return defaults

  const obj = raw as {
    receiptHeader?: Record<string, unknown>
    receiptPrinter?: Record<string, unknown>
    labelPrinter?: Record<string, unknown>
  }

  const headerRaw = obj.receiptHeader ?? {}
  const receiptRaw = obj.receiptPrinter ?? {}
  const labelRaw = obj.labelPrinter ?? {}

  const receiptEngine = VALID_RECEIPT_ENGINES.has(receiptRaw.engine as ReceiptPrinterEngine)
    ? (receiptRaw.engine as ReceiptPrinterEngine)
    : defaults.receiptPrinter.engine

  const paperWidth = VALID_PAPER_WIDTHS.has(receiptRaw.paperWidth as ReceiptPaperWidth)
    ? (receiptRaw.paperWidth as ReceiptPaperWidth)
    : defaults.receiptPrinter.paperWidth

  const labelEngine = VALID_LABEL_ENGINES.has(labelRaw.engine as LabelPrinterEngine)
    ? (labelRaw.engine as LabelPrinterEngine)
    : defaults.labelPrinter.engine

  const preset = VALID_LABEL_PRESETS.has(labelRaw.preset as LabelRollPreset)
    ? (labelRaw.preset as LabelRollPreset)
    : defaults.labelPrinter.preset

  const darkness = VALID_LABEL_DARKNESS.has(labelRaw.darkness as LabelDarkness)
    ? (labelRaw.darkness as LabelDarkness)
    : defaults.labelPrinter.darkness

  const columns: LabelRollColumns = labelRaw.columns === 2 || labelRaw.columns === '2' ? 2 : 1

  return {
    receiptHeader: {
      phone: sanitizePhoneHeader(headerRaw.phone),
      address: sanitizeAddressHeader(headerRaw.address),
    },
    receiptPrinter: {
      engine: receiptEngine,
      paperWidth,
      autoPrintOnDone: typeof receiptRaw.autoPrintOnDone === 'boolean'
        ? receiptRaw.autoPrintOnDone
        : defaults.receiptPrinter.autoPrintOnDone,
      autoCut: typeof receiptRaw.autoCut === 'boolean'
        ? receiptRaw.autoCut
        : defaults.receiptPrinter.autoCut,
      openCashDrawer: typeof receiptRaw.openCashDrawer === 'boolean'
        ? receiptRaw.openCashDrawer
        : defaults.receiptPrinter.openCashDrawer,
      printBillBarcode: typeof receiptRaw.printBillBarcode === 'boolean'
        ? receiptRaw.printBillBarcode
        : defaults.receiptPrinter.printBillBarcode,
    },
    labelPrinter: {
      engine: labelEngine,
      columns,
      preset,
      labelWidthMm: clampNumber(labelRaw.labelWidthMm, defaults.labelPrinter.labelWidthMm, 15, 110),
      labelHeightMm: clampNumber(labelRaw.labelHeightMm, defaults.labelPrinter.labelHeightMm, 10, 150),
      gapMm: clampNumber(labelRaw.gapMm, defaults.labelPrinter.gapMm, 0, 15),
      columnGapMm: clampNumber(labelRaw.columnGapMm, defaults.labelPrinter.columnGapMm, 0, 15),
      darkness,
      offsetXMm: clampNumber(labelRaw.offsetXMm, defaults.labelPrinter.offsetXMm, -5, 5),
      offsetYMm: clampNumber(labelRaw.offsetYMm, defaults.labelPrinter.offsetYMm, -5, 5),
      showShopName: typeof labelRaw.showShopName === 'boolean'
        ? labelRaw.showShopName
        : defaults.labelPrinter.showShopName,
      showPrice: typeof labelRaw.showPrice === 'boolean'
        ? labelRaw.showPrice
        : defaults.labelPrinter.showPrice,
    },
  }
}

export function loadDevicePrinterSettings(shopId: number): DevicePrinterSettings {
  const defaults = getDefaultDevicePrinterSettings()
  if (typeof window === 'undefined') return defaults
  try {
    const raw = window.localStorage.getItem(getPrinterSettingsStorageKey(shopId))
    if (!raw) return defaults
    return normalizeSettings(JSON.parse(raw))
  } catch {
    return defaults
  }
}

export function saveDevicePrinterSettings(
  shopId: number,
  settings: DevicePrinterSettings,
): DevicePrinterSettings {
  const normalized = normalizeSettings(settings)
  if (typeof window === 'undefined') return normalized
  window.localStorage.setItem(
    getPrinterSettingsStorageKey(shopId),
    JSON.stringify(normalized),
  )
  return normalized
}

export function resetDevicePrinterSettings(shopId: number): DevicePrinterSettings {
  const defaults = getDefaultDevicePrinterSettings()
  if (typeof window === 'undefined') return defaults
  try {
    window.localStorage.removeItem(getPrinterSettingsStorageKey(shopId))
  } catch {
    // Ignore storage removal errors in restricted environments.
  }
  return defaults
}
