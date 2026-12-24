import type { Locator, Page } from '@playwright/test';
import { expect, test as base } from './helpers/test';
import { chooseTag, ensureVirtualTag, openDeviceTree, openProject, projectName, setTagFormula, setTagValue, signIn } from './helpers/scada';
import { addTreeNode, openTreeTags } from './helpers/tree';
import { requireOwned, saveOwned } from './helpers/owned';
import { deleteViewRow, openViewList } from './helpers/view';
import { newRecoveryJournal, recoverResources } from './helpers/recovery';

type Job = { id: string; name: string };
type Event = { id: string; cells: string[]; html: string };
type Data = {
  page: Page; live: Page; device: string; tags: { id: string; name: string }[];
  now(): number; value(index: number): Locator; observations(): Promise<{ time: number; value: string }[]>;
};
const allDays = [0, 1, 2, 3, 4, 5, 6];
const fields = ['p_year', 'p_month', 'p_day', 'p_hour', 'p_min'];
const weekday = (time: number) => (new Date(time).getUTCDay() + 6) % 7;
const minute = (time: number, lead = 60_000) => Math.ceil((time + lead) / 60_000) * 60_000;

function wallTime(text: string) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?$/.exec(text);
  expect(m, 'Серверная дата архивной точки').not.toBeNull();
  return Date.UTC(+m![3], +m![2] - 1, +m![1], +m![4], +m![5], +m![6], +(m![7] || 0));
}

const test = base.extend<{ data: Data }>({
  data: async ({ page, browser, onCleanup }, use, info) => {
    let live: Page | undefined;
    onCleanup(async () => {
      try {
        if (info.status !== info.expectedStatus) {
          const path = info.outputPath('Планировщики перед очисткой.png');
          await page.screenshot({ path, timeout: 3000 });
          await info.attach('Планировщики перед очисткой', { path, contentType: 'image/png' });
        }
      } finally {
        await live?.close();
        await recoverResources(browser, newRecoveryJournal());
      }
    });
    await signIn(page);
    await openProject(page, projectName);
    await page.locator('#select_alarms_events label[for="check_events"]').first().click();
    await expect(page.locator('#content-events')).toBeVisible();
    await openDeviceTree(page);
    await expect(page.locator('.devices_tree_title').filter({ hasText: /^Устройство$/ }), 'Занятое устройство не изменяем').toHaveCount(0);
    const device = await addTreeNode(page, 'device', 'Устройство');
    await openTreeTags(page, device);
    const tags: Data['tags'] = [];
    for (const [index, name] of ['Тег', 'Источник', 'Контроль', 'Время'].entries()) {
      const row = await ensureVirtualTag(page, { id: index + 2, name, type: 'Float' });
      tags.push({ id: (await row.getAttribute('rec_id'))!, name });
      await expect(row.locator('td[id^="v"]')).toHaveText('0');
    }
    await setTagValue(page, 'Источник', 3);
    await setTagValue(page, 'Контроль', 9);
    await setTagFormula(page, 'Время', 'YearOf()*10000000000+MonthOf()*100000000+DayOf()*1000000+HourOf()*10000+MinuteOf()*100+SecondOf()');
    const time = page.locator(`#table_option tr[rec_id="${tags[3].id}"] td[id^="v"]`);
    await expect.poll(async () => Number(await time.innerText()).toFixed(0)).toMatch(/^\d{14}$/);
    const initial = await time.innerText();
    await expect(time, 'Серверные часы обновляются').not.toHaveText(initial, { timeout: 10_000 });
    const digits = Number(await time.innerText()).toFixed(0);
    expect(digits).toMatch(/^\d{14}$/);
    const clock = `${digits.slice(6, 8)}.${digits.slice(4, 6)}.${digits.slice(0, 4)} ${digits.slice(8, 10)}:${digits.slice(10, 12)}:${digits.slice(12, 14)}`;
    // Date.UTC хранит поля локального календаря сервера без часового пояса браузера.
    const server = wallTime(clock), sampled = performance.now();
    await info.attach('Серверные часы', { body: JSON.stringify({ time: clock, serverWall: server, sourceTagId: tags[3].id }), contentType: 'application/json' });
    live = await page.context().newPage();
    await live.goto('/');
    await openProject(live, projectName);
    await openDeviceTree(live);
    await openTreeTags(live, device);
    const value = (index: number) => live!.locator(`#table_option tr[rec_id="${tags[index].id}"] td[id^="v"]`);
    for (const [index, expected] of ['0', '3', '9'].entries()) await expect(value(index)).toHaveText(expected);
    await value(0).evaluate(cell => {
      const values = [{ time: performance.now(), value: cell.textContent!.trim() }];
      const observer = new MutationObserver(() => values.push({ time: performance.now(), value: cell.textContent!.trim() }));
      observer.observe(cell, { childList: true, characterData: true, subtree: true });
      (cell as HTMLElement & { plannerValues?: typeof values }).plannerValues = values;
    });
    await page.bringToFront();
    await use({ page, live, device, tags, now: () => server + performance.now() - sampled, value,
      observations: () => value(0).evaluate(cell => (cell as HTMLElement & { plannerValues: { time: number; value: string }[] }).plannerValues) });
  },
});
test.use({ isolatedUser: true, actionTimeout: 10_000, recoveryKinds: ['device', 'tag', 'planner'] });
test.beforeEach(() => test.setTimeout(300_000));

