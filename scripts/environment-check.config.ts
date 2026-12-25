import { defineConfig } from '@playwright/test';
import base from '../playwright.config';

export default defineConfig({
  ...base, testDir: '.', globalSetup: undefined,
  projects: [
    { name: 'environment-check', testMatch: 'environment.spec.ts', grep: /Подготовленные данные/ },
    { name: 'environment-prepare', default: false, testMatch: 'environment.spec.ts', grep: /Подготовить пользователя/ },
    { name: 'environment-reset', default: false, testMatch: 'environment.spec.ts', grep: /Пересоздать подготовку/ },
  ], reporter: 'list',
  outputDir: '../reports/environment-check-results', workers: 1,
  use: { ...base.use, trace: 'off', screenshot: 'off', video: 'off' },
});
