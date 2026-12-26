export function normalizeItemCode(code: string | null | undefined): string {
  return (code ?? '').trim().toLowerCase()
}

export function compareItemCodes(
  first: string | null | undefined,
  second: string | null | undefined,
): number {
  return normalizeItemCode(first).localeCompare(normalizeItemCode(second), undefined, {
    numeric: true,
    sensitivity: 'base',
  })
}