async function setChecked(input: Locator, enabled: boolean) {
  if (await input.isChecked() !== enabled) await input.locator('..').locator('span').click();
  await expect(input).toBeChecked({ checked: enabled });
}
async function formula(page: Page, form: Locator, expression: string) {
  const picker = form.locator('#formula_out').locator('..');
  const box = await picker.boundingBox();
  if (!box) throw new Error('Формула не видна');
  await picker.click({ position: { x: box.width - 6, y: box.height / 2 } });
  const editor = page.locator('#form_edit_formula');
  await expect(editor).toBeVisible();
  await editor.locator('.CodeMirror').click({ position: { x: 10, y: 10 } });
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(expression);
  await editor.locator('#btn_set_formula_tag').click();
  await expect(form.locator('#formula_out')).toHaveValue(expression);
}
async function schedule(form: Locator, at: number | null, days: number[]) {
  const date = new Date(at ?? 0);
  const values = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes()];
  for (const [index, field] of fields.entries()) await form.locator(`#${field}`).selectOption(at === null ? { label: '*' } : String(values[index]));
  for (const day of allDays) await setChecked(form.locator(`#dw${day}`), days.includes(day));
}
async function state(form: Locator) {
  return form.locator('#name, #enabled, #select_tag_tree_value, #formula_out, select[id^="p_"], input[id^="dw"], input[type="checkbox"]').evaluateAll(nodes =>
    nodes.map(node => { const input = node as HTMLInputElement; return { id: input.id, value: input.type === 'checkbox' ? input.checked : input.value }; }));
}
async function edit(data: Data, job: Job) {
  await openViewList(data.page, 'Планировщики');
  const row = data.page.locator(`#table_option tr[rec_id="${job.id}"]`);
  await requireOwned(data.page, row);
  await row.locator('td.edit').click();
  const form = data.page.locator('#form_edit_planner');
  await expect(form).toBeVisible();
  return form;
}
async function save(data: Data, form: Locator, job?: Job) {
  const before = await state(form);
  if (!job) {
    const name = await form.locator('#name').inputValue();
    job = { name, id: await saveOwned(data.page, '/save_planner/', 'planner_id', () => form.locator('#form_ok').click()) };
  } else {
    const saved = data.page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/save_planner/${job!.id}/`);
    await form.locator('#form_ok').click();
    expect((await (await saved).json()).error).toBeFalsy();
  }
  await expect(form).toBeHidden();
  const fresh = await edit(data, job);
  expect(await state(fresh)).toEqual(before);
  await fresh.locator('#form_cancel').click();
  return job;
}
async function create(data: Data, name: string, tag: number, expression: string, at: number | null, days = at === null ? allDays : [weekday(at)]) {
  await openViewList(data.page, 'Планировщики');
  await expect(data.page.locator('#table_option').getByRole('cell', { name, exact: true }), 'Занятое имя не используем').toHaveCount(0);
  await data.page.locator('#header_main .btn_add').filter({ hasText: '+Добавить' }).click();
  const form = data.page.locator('#form_edit_planner');
  await expect(form).toBeVisible();
  await form.locator('#name').fill(name);
  expect(await chooseTag(data.page, form.locator('#select_tag_tree_value').locator('..'), 'Устройство', data.tags[tag].name)).toBe(data.tags[tag].id);
  await formula(data.page, form, expression);
  await schedule(form, at, days);
  await setChecked(form.locator('#enabled'), true);
  await setChecked(form.locator('#to_event'), true);
  return save(data, form);
}
async function events(data: Data, job: Job): Promise<Event[]> {
  return data.page.locator(`#table_events tr[event_id][link_id="${job.id}"]`).filter({ has: data.page.locator('td.ev_planner') }).evaluateAll(rows => rows.map(row => ({
    id: row.getAttribute('event_id')!, cells: [...row.querySelectorAll('td')].map(td => td.textContent?.trim() || ''), html: row.outerHTML,
  })));
}
function eventTime(event: Event) {
  const m = event.cells.join(' ').match(/\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}(?:\.\d{3})?/);
  expect(m, 'Событие содержит серверное время').not.toBeNull();
  return wallTime(m![0]);
}
async function occurred(data: Data, job: Job, at: number) {
  await expect.poll(async () => (await events(data, job)).length).toBe(1);
  const own = (await events(data, job))[0];
  expect(Math.floor(eventTime(own) / 60_000), 'Событие относится к назначенной минуте').toBe(at / 60_000);
  return own;
}
async function waitUntil(data: Data, time: number) {
  const remaining = time - data.now();
  if (remaining > 0) await expect.poll(() => data.now(), { timeout: remaining + 5000, intervals: [1000] }).toBeGreaterThanOrEqual(time);
}
async function control(data: Data, at: number) { return create(data, 'Планировщик 2', 2, '15', at); }
async function checkControl(data: Data, job: Job, at: number) {
  await expect(data.value(2), 'Контрольное задание подтверждает работу скады в назначенную минуту').toHaveText('15', { timeout: Math.max(10_000, at + 65_000 - data.now()) });
  await occurred(data, job, at);
}
async function unchanged(data: Data) {
  await expect(data.value(0)).toHaveText('0');
  expect((await data.observations()).every(sample => sample.value === '0')).toBe(true);
}

