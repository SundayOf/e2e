import { defineConfig } from '@playwright/test';
import config from './playwright.config';

export default defineConfig({
  ...config,
  projects: [
    ...config.projects!,
    { name: 'permissions', workers: 1, testMatch: '**/*.spec.ts', grep: /@permissions\b/, metadata: { role: 'user' } },
  ],
});
