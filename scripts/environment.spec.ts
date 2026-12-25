import { expect, test } from '@playwright/test';
import { inspectEnvironment } from '../tests/helpers/environment';
import { prepareEnvironment } from '../tests/helpers/environment-prepare';

test('Подготовленные данные и права позволяют запуск тестов', async ({ page }) => {
  test.setTimeout(60_000);
  const result = await inspectEnvironment(page);
  expect(result.problems, 'Проверьте подготовленные данные или запустите npm run environment:prepare').toEqual([]);
});

test('Подготовить пользователя, группу, проект и права', async ({ page }) => {
  test.setTimeout(180_000);
  let saves = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/save_')) saves++;
  });
  await prepareEnvironment(page);
  console.log(`[Подготовка] Пользователь, группа, проект, права и вход проверены. Сохранений настроек: ${saves}.`);
});

test('Пересоздать подготовку и удалить зарезервированные данные', async ({ page }) => {
  test.setTimeout(300_000);
  await prepareEnvironment(page, undefined, { reset: true });
});
