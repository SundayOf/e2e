import { expect, test } from '@playwright/test';
import { closeMessage } from '../tests/helpers/scada';

test('Ожидание исчезает без нажатия крестика', async ({ page }) => {
  await page.setContent(`<div id="div_msg" class="msg_alert">Пожалуйста, подождите...
    <button class="msg_close" onclick="document.body.dataset.clicked = 'yes'; this.parentElement.remove()">×</button></div>`);
  await page.evaluate(() => setTimeout(() => document.querySelector('#div_msg')?.remove(), 250));
  await closeMessage(page);
  await expect(page.locator('#div_msg')).toBeHidden();
  await expect(page.locator('body')).not.toHaveAttribute('data-clicked');
});

test('Исчезновение ошибки во время клика не мешает очистке', async ({ page }) => {
  test.setTimeout(3000);
  await page.setContent(`<style>@keyframes move { to { transform: translateX(100px); } }
    .msg_close { animation: move 0.1s infinite alternate; }</style>
    <div id="div_msg" class="msg_error"><button class="msg_close">×</button></div>`);
  await page.evaluate(() => setTimeout(() => document.querySelector('#div_msg')?.remove(), 150));
  let completed = false;
  const closing = closeMessage(page).then(() => { completed = true; });
  try {
    await expect(page.locator('#div_msg')).toBeHidden();
    await expect.poll(() => completed, { timeout: 500, intervals: [20] }).toBe(true);
  } finally { await closing; }
});

test('Сообщение об ошибке закрывается обычным кликом', async ({ page }) => {
  await page.setContent(`<div id="div_msg" class="msg_error">Ошибка
    <button class="msg_close" onclick="document.body.dataset.clicked = 'yes'; this.parentElement.remove()">×</button></div>`);
  await closeMessage(page);
  await expect(page.locator('body')).toHaveAttribute('data-clicked', 'yes');
  await expect(page.locator('#div_msg')).toBeHidden();
  await closeMessage(page);
});

test('Зависшая загрузка остаётся ошибкой и не закрывается тестом', async ({ page }) => {
  await page.setContent(`<div id="div_msg" class="msg_alert">Пожалуйста, подождите...
    <button class="msg_close" onclick="this.parentElement.remove()">×</button></div>`);
  await expect(closeMessage(page)).rejects.toThrow();
  await expect(page.locator('#div_msg')).toBeVisible();
});

test('Ошибка клика не скрывается, пока сообщение остаётся видимым', async ({ page }) => {
  await page.setContent(`<style>@keyframes move { to { transform: translateX(100px); } }
    .msg_close { animation: move 0.1s infinite alternate; }</style>
    <div id="div_msg" class="msg_error"><button class="msg_close">×</button></div>`);
  await expect(closeMessage(page)).rejects.toThrow(/Timeout/);
  await expect(page.locator('#div_msg')).toBeVisible();
});
