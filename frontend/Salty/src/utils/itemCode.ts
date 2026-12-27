export function normalizeItemCode(code: string | null | undefined): string {
  return (code ?? '').trim().toLowerCase()
}

export function parseItemCodeParts(
  code: string | null | undefined,
): { prefix: string; numericSuffix: number | null; normalized: string } {
  const normalized = normalizeItemCode(code)
  const match = /^([a-z]+)(\d+)$/.exec(normalized)
  if (!match) {
    return { prefix: normalized, numericSuffix: null, normalized }
  }
  return {
    prefix: match[1],
    numericSuffix: Number(match[2]),
    normalized,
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
    const parts = parseItemCodeParts(raw)
    if (parts.prefix === targetPrefix && parts.numericSuffix !== null) {
      if (parts.numericSuffix > highest) highest = parts.numericSuffix
    }
  }
  return formatItemCode(targetPrefix, highest + 1)
}

export function compareItemCodes(
  first: string | null | undefined,
  second: string | null | undefined,
): number {
  const a = parseItemCodeParts(first)
  const b = parseItemCodeParts(second)
  if (a.prefix !== b.prefix) {
    return a.prefix.localeCompare(b.prefix)
  }
  if (a.numericSuffix !== null && b.numericSuffix !== null) {
    if (a.numericSuffix !== b.numericSuffix) {
      return a.numericSuffix - b.numericSuffix
    }
    return a.normalized.localeCompare(b.normalized)
  }
  return a.normalized.localeCompare(b.normalized, undefined, {
    numeric: true,
    sensitivity: 'base',
  })
}
