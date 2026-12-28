export const DEFAULT_BILL_FOOTER_TEXT = 'Thank you for shopping with us!'
export const EXCHANGE_POLICY_FOOTER_TEMPLATE = [
  '*Thank you for shopping with us!*',
  '- Exchange within _10 days_ with receipt',
  '- No cash refunds',
].join('\n')
export const MAX_BILL_FOOTER_LENGTH = 400
export const MAX_BARCODE_LABEL_NOTE_LENGTH = 32

export type FooterInlineMarker = '*' | '_' | '~'
export type FooterFontStyle = 'normal' | 'bold' | 'italic' | 'bolditalic'

export interface FooterTextSpan {
  text: string
  style: FooterFontStyle
  strike: boolean
}

export interface FooterParsedLine {
  raw: string
  spans: FooterTextSpan[]
}

export interface TextSelectionResult {
  text: string
  selectionStart: number
  selectionEnd: number
}

interface StyleFlags {
  bold: boolean
  italic: boolean
  strike: boolean
}

const MARKER_TO_FLAG: Record<FooterInlineMarker, keyof StyleFlags> = {
  '*': 'bold',
  _: 'italic',
  '~': 'strike',
}

function isInlineMarker(ch: string): ch is FooterInlineMarker {
  return ch === '*' || ch === '_' || ch === '~'
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch)
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch)
}

function flagsToFontStyle(flags: StyleFlags): FooterFontStyle {
  if (flags.bold && flags.italic) return 'bolditalic'
  if (flags.bold) return 'bold'
  if (flags.italic) return 'italic'
  return 'normal'
}

function normalizeFooterRaw(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim()
}

export function resolveEffectiveFooterText(effectiveText: string | null | undefined): string {
  const normalized = normalizeFooterRaw(effectiveText)
  return normalized || DEFAULT_BILL_FOOTER_TEXT
}

/**
 * Wrap or unwrap a text selection with WhatsApp-compatible inline markers (*, _, ~).
 * Always keeps leading/trailing spaces outside the markers so WhatsApp renders cleanly.
 */
export function applyInlineWrap(
  text: string,
  start: number,
  end: number,
  marker: FooterInlineMarker,
): TextSelectionResult {
  const safeStart = Math.max(0, Math.min(text.length, Math.min(start, end)))
  const safeEnd = Math.max(0, Math.min(text.length, Math.max(start, end)))

  if (safeStart === safeEnd) {
    const before = text.slice(0, safeStart)
    const after = text.slice(safeEnd)
    const next = `${before}${marker}${marker}${after}`
    return {
      text: next,
      selectionStart: safeStart + 1,
      selectionEnd: safeStart + 1,
    }
  }

  const selected = text.slice(safeStart, safeEnd)
  const leadingMatch = /^\s*/.exec(selected)
  const trailingMatch = /\s*$/.exec(selected)
  const leading = leadingMatch ? leadingMatch[0] : ''
  const trailing = trailingMatch ? trailingMatch[0] : ''
  const coreEnd = selected.length - trailing.length
  const core = selected.slice(leading.length, coreEnd)

  if (!core) {
    const insertAt = safeStart + leading.length
    const next = `${text.slice(0, insertAt)}${marker}${marker}${text.slice(insertAt)}`
    return {
      text: next,
      selectionStart: insertAt + 1,
      selectionEnd: insertAt + 1,
    }
  }

  const beforeSel = text.slice(0, safeStart)
  const afterSel = text.slice(safeEnd)

  // Case 1: Selection itself includes matching outer markers -> unwrap.
  if (core.length >= 2 && core.startsWith(marker) && core.endsWith(marker)) {
    const inner = core.slice(1, -1)
    const replacement = `${leading}${inner}${trailing}`
    return {
      text: `${beforeSel}${replacement}${afterSel}`,
      selectionStart: safeStart + leading.length,
      selectionEnd: safeStart + leading.length + inner.length,
    }
  }

  // Case 2: Markers sit immediately outside the selection -> unwrap.
  const coreAbsStart = safeStart + leading.length
  const coreAbsEnd = coreAbsStart + core.length
  if (
    coreAbsStart > 0 &&
    coreAbsEnd < text.length &&
    text[coreAbsStart - 1] === marker &&
    text[coreAbsEnd] === marker
  ) {
    const next = `${text.slice(0, coreAbsStart - 1)}${core}${text.slice(coreAbsEnd + 1)}`
    return {
      text: next,
      selectionStart: coreAbsStart - 1,
      selectionEnd: coreAbsStart - 1 + core.length,
    }
  }

  // Wrap core while keeping spaces strictly outside markers.
  const wrapped = `${marker}${core}${marker}`
  const replacement = `${leading}${wrapped}${trailing}`
  return {
    text: `${beforeSel}${replacement}${afterSel}`,
    selectionStart: safeStart + leading.length + 1,
    selectionEnd: safeStart + leading.length + 1 + core.length,
  }
}

/**
 * Toggle bullet ("- ") or sequential numbered ("1. ") prefixes on affected lines.
 */
