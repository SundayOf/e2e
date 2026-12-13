import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

export function dateText(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0');
  const day = `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`;
  const time = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
  return time === '00:00:00' ? day : `${day} ${time}`;
}

export async function selectDate(page: Page, form: Locator, id: string, value: number) {
  const date = new Date(value);
  const picker = form.locator(`#${id}`).locator('..');
  const box = await picker.boundingBox();
  if (!box) throw new Error('Не виден календарь отчёта');
  await picker.click({ position: { x: box.width - 5, y: box.height / 2 } });
  const calendar = page.locator('#calendar:visible');
  await expect(calendar).toBeVisible();
  const year = Number(await calendar.locator('#c_year').inputValue());
  const target = date.getUTCFullYear();
  expect(Math.abs(year - target)).toBeLessThanOrEqual(1);
  if (year !== target) await calendar.locator(`button[onclick="os.calendar.${year < target ? 'next_year' : 'prev_year'}();"]`).click();
  await calendar.locator('#c_month').selectOption(String(date.getUTCMonth()));
  await calendar.locator(`#c_days #d${date.getUTCDate()}`).click();
  await calendar.locator('#c_hour').selectOption(String(date.getUTCHours()));
  await calendar.locator('#c_min').selectOption(String(date.getUTCMinutes()));
  await calendar.locator('#c_sec').selectOption(String(date.getUTCSeconds()));
  await calendar.locator('.buttons .btn_add').click();
  await expect(calendar).toBeHidden();
  await expect(form.locator(`#${id}`)).toHaveValue(dateText(date));
}
