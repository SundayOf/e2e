import type { FullConfig } from '@playwright/test';
import { chromium } from '@playwright/test';
import { bootstrapData } from '../tests/helpers/bootstrap-data';
import { inspectEnvironment } from '../tests/helpers/environment';

export default async function environmentSetup(config: FullConfig) {
  const use = config.projects[0].use;
  const browser = await chromium.launch({ ...use.launchOptions, channel: use.channel, headless: use.headless ?? true });
  try {
    const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true });
    try {
      const result = await inspectEnvironment(await context.newPage());
      if (result.problems.length) throw new Error('Запуск заблокирован проверкой подготовки:\n' + result.problems.map(problem => `- ${problem}`).join('\n') + '\nДля исправления запустите npm run environment:prepare.');
      console.log('[Подготовка] Пользователь, группа, проект, права и вход проверены.');
    } finally { await context.close(); }
  } finally { await browser.close(); }
}
