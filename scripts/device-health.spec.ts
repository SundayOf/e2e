import { expect, test } from '@playwright/test';
import { expectDeviceUpdating } from '../tests/helpers/device-health';

for (const active of [true, false]) {
  test(`Последнее обновление устройства: ${active ? 'меняется' : 'застыло'}`, async ({ page }) => {
    const id = '1234567890abcdef1234567890abcdef';
    await page.setContent(`<button node_id="${id}">Устройство</button>
      <div id="param_device"><span id="last_update_device_${id}">17.12.2026 10:00:00</span></div>`);
    if (active) await page.evaluate(id => {
      let second = 0;
      setInterval(() => {
        document.getElementById(`last_update_device_${id}`)!.textContent = `17.12.2026 10:00:${++second}`;
      }, 200);
    }, id);
    const device = page.locator(`[node_id="${id}"]`);
    if (active) await expectDeviceUpdating(page, device);
    else await expect(expectDeviceUpdating(page, device)).rejects.toThrow('Устройство не обновляется');
  });
}
