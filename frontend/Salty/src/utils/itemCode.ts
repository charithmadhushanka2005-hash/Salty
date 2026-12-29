export interface ParsedItemCode {
  prefix: string
  numberStr: string
  numberInt: number
  baseCode: string
  suffix: string
}

const ITEM_CODE_PATTERN = /^([a-zA-Z]+)(\d+)([a-zA-Z]*)$/

export function normalizeItemCode(code: string | null | undefined): string {
  return (code ?? '').trim().toLowerCase()
}

export function parseItemCode(code: string | null | undefined): ParsedItemCode | null {
  const normalized = normalizeItemCode(code)
  const match = ITEM_CODE_PATTERN.exec(normalized)
  if (!match) return null
  const prefix = match[1]
  const numberStr = match[2]
  const suffix = match[3]
  return {
    prefix,
    numberStr,
    numberInt: Number(numberStr),
    baseCode: `${prefix}${numberStr}`,
    suffix,
  }
}

export function parseItemCodeParts(
  code: string | null | undefined,
): { prefix: string; numericSuffix: number | null; suffix: string; normalized: string } {
  const normalized = normalizeItemCode(code)
  const parsed = parseItemCode(normalized)
  if (!parsed) {
    return { prefix: normalized, numericSuffix: null, suffix: '', normalized }
  }
  return {
    prefix: parsed.prefix,
    numericSuffix: parsed.numberInt,
    suffix: parsed.suffix,
    normalized,
  }
}

function bijectiveBase26Suffix(index: number): string {
  let n = index + 1
  let result = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    result = String.fromCharCode(97 + rem) + result
    n = Math.floor((n - 1) / 26)
  }
  return result
}

export function getNextBatchCode(
  baseCode: string | null | undefined,
  existingCodes: ReadonlyArray<string | null | undefined>,
): string {
  const parsed = parseItemCode(baseCode)
  const canonicalBase = parsed ? parsed.baseCode : normalizeItemCode(baseCode)
  const taken = new Set<string>()
  for (const raw of existingCodes) {
    const norm = normalizeItemCode(raw)
    if (norm) taken.add(norm)
  }
  let idx = 0
  while (true) {
    const candidate = `${canonicalBase}${bijectiveBase26Suffix(idx)}`
    if (!taken.has(candidate)) return candidate
    idx += 1
  }
}

export function formatItemCode(prefix: string, sequence: number): string {
  const safePrefix = prefix.trim().toLowerCase()
  const safeSeq = Math.max(1, Math.floor(sequence))
  return `${safePrefix}${String(safeSeq).padStart(3, '0')}`
}

export function getNextItemCode(
  codes: ReadonlyArray<string | null | undefined>,
  prefix: string,
): string {
  const targetPrefix = prefix.trim().toLowerCase()
  let highest = 0
  for (const raw of codes) {
    const parsed = parseItemCode(raw)
    if (parsed && parsed.prefix === targetPrefix) {
      if (parsed.numberInt > highest) highest = parsed.numberInt
    }
  }
  return formatItemCode(targetPrefix, highest + 1)
}

export function compareItemCodesNaturally(
  first: string | null | undefined,
  second: string | null | undefined,
): number {
  const a = parseItemCode(first)
  const b = parseItemCode(second)
  if (a && b) {
    if (a.prefix !== b.prefix) {
      return a.prefix.localeCompare(b.prefix)
    }
    if (a.numberInt !== b.numberInt) {
      return a.numberInt - b.numberInt
    }
    if (a.suffix.length !== b.suffix.length) {
      return a.suffix.length - b.suffix.length
    }
    return a.suffix.localeCompare(b.suffix)
  }
  if (a && !b) return -1
  if (!a && b) return 1
  return normalizeItemCode(first).localeCompare(normalizeItemCode(second), undefined, {
    numeric: true,
    sensitivity: 'base',
  })
}

export function compareItemCodes(
  first: string | null | undefined,
  second: string | null | undefined,
): number {
  return compareItemCodesNaturally(first, second)
}
