import { useEffect, useRef } from 'react'

export interface UseBarcodeScannerOptions {
  enabled: boolean
  onScan: (normalizedCode: string) => void
  maxInterKeyMs?: number
  minLength?: number
}

export function normalizeScannedCode(raw: string): string {
  return (raw || '')
    .replace(/[\r\n\t]+/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .toUpperCase()
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return Boolean(target.closest('[contenteditable="true"]'))
}

export function useBarcodeScanner({
  enabled,
  onScan,
  maxInterKeyMs = 65,
  minLength = 3,
}: UseBarcodeScannerOptions): void {
  const onScanRef = useRef(onScan)
  onScanRef.current = onScan

  useEffect(() => {
    if (!enabled) return

    let buffer = ''
    let lastKeyTime = 0

    const reset = () => {
      buffer = ''
      lastKeyTime = 0
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return
      if (isEditableElement(event.target)) {
        reset()
        return
      }

      const now = performance.now()
      if (event.key === 'Enter') {
        if (buffer.length >= minLength && now - lastKeyTime <= maxInterKeyMs * 2) {
          event.preventDefault()
          event.stopPropagation()
          const scanned = normalizeScannedCode(buffer)
          reset()
          if (scanned.length >= minLength) {
            onScanRef.current(scanned)
          }
        } else {
          reset()
        }
        return
      }

      if (event.key.length !== 1) return
      const charCode = event.key.charCodeAt(0)
      if (charCode < 0x20 || charCode > 0x7e) return

      if (lastKeyTime > 0 && now - lastKeyTime > maxInterKeyMs) {
        buffer = ''
      }
      buffer += event.key
      lastKeyTime = now
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [enabled, maxInterKeyMs, minLength])
}
