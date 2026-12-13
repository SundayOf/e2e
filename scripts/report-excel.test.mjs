import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as XLSX from 'xlsx';
import { containsReportValues } from '../tests/helpers/report-excel.ts';

test('A file is owned only after two exact numeric values, dates, sheet and unit match', () => {
  const expected = [{ time: '09.12.2026 14:00:01.123', value: 1234567 }, { time: '09.12.2026 14:00:02.456', value: 12345678 }];
  const make = (header, values) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Тег'], header, ...values]), 'Тег');
    return XLSX.write(book, { type: 'buffer', bookType: 'biff8' });
  };
  const rows = expected.map(point => [point.time, point.value]);
  const bytes = make(['Дата/время', 'Значение, м'], rows);
  assert.equal(containsReportValues(bytes, 'Тег', expected), true);
  assert.equal(containsReportValues(bytes, 'Тег 2', expected), false);
  assert.equal(containsReportValues(bytes, 'Тег', [expected[0], expected[0]]), false);
  assert.equal(containsReportValues(bytes, 'Тег', [expected[0], { ...expected[1], time: expected[0].time }]), false);
  assert.equal(containsReportValues(make(['Дата/время', 'Значение, кг'], rows), 'Тег', expected), false);
  assert.equal(containsReportValues(make(['Дата/время', 'Значение, м'], rows.map(([time, value]) => [time, String(value)])), 'Тег', expected), false);
});
