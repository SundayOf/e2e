import { test as base } from '@playwright/test';
import { cleanupPermissions, newPermissionState, preparePermissions, type PermissionState } from './permissions';
import { permissionScopes } from './permission-scope';

export { expect } from '@playwright/test';

export const test = base.extend<{
  onCleanup: (action: () => Promise<void>) => void;
  permissionData: PermissionState | undefined;
}>({
  permissionData: [async ({ page, onCleanup }, use, info) => {
    if (!info.tags.includes('@permissions')) { await use(undefined); return; }
    const state = newPermissionState();
    onCleanup(async () => {
      try { await cleanupPermissions(page, state); }
      finally { permissionScopes.delete(page.context()); }
    });
    try {
      await preparePermissions(page, state);
      await use(state);
    } finally {
      if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Права перед очисткой.png'), timeout: 3000 }).catch(() => {});
    }
  }, { auto: true, timeout: 60_000 }],
  onCleanup: [async ({ page }, use) => {
    const actions: (() => Promise<void>)[] = [];
    try {
      await use(action => { actions.push(action); });
    } finally {
      // Зависимость от page сохраняет браузер открытым до конца отдельного бюджета очистки.
      const errors: unknown[] = [];
      for (const action of actions.reverse()) {
        try {
          await action();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Ошибки очистки');
    }
  }, { timeout: 30_000 }],
});
