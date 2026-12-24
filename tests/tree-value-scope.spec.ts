import type { BrowserContext, Page } from '@playwright/test';
import { expect, test } from './helpers/test';
import { bootstrapData } from './helpers/bootstrap-data';
import { rememberCreated } from './helpers/owned';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { openDeviceTree, openProject, projectName, setTagValue, signIn, signInAsAdmin } from './helpers/scada';
import { addTreeNode, addTreeTag, editTreeDevice, openTreeTags } from './helpers/tree';

test.use({ actionTimeout: 10_000, recoveryKinds: ['device', 'tag'] });
test('Область значений разделяет пользователей, браузеры и вкладки', { tag: ['@tree', '@base', '@case-0200'] }, async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(300_000);
  const extraContexts: BrowserContext[] = [], extraPages: Page[] = [];
  onCleanup(async () => { await recoverResources(browser, newRecoveryJournal()); });
  onCleanup(async () => { for (const context of extraContexts) await context.close(); for (const tab of extraPages) if (!tab.isClosed()) await tab.close(); });
  await signIn(page, bootstrapData); await openProject(page, projectName); await openDeviceTree(page);
  await expect(page.locator('#panel_main2 #main .devices_tree_title').and(page.getByText('Устройство', { exact: true }))).toHaveCount(0);
  const device = await addTreeNode(page, 'device', 'Устройство'); const tag = await addTreeTag(page, device);
  const sameBrowser = await page.context().newPage(); extraPages.push(sameBrowser); await sameBrowser.goto('/');
  for (const admin of [false, true]) {
    const context = await browser.newContext({ baseURL: bootstrapData.baseURL, ignoreHTTPSErrors: true }); extraContexts.push(context);
    const tab = await context.newPage(); if (admin) await signInAsAdmin(tab); else await signIn(tab, bootstrapData);
  }
  const pages = [page, sameBrowser, extraContexts[0].pages()[0], extraContexts[1].pages()[0]];
  const row = (tab: Page) => tab.locator(`#table_option tr[rec_id="${tag}"] td[id^="v"]`);
  const evidence: { mode: number; before: string[]; after: string[] }[] = [];
  for (const mode of [0, 1, 2, 3]) await test.step(`Проверить режим «${['Везде', 'Пользователь', 'Сессия браузера', 'Сессия вкладки'][mode]}»`, async () => {
    await openDeviceTree(page); await editTreeDevice(page, device, async form => { await form.locator('#type_private').selectOption(String(mode)); });
    for (const tab of pages) {
      await tab.goto('/');
      if (await tab.getByRole('textbox', { name: 'Логин' }).isVisible()) {
        if (tab === pages[3]) await signInAsAdmin(tab); else await signIn(tab, bootstrapData);
      }
      await openProject(tab, projectName); await openDeviceTree(tab); rememberCreated(tab, device); rememberCreated(tab, tag); await openTreeTags(tab, device);
      await expect(row(tab)).toHaveText(/\S/);
    }
    for (const [index, tab] of pages.entries()) await setTagValue(tab, 'Тег', 10 + index);
    const values = mode === 0 ? [13, 13, 13, 13] : mode === 1 ? [12, 12, 12, 13] : mode === 2 ? [11, 11, 12, 13] : [10, 11, 12, 13];
    for (const [index, tab] of pages.entries()) await expect(row(tab)).toHaveText(String(values[index]));
    const before = await Promise.all(pages.map(tab => row(tab).innerText())); await setTagValue(page, 'Тег', 100 + mode);
    for (const index of mode === 0 ? [0, 1, 2, 3] : mode === 1 ? [0, 1, 2] : mode === 2 ? [0, 1] : [0]) values[index] = 100 + mode;
    const end = Date.now() + 2000;
    do { for (const [index, tab] of pages.entries()) await expect(row(tab)).toHaveText(String(values[index])); await page.waitForTimeout(200); } while (Date.now() < end);
    evidence.push({ mode, before, after: await Promise.all(pages.map(tab => row(tab).innerText())) });
  });
  await info.attach('Области значений', { body: JSON.stringify(evidence), contentType: 'application/json' });
});