test('Изменённое задание выполняет новое расписание и значение', { tag: ['@base', '@jobs', '@case-0209'] }, async ({ data }, info) => {
  const at = minute(data.now());
  const job = await create(data, 'Планировщик', 0, '11', at);
  const positive = await control(data, at);
  const form = await edit(data, job);
  await formula(data.page, form, '7');
  await schedule(form, at + 60_000, [weekday(at + 60_000)]);
  await save(data, form, job);
  expect(data.now(), 'Изменение сохранено до старого срока').toBeLessThan(at - 5000);
  await checkControl(data, positive, at);
  await unchanged(data);
  await expect(data.value(0)).toHaveText('7', { timeout: Math.max(10_000, at + 125_000 - data.now()) });
  expect((await data.observations()).some(s => s.value === '11'), 'Старое значение не записывалось').toBe(false);
  await occurred(data, job, at + 60_000);
  await info.attach('Изменённое задание', { body: JSON.stringify({ at, observations: await data.observations(), events: await events(data, job) }), contentType: 'application/json' });
});

for (const [id, remove] of [['0210', false], ['0211', true]] as const) test(remove ? 'Удалённое задание не выполняется' : 'Выключенное задание не выполняется', {
  tag: ['@base', '@jobs', `@case-${id}`],
}, async ({ data }, info) => {
  const at = minute(data.now());
  const job = await create(data, 'Планировщик', 0, '7', at);
  const positive = await control(data, at);
  if (remove) {
    await openViewList(data.page, 'Планировщики');
    await deleteViewRow(data.page, data.page.locator(`#table_option tr[rec_id="${job.id}"]`), 'Удалить планировщик(и)?');
    await openViewList(data.page, 'Планировщики');
    await expect(data.page.locator(`#table_option tr[rec_id="${job.id}"]`)).toHaveCount(0);
  } else {
    const form = await edit(data, job);
    await setChecked(form.locator('#enabled'), false);
    await save(data, form, job);
  }
  expect(data.now(), 'Изменение выполнено до срока').toBeLessThan(at - 5000);
  await checkControl(data, positive, at);
  await waitUntil(data, at + 65_000);
  await unchanged(data);
  expect(await events(data, job)).toEqual([]);
  await info.attach('Задание без выполнения', { body: JSON.stringify({ at, removed: remove, observations: await data.observations(), control: await events(data, positive) }), contentType: 'application/json' });
});

