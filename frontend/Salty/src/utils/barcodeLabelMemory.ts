import type { ReceiptSettings } from '../types'

export interface RememberedLabelNote {
  bottomText: string
  bottomBold: boolean
  bottomUppercase: boolean
}

export interface BarcodeLabelMemory {
  itemNotes: Record<string, RememberedLabelNote>
  recentNotes: string[]
}

export const BARCODE_ITEM_NOTES_STORAGE_PREFIX = 'salty_barcode_item_notes_v1_'
export const MAX_BARCODE_BOTTOM_TEXT_LENGTH = 32
const MAX_RECENT_NOTES = 5

export function getBarcodeMemoryStorageKey(shopId: number): string {
  return `${BARCODE_ITEM_NOTES_STORAGE_PREFIX}${shopId}`
}

export function normalizeBarcodeItemKey(code: string): string {
  return (code || '').trim().toUpperCase()
}

export function normalizeBarcodeBottomText(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_BARCODE_BOTTOM_TEXT_LENGTH)
}

function emptyMemory(): BarcodeLabelMemory {
  return { itemNotes: {}, recentNotes: [] }
}

function normalizeMemory(raw: unknown): BarcodeLabelMemory {
  if (!raw || typeof raw !== 'object') return emptyMemory()
  const obj = raw as { itemNotes?: unknown; recentNotes?: unknown }

  const itemNotes: Record<string, RememberedLabelNote> = {}
  if (obj.itemNotes && typeof obj.itemNotes === 'object') {
    for (const [key, value] of Object.entries(obj.itemNotes as Record<string, unknown>)) {
      const normalizedKey = normalizeBarcodeItemKey(key)
      if (!normalizedKey || !value || typeof value !== 'object') continue
      const entry = value as Partial<RememberedLabelNote>
      itemNotes[normalizedKey] = {
        bottomText: normalizeBarcodeBottomText(entry.bottomText),
        bottomBold: Boolean(entry.bottomBold),
        bottomUppercase: Boolean(entry.bottomUppercase),
      }
    }
  }

  const recentNotes: string[] = []
  if (Array.isArray(obj.recentNotes)) {
    for (const entry of obj.recentNotes) {
      const normalized = normalizeBarcodeBottomText(typeof entry === 'string' ? entry : '')
      if (normalized && !recentNotes.includes(normalized)) {
        recentNotes.push(normalized)
        if (recentNotes.length >= MAX_RECENT_NOTES) break
      }
    }
  }

  return { itemNotes, recentNotes }
}

export function loadBarcodeLabelMemory(shopId: number): BarcodeLabelMemory {
  if (typeof window === 'undefined') return emptyMemory()
  try {
    const raw = window.localStorage.getItem(getBarcodeMemoryStorageKey(shopId))
    if (!raw) return emptyMemory()
    return normalizeMemory(JSON.parse(raw))
  } catch {
    return emptyMemory()
  }
}

export function saveItemBottomNote(
  shopId: number,
  itemCode: string,
  note: RememberedLabelNote,
): BarcodeLabelMemory {
  const memory = loadBarcodeLabelMemory(shopId)
  const key = normalizeBarcodeItemKey(itemCode)
  const cleanedText = normalizeBarcodeBottomText(note.bottomText)

  if (key) {
    memory.itemNotes[key] = {
      bottomText: cleanedText,
      bottomBold: Boolean(note.bottomBold),
      bottomUppercase: Boolean(note.bottomUppercase),
    }
  }

  if (cleanedText) {
    memory.recentNotes = [
      cleanedText,
      ...memory.recentNotes.filter((entry) => entry !== cleanedText),
    ].slice(0, MAX_RECENT_NOTES)
  }

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        getBarcodeMemoryStorageKey(shopId),
        JSON.stringify(memory),
      )
    } catch {
      // Ignore storage quota/access errors.
    }
  }
  return memory
}

export function resolveInitialBottomNote(
  shopId: number,
  itemCode: string,
  receiptSettings?: ReceiptSettings | null,
): RememberedLabelNote {
  const memory = loadBarcodeLabelMemory(shopId)
  const key = normalizeBarcodeItemKey(itemCode)
  if (key && Object.prototype.hasOwnProperty.call(memory.itemNotes, key)) {
    return memory.itemNotes[key]
  }

  const shopDefault = normalizeBarcodeBottomText(
    receiptSettings?.effective_barcode_label_note,
  )
  if (shopDefault) {
    return {
      bottomText: shopDefault,
      bottomBold: Boolean(receiptSettings?.barcode_label_note_bold),
      bottomUppercase: Boolean(receiptSettings?.barcode_label_note_uppercase),
    }
  }

  return {
    bottomText: '',
    bottomBold: false,
    bottomUppercase: false,
  }
}
