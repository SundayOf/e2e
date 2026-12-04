import { test as base } from '@playwright/test';
import { cleanupPermissions, newPermissionState, preparePermissions, type PermissionState } from './permissions';
import { permissionScopes } from './permission-scope';
import { bootstrapData } from './bootstrap-data';
import { newRecoveryJournal, recoverResources } from './recovery';
import { captureResources } from './resource-capture';
import type { ResourceKind } from './recovery-journal';
import { setAlarmPanelVisibility, setEventPanelVisibility } from './access';
import { signInAsAdmin, signOut } from './scada';

export { expect } from '@playwright/test';

export const test = base.extend<{
  onCleanup: (action: () => Promise<void>) => void;
  permissionData: PermissionState | undefined;
  isolatedUser: boolean;
  recoveryKinds: ResourceKind[];
  resourceRecovery: undefined;
}>({
  isolatedUser: [false, { option: true }],
  recoveryKinds: [[], { option: true }],
  resourceRecovery: [async ({ browser, context, recoveryKinds }, use) => {
    if (!recoveryKinds.length) { await use(undefined); return; }
    const journal = newRecoveryJournal();
    const release = journal.lock();
    try {
      await recoverResources(browser, journal);
      const stop = await captureResources(context, bootstrapData.baseURL, journal, recoveryKinds);
      try { await use(undefined); }
      finally {
        try { await stop(); }
        finally { await recoverResources(browser, journal); }
      }
    } finally { release(); }
  }, { auto: true, timeout: 90_000 }],
  permissionData: [async ({ page, onCleanup, isolatedUser }, use, info) => {
    if (!info.tags.includes('@permissions') && !isolatedUser) { await use(undefined); return; }
    const state = newPermissionState();
    onCleanup(async () => {
      try { await cleanupPermissions(page, state); }
      finally { permissionScopes.delete(page.context()); }
    });
    try {
      await preparePermissions(page, state);
      if (isolatedUser) {
        await signInAsAdmin(page);
        await setAlarmPanelVisibility(page, true);
        await setEventPanelVisibility(page, true);
        await signOut(page);
      }
      await use(state);
    } finally {
      if (info.status !== info.expectedStatus) await page.screenshot({ path: info.outputPath('Права перед очисткой.png'), timeout: 3000 }).catch(() => {});
    }
  }, { auto: true, timeout: 60_000 }],
  onCleanup: [async ({ page, resourceRecovery }, use) => {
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
