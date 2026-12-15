import { startRun } from './report-history.mjs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

export default async function setup(config) {
  if (config.projects.some(project => project.testDir === resolve('tests'))) {
    const { default: environmentSetup } = createRequire(import.meta.url)('./environment-setup.ts');
    await environmentSetup(config);
  }
  if (!config.reporter.some(([name]) => resolve(name) === resolve('scripts/report-history.mjs'))) {
    console.error('[reports] Reporter overridden: history/cleanup disabled, raw results preserved.');
    return;
  }
  await startRun(config.metadata.reportHistory);
}
