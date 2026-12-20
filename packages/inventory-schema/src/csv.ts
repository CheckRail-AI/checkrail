/** RFC 4180 cell + formula-injection neutralization for spreadsheet exports. */
export function csvCell(value: string): string {
  let v = value
  if (/^[=+\-@\t\r]/.test(v)) {
    v = `'${v}`
  }
  if (/[",\n\r]/.test(v)) {
    return `"${v.replace(/"/g, '""')}"`
  }
  return v
}

export function csvRow(cells: string[]): string {
  return cells.map(csvCell).join(',')
}
