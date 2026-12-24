import { expect, test, type Locator, type Page } from '@playwright/test';

export async function expectDeviceUpdating(page: Page, device: Locator) {
  await test.step('Проверить обновление устройства', async () => {
    await expect(device).toHaveAttribute('node_id', /^[a-f\d]{32}$/i);
    const id = await device.getAttribute('node_id');
    await device.click();
    const updated = page.locator(`#param_device #last_update_device_${id}`);
    await expect(updated, 'В параметрах устройства показано последнее обновление').toBeVisible();
    await expect(updated).toHaveText(/\d/);
    const initial = (await updated.innerText()).trim();
    await expect.poll(async () => {
      const current = (await updated.innerText()).trim();
      return /\d/.test(current) && current !== initial;
    }, { timeout: 15_000, message: 'Устройство не обновляется: время последнего обновления не меняется' }).toBe(true);
  });
}
