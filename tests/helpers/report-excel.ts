import * as XLSX from 'xlsx';

export function containsReportValues(bytes: Buffer, name: string, expected: { time: string; value: number }[]) {
  const book = XLSX.read(Buffer.from(bytes), { type: 'buffer' });
  const sheet = book.Sheets[name];
  if (!sheet) return false;
  const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null });
  return rows.some(row => row[0] === 'Дата/время' && row[1] === 'Значение, м')
    && expected.length >= 2 && new Set(expected.map(row => row.value)).size >= 2
    && expected.every(point => rows.some(row => row[0] === point.time && typeof row[1] === 'number' && row[1] === point.value));
}
