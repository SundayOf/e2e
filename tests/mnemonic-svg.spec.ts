import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expect, test } from './helpers/test';
import { ensureMnemonic, openMnemonicEditor, saveMnemonicEditor } from './helpers/mnemonic';
import { addMnemonicElement } from './helpers/mnemonic-scene';
import { ensureMenuLink } from './helpers/menu';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';
import { openProject, projectName, signIn, waitForIdle } from './helpers/scada';

test.use({ actionTimeout: 10_000, recoveryKinds: ['mnemonic', 'menu_item'] });

test('SVG переносит фигуры в другую схему без потери геометрии', { tag: ['@mnemonic', '@base', '@case-0216'] }, async ({ page, browser, onCleanup }, info) => {
  test.setTimeout(300_000);
  let editor: Page | undefined;
  const own: { id: string; name: string }[] = [];
  const openList = async () => {
    const loaded = page.waitForResponse(r => r.ok() && new URL(r.url()).pathname === '/edit_mnemonics/');
    await page.locator('#panel_right [title="Мнемосхемы"]').click(); await (await loaded).finished();
    await waitForIdle(page);
  };
  onCleanup(async () => {
    if (info.status !== info.expectedStatus) for (const [index, target] of [page, editor].entries()) {
      if (!target || target.isClosed()) continue;
      const path = info.outputPath(`SVG перед очисткой ${index + 1}.png`);
      await target.screenshot({ path, timeout: 2000 }).then(() => info.attach(`SVG перед очисткой ${index + 1}`, { path, contentType: 'image/png' })).catch(() => {});
    }
    await editor?.close();
    await recoverResources(browser, newRecoveryJournal());
  });
  await signIn(page); await openProject(page, projectName); await openList();
  for (const name of ['Схема 1', 'Схема 2']) {
    await expect(page.locator('#table_option tr[rec_id]').filter({ has: page.getByRole('cell', { name, exact: true }) }), 'Имя свободно').toHaveCount(0);
    await ensureMnemonic(page, name, id => own.push({ id, name }));
  }
  const property = async (number: number, value: string) => {
    const field = editor!.locator(`#table_option input[num_elem="${number}"]`);
    await field.fill(value); await field.press('Tab');
  };
  const geometry = (target: Page, selector: string, root = '#my_svg') => target.locator(`${root} ${selector}`).evaluate((node, root) => {
    const element = node as SVGGraphicsElement;
    const svg = document.querySelector(root) as SVGGraphicsElement;
    const matrix = svg.getCTM()!.inverse().multiply(element.getCTM()!);
    const box = element.getBBox();
    const round = (n: number) => Math.round(n * 10000) / 10000;
    const points = [[box.x, box.y], [box.x + box.width, box.y], [box.x + box.width, box.y + box.height], [box.x, box.y + box.height]].map(([x, y]) => {
      const p = new DOMPoint(x, y).matrixTransform(matrix); return [round(p.x), round(p.y)];
    });
    const style = getComputedStyle(element);
    let opacity = 1;
    for (let parent: Element | null = element; parent && parent !== svg; parent = parent.parentElement) opacity *= Number(getComputedStyle(parent).opacity);
    return { tag: element.tagName, text: element.tagName === 'text' ? element.textContent : null, width: round(box.width), height: round(box.height), points, fill: style.fill, opacity: round(opacity), fontSize: element.tagName === 'text' ? style.fontSize : null };
  }, root);
  const openView = async (item: typeof own[number]) => {
    const opened = page.waitForResponse(r => new URL(r.url()).pathname === `/open_mnemonic/${item.id}/` && r.ok());
    await page.locator('#menu_main').getByText(item.name, { exact: true }).click(); await (await opened).finished();
    await expect(page.locator('#main > svg#my_svg')).toBeVisible(); await waitForIdle(page);
  };
  let sourceText = '', sourceRect = '', control = '';
  let viewBaseline: Awaited<ReturnType<typeof geometry>>[] = [];
  let viewControl: Awaited<ReturnType<typeof geometry>>;
  await test.step('Создать исходные фигуры и контроль в приёмнике', async () => {
    editor = await openMnemonicEditor(page, 'Схема 1');
    sourceText = await addMnemonicElement(editor, 'text');
    for (const [number, value] of [[1, 'Текст'], [3, '70'], [4, '60'], [14, 'Текст SVG'], [16, '24']] as const) await property(number, value);
    sourceRect = await addMnemonicElement(editor, 'rect');
    for (const [number, value] of [[1, 'Прямоугольник'], [3, '120'], [4, '140'], [5, '180'], [6, '90'], [9, '0.4']] as const) await property(number, value);
    await expect(editor.locator(`#my_svg [id="${sourceRect}"]`)).toHaveCSS('opacity', '0.4');
    await saveMnemonicEditor(editor); await editor.close();
    editor = await openMnemonicEditor(page, 'Схема 2');
    control = await addMnemonicElement(editor, 'text'); await property(1, 'Контроль'); await property(14, 'Контроль');
    await saveMnemonicEditor(editor); await editor.close();
    await ensureMenuLink(page, 'Схема 1', 'Схема 1'); await ensureMenuLink(page, 'Схема 2', 'Схема 2');
    await openView(own[0]);
    viewBaseline = await Promise.all([`text[id="${sourceText}"]`, `rect[id="${sourceRect}"]`].map(selector => geometry(page, selector, '#main > svg#my_svg')));
    await openView(own[1]); viewControl = await geometry(page, `text[id="${control}"]`, '#main > svg#my_svg');
    await openList();
    editor = await openMnemonicEditor(page, 'Схема 1');
  });
  const sourceSelectors = [`text[id="${sourceText}"]`, `rect[id="${sourceRect}"]`];
  const baseline = await Promise.all(sourceSelectors.map(selector => geometry(editor!, selector)));
  expect(baseline[1]).toMatchObject({ width: 180, height: 90, opacity: 0.4 });
  const file = info.outputPath('Схема.svg');
  await test.step('Экспортировать исходную схему в SVG', async () => {
    const downloaded = editor!.waitForEvent('download');
    await editor!.locator('#panel_top [title="Экспорт"]').click();
    const download = await downloaded; expect(await download.failure()).toBeNull();
    expect(download.suggestedFilename()).toMatch(/\.svg$/i); await download.saveAs(file);
    await info.attach('Экспортированная схема', { path: file, contentType: 'image/svg+xml' });
    const xml = await readFile(file, 'utf8');
    const parsed = await page.evaluate(xml => {
      const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
      return { error: !!doc.querySelector('parsererror'), root: doc.documentElement.localName, namespace: doc.documentElement.namespaceURI,
        texts: [...doc.querySelectorAll('text')].map(e => e.textContent), rectangles: doc.querySelectorAll('rect').length };
    }, xml);
    expect(parsed).toMatchObject({ error: false, root: 'svg' });
    expect(parsed.texts).toContain('Текст SVG'); expect(parsed.rectangles).toBeGreaterThanOrEqual(1);
    await info.attach('Структура экспорта', { body: JSON.stringify(parsed), contentType: 'application/json' });
    expect(await Promise.all(sourceSelectors.map(selector => geometry(editor!, selector)))).toEqual(baseline);
    await editor!.close(); await openList(); editor = await openMnemonicEditor(page, 'Схема 2');
  });
  const controlSelector = `text[id="${control}"]`;
  const initialControl = await geometry(editor!, controlSelector);
  let imported: string[] = [];
  const checkImported = async (target: Page, root = '#my_svg', reference = baseline, referenceControl = initialControl) => {
    expect(await geometry(target, controlSelector, root)).toEqual(referenceControl);
    await expect(target.locator(`${root} text`).filter({ hasText: /^Текст SVG$/ })).toHaveCount(1);
    const actual = await Promise.all(imported.map(selector => geometry(target, selector, root)));
    expect(actual).toEqual(reference);
  };
  await test.step('Импортировать SVG, сохранив контрольную фигуру', async () => {
    const before = await editor!.locator('#my_svg [id]').evaluateAll(nodes => nodes.map(node => node.id));
    const chooser = editor!.waitForEvent('filechooser'); await editor!.locator('#panel_top [title="Импорт"]').click();
    await (await chooser).setFiles(file);
    const text = editor!.locator('#my_svg text').filter({ hasText: /^Текст SVG$/ }); await expect(text).toHaveCount(1);
    const rect = editor!.locator('#my_svg rect[desc="Прямоугольник"]'); await expect(rect).toHaveCount(1);
    imported = [`text[id="${await text.getAttribute('id')}"]`, `rect[id="${await rect.getAttribute('id')}"]`];
    const ids = await editor!.locator('#my_svg [id]').evaluateAll(nodes => nodes.map(node => node.id));
    expect(new Set(ids).size, 'Нет повторяющихся SVG ID').toBe(ids.length);
    for (const selector of imported) expect(before).not.toContain(await editor!.locator(`#my_svg ${selector}`).getAttribute('id'));
    await checkImported(editor!); await saveMnemonicEditor(editor!); await editor!.close(); await openList();
    editor = await openMnemonicEditor(page, 'Схема 2'); await checkImported(editor); await editor.close(); editor = undefined;
  });
  await test.step('Проверить операторский просмотр и исходную схему', async () => {
    await openView(own[1]); await checkImported(page, '#main > svg#my_svg', viewBaseline, viewControl!);
    const path = info.outputPath('Импортированная схема.png'); await page.screenshot({ path }); await info.attach('Импортированная схема', { path, contentType: 'image/png' });
    await openList(); editor = await openMnemonicEditor(page, 'Схема 1');
    expect(await Promise.all(sourceSelectors.map(selector => geometry(editor!, selector)))).toEqual(baseline);
    await editor.close(); editor = undefined;
  });
  await info.attach('Геометрия SVG', { body: JSON.stringify({ own, sourceSelectors, imported, control, baseline, initialControl, viewBaseline, viewControl: viewControl! }), contentType: 'application/json' });
});