export function applyLinePrefix(
  text: string,
  start: number,
  end: number,
  mode: 'bullet' | 'number',
): TextSelectionResult {
  const safeStart = Math.max(0, Math.min(text.length, Math.min(start, end)))
  const safeEnd = Math.max(0, Math.min(text.length, Math.max(start, end)))

  const blockStart = safeStart === 0 ? 0 : text.lastIndexOf('\n', safeStart - 1) + 1
  const nextNewline = text.indexOf('\n', safeEnd)
  const blockEnd = nextNewline === -1 ? text.length : nextNewline

  const block = text.slice(blockStart, blockEnd)
  const lines = block.split('\n')
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0)
  const targetRegex = mode === 'bullet' ? /^-\s+/ : /^\d+\.\s+/
  const anyPrefixRegex = /^(?:-\s+|\d+\.\s+)/

  const shouldRemove =
    nonEmptyLines.length > 0 && nonEmptyLines.every((line) => targetRegex.test(line))

  let counter = 1
  const updatedLines = lines.map((line) => {
    if (shouldRemove) {
      return line.replace(targetRegex, '')
    }
    if (line.trim().length === 0) {
      if (lines.length === 1) {
        return mode === 'bullet' ? '- ' : '1. '
      }
      return line
    }
    const stripped = line.replace(anyPrefixRegex, '')
    if (mode === 'bullet') {
      return `- ${stripped}`
    }
    const numbered = `${counter}. ${stripped}`
    counter += 1
    return numbered
  })

  const updatedBlock = updatedLines.join('\n')
  const nextText = `${text.slice(0, blockStart)}${updatedBlock}${text.slice(blockEnd)}`

  if (lines.length === 1 && lines[0].trim().length === 0 && !shouldRemove) {
    const caret = blockStart + updatedBlock.length
    return { text: nextText, selectionStart: caret, selectionEnd: caret }
  }

  return {
    text: nextText,
    selectionStart: blockStart,
    selectionEnd: blockStart + updatedBlock.length,
  }
}

function findClosingMarker(line: string, startIndex: number, marker: FooterInlineMarker): number {
  for (let i = startIndex + 1; i < line.length; i += 1) {
    if (line[i] !== marker) continue
    const prev = line[i - 1]
    const next = line[i + 1]
    if (!isWhitespace(prev) && !isWordChar(next)) {
      return i
    }
  }
  return -1
}

function appendSpan(spans: FooterTextSpan[], text: string, flags: StyleFlags): void {
  if (!text) return
  const style = flagsToFontStyle(flags)
  const strike = flags.strike
  const last = spans[spans.length - 1]
  if (last && last.style === style && last.strike === strike) {
    last.text += text
  } else {
    spans.push({ text, style, strike })
  }
}

function parseInlineSpans(line: string): FooterTextSpan[] {
  const spans: FooterTextSpan[] = []
  const stack: Array<{ marker: FooterInlineMarker; openIndex: number }> = []
  const flags: StyleFlags = { bold: false, italic: false, strike: false }

  let buffer = ''
  const flush = () => {
    if (buffer) {
      appendSpan(spans, buffer, flags)
      buffer = ''
    }
  }

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (isInlineMarker(ch)) {
      const top = stack[stack.length - 1]
      const prev = i > 0 ? line[i - 1] : undefined
      const next = line[i + 1]

      // Close matching active marker when preceded by non-whitespace, not followed by word char,
      // and containing at least one character since its opening marker.
      if (top && top.marker === ch && !isWhitespace(prev) && !isWordChar(next) && i > top.openIndex + 1) {
        flush()
        stack.pop()
        flags[MARKER_TO_FLAG[ch]] = stack.some((entry) => entry.marker === ch)
        continue
      }

      // Open marker when not already active, not preceded by word char, followed by non-whitespace,
      // and has a valid closing marker on the same line.
      if (
        !stack.some((entry) => entry.marker === ch) &&
        !isWordChar(prev) &&
        !isWhitespace(next) &&
        findClosingMarker(line, i, ch) !== -1
      ) {
        flush()
        stack.push({ marker: ch, openIndex: i })
        flags[MARKER_TO_FLAG[ch]] = true
        continue
      }
    }
    buffer += ch
  }

  flush()
  return spans
}

/**
 * Parse each line of the effective bill footer into ordered styled spans
 * for React live previews and jsPDF rendering.
 */
export function parseFooterLines(effectiveText: string | null | undefined): FooterParsedLine[] {
  const resolved = resolveEffectiveFooterText(effectiveText)
  return resolved.split('\n').map((raw) => ({
    raw,
    spans: raw.length > 0 ? parseInlineSpans(raw) : [],
  }))
}

/**
 * Format footer for WhatsApp, preserving *bold*, _italic_, ~strike~, "- " and "1. " lists.
 */
export function formatFooterForWhatsApp(effectiveText: string | null | undefined): string {
  return resolveEffectiveFooterText(effectiveText)
}

/**
 * Format footer for SMS by stripping formatting markers cleanly while keeping
 * line breaks and plain "- " / "1. " list prefixes.
 */
export function formatFooterForSms(effectiveText: string | null | undefined): string {
  return parseFooterLines(effectiveText)
    .map((line) => line.spans.map((span) => span.text).join(''))
    .join('\n')
}