test('Задание учитывает выбранный день недели', { tag: ['@base', '@jobs', '@case-0212'] }, async ({ data }) => {
  const at = minute(data.now());
  const job = await create(data, 'Планировщик', 0, '7', at, [(weekday(at) + 1) % 7]);
  const blocked = await edit(data, job);
  await blocked.locator('#p_day').selectOption({ label: '*' });
  await save(data, blocked, job);
  const positive = await control(data, at);
  await checkControl(data, positive, at);
  await waitUntil(data, at + 65_000);
  await unchanged(data);
  expect(await events(data, job)).toEqual([]);
  const next = minute(data.now(), 30_000);
  const form = await edit(data, job);
  await schedule(form, next, [weekday(next)]);
  await form.locator('#p_day').selectOption({ label: '*' });
  await save(data, form, job);
  await expect(data.value(0)).toHaveText('7', { timeout: Math.max(10_000, next + 65_000 - data.now()) });
  await occurred(data, job, next);
});

test('Задание вычисляет формулу при выполнении и пишет событие', { tag: ['@base', '@jobs', '@case-0213'] }, async ({ data }, info) => {
  const at = minute(data.now());
  const job = await create(data, 'Планировщик', 0, '[Устройство//Источник]*3+2', at);
  await setTagValue(data.live, 'Источник', 4);
  await expect(data.value(0)).toHaveText('0');
  expect(data.now()).toBeLessThan(at - 5000);
  await expect(data.value(0)).toHaveText('14', { timeout: Math.max(10_000, at + 65_000 - data.now()) });
  await expect(data.value(1)).toHaveText('4');
  await expect(data.value(2)).toHaveText('9');
  await occurred(data, job, at);
  const first = await events(data, job);
  const form = await edit(data, job);
  await schedule(form, at + 60_000, [weekday(at + 60_000)]);
  await setChecked(form.locator('#to_event'), false);
  await save(data, form, job);
  await setTagValue(data.live, 'Источник', 5);
  await expect(data.value(0)).toHaveText('14');
  expect(data.now()).toBeLessThan(at + 55_000);
  await expect(data.value(0)).toHaveText('17', { timeout: Math.max(10_000, at + 125_000 - data.now()) });
  await waitUntil(data, at + 125_000);
  await expect(data.value(1)).toHaveText('5');
  await expect(data.value(2)).toHaveText('9');
  expect((await events(data, job)).map(row => row.id), 'При выключенной галке выполнение не добавляет событие').toEqual(first.map(row => row.id));
  await info.attach('Формула и событие', { body: JSON.stringify({ job, at, events: first, source: 5, result: 17, secondExecutionLogged: false }), contentType: 'application/json' });
});

test('Задание со звёздочками выполняется раз в минуту', { tag: ['@base', '@jobs', '@case-0214'] }, async ({ data }, info) => {
  const job = await create(data, 'Планировщик', 0, '[Устройство//Тег]+1', null);
  const first = minute(data.now(), 5000);
  await waitUntil(data, first + 125_000);
  await expect.poll(async () => Number(await data.value(0).innerText()) === (await events(data, job)).length).toBe(true);
  const rows = await events(data, job);
  const times = rows.map(eventTime);
  expect(times.filter(time => time >= first && time < first + 120_000)).toHaveLength(2);
  expect(new Set(times.map(time => Math.floor(time / 60_000))).size, 'Нет повторов в одной минуте').toBe(times.length);
  await expect(data.value(0)).toHaveText(String(rows.length));
  const values = (await data.observations()).map(s => s.value).filter((value, index, list) => index === 0 || value !== list[index - 1]).map(Number);
  expect(values).toEqual(Array.from({ length: values.length }, (_, i) => i));
  await expect(data.value(1)).toHaveText('3');
  await expect(data.value(2)).toHaveText('9');
  await info.attach('Повторения задания', { body: JSON.stringify({ first, events: rows, values }), contentType: 'application/json' });
});
