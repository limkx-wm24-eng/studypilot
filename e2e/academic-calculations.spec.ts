import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });
const record = (creditHours: number, grade: string | null, courseName = 'Synthetic academic course') => ({ semesterLabel: 'Synthetic semester', courseName, creditHours, grade });
async function open(page: Page, rows: ReturnType<typeof record>[] = []) {
  expect((await page.request.post('/api/auth/register', { data: { email: `academic-${crypto.randomUUID()}@example.test`, password: 'synthetic-password-123' } })).status()).toBe(201);
  for (const data of rows) expect((await page.request.post('/api/courses', { data })).status()).toBe(201);
  await page.goto('/'); await page.getByRole('button', { name: 'Progress', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'CGPA tracker' })).toBeVisible();
}
const calculator = (page: Page) => page.locator('.calculator');
async function target(page: Page, minimum: string, future: string) {
  await page.getByLabel('Minimum desired CGPA', { exact: true }).fill(minimum);
  await page.getByLabel('Future GPA-bearing credits', { exact: true }).fill(future);
}
const cgpa = (page: Page) => page.locator('.cgpa-stats > div').first().locator('b');

test('P5-02/03/08/09 create F with fractional credits, mix A and pending, then update grades', async ({ page }) => {
  await open(page);
  await expect(calculator(page)).toContainText('at least 3.5000');
  await expect(page.getByText(/StudyPilot Standard 4.00 Scale/)).toBeVisible();
  await expect(page.getByText(/Uses the official TAR UMT grade points/)).toHaveCount(0);
  const scale = page.locator('.academic-scale');
  await scale.locator('summary').click();
  await expect(scale.getByRole('row', { name: 'A− 3.7500 GPA-bearing', exact: true })).toBeVisible();
  await expect(scale.getByRole('row', { name: 'F 0.0000 Failed; credits count', exact: true })).toBeVisible();
  await scale.locator('summary').click();
  for (const [name, credits, grade] of [['Synthetic failed course', '0.1', 'F'], ['Synthetic passed course', '0.1', 'A'], ['Synthetic pending course', '12', '']]) {
    await page.getByLabel('Course name', { exact: true }).fill(name);
    await page.getByLabel('Credit hours', { exact: true }).fill(credits);
    await page.getByLabel('Grade', { exact: true }).selectOption(grade);
    await page.getByRole('button', { name: 'Add course', exact: true }).click();
    await expect(page.getByLabel('Course name', { exact: true })).toHaveValue('');
    if (grade === 'F') await expect(cgpa(page)).toHaveText('0.0000');
  }
  await expect(cgpa(page)).toHaveText('2.0000');
  await expect(page.locator('.cgpa-stats > div').nth(1).locator('b')).toHaveText('0.2');
  await page.getByLabel('Grade for Synthetic passed course', { exact: true }).selectOption('F');
  await expect(cgpa(page)).toHaveText('0.0000');
  await page.getByLabel('Grade for Synthetic failed course', { exact: true }).selectOption('');
  await page.getByLabel('Grade for Synthetic passed course', { exact: true }).selectOption('');
  await expect(cgpa(page)).toHaveText('—');
  await expect(calculator(page)).toContainText('at least 3.5000');
  const rows = await (await page.request.get('/api/courses')).json();
  expect(rows.find((row: { courseName: string }) => row.courseName === 'Synthetic failed course').creditHours).toBe(0.1);
});

for (const [credits, grade, future, minimum, message, low, high] of [
  [10, 'A', '1', '3', 'already secured', '3.6364', '4.0000'],
  [10, 'B', '5', '3.2', 'at least 3.6000', '2.0000', '3.3333'],
  [10, 'B', '1', '3.8', 'cannot be reached', '2.7273', '3.0909'],
  [1, 'B', '6', '3.2', 'at least 3.2334', '0.4286', '3.8571'],
] as const) test(`P5 target ${minimum} from ${credits} credits at ${grade}, future ${future}`, async ({ page }) => {
  await open(page, [record(credits, grade)]); await target(page, minimum, future);
  await expect(calculator(page)).toContainText(message);
  await expect(calculator(page)).toContainText(`Lowest possible final CGPA: approximately ${low}`);
  await expect(calculator(page)).toContainText(`Highest possible final CGPA: approximately ${high}`);
});

test('P5-07 first-semester and all-pending planning; no current or future credits is insufficient', async ({ page }) => {
  await open(page, [record(3, null)]);
  await expect(cgpa(page)).toHaveText('—');
  await expect(calculator(page)).toContainText('at least 3.5000');
  await target(page, '3', '0');
  await expect(calculator(page)).toContainText('Enter future GPA-bearing credits or add graded courses');
});

test('P5-07 zero future credits evaluate unrounded current totals', async ({ page }) => {
  await open(page, [record(10, 'B+')]); await target(page, '3', '0');
  await expect(calculator(page)).toContainText('Your current CGPA meets the minimum target');
  await target(page, '3.8', '0');
  await expect(calculator(page)).toContainText('Your current CGPA is below the minimum target');
});

test('P5-05 rounded upper bound cannot contradict an unreachable target', async ({ page }) => {
  await open(page, [record(1, 'B')]); await target(page, '3.9934', '150');
  await expect(calculator(page)).toContainText('mathematical requirement exceeds the scale maximum');
  await expect(calculator(page)).toContainText('rounding this estimate does not mean the target is met');
  await expect(calculator(page)).not.toContainText('at least 4.0000');
});

test('P5-06 empty and invalid calculator strings withhold advice; intentional zero stays valid', async ({ page }) => {
  await open(page);
  for (const minimum of ['', '-1', '4.1', '1e309']) {
    await target(page, minimum, '20');
    await expect(calculator(page).locator('.academic-input-error')).toContainText('minimum desired CGPA between 0 and 4');
    await expect(calculator(page)).not.toContainText('you need a credit-weighted future GPA');
  }
  for (const future of ['', '-0.1', '1e309']) {
    await target(page, '3', future);
    await expect(calculator(page).locator('.academic-input-error')).toContainText('future GPA-bearing credits of 0 or more');
  }
  await target(page, '0', '20'); await expect(calculator(page)).toContainText('already secured');
});

test('P5-09 empty and zero course credits retain the draft and do not create a course', async ({ page }) => {
  await open(page); await page.getByLabel('Course name', { exact: true }).fill('Synthetic retained draft');
  for (const credits of ['', '0', '-1', '12.0001']) {
    await page.getByLabel('Credit hours', { exact: true }).fill(credits);
    await page.getByRole('button', { name: 'Add course', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('greater than 0 and no greater than 12');
    await expect(page.getByLabel('Course name', { exact: true })).toHaveValue('Synthetic retained draft');
  }
  expect(await (await page.request.get('/api/courses')).json()).toEqual([]);
});

test('P5-10 invalid stored academic data explains unavailable calculations', async ({ page }) => {
  await page.route('**/api/courses', route => route.fulfill({ json: [{ ...record(3, 'D'), id: 'synthetic-invalid' }] }));
  await open(page); await expect(cgpa(page)).toHaveText('—');
  await expect(page.getByText(/Academic calculation unavailable:.*unsupported grade/)).toBeVisible();
  await expect(calculator(page).locator('.academic-input-error')).toContainText('Current academic data is invalid');
  await expect(page.locator('main')).not.toContainText('NaN');
});

for (const width of [320, 768, 1366]) test(`P5 academic controls and advice reflow at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 }); await open(page, [record(10, 'A')]);
  await target(page, '3', '1'); await expect(calculator(page)).toContainText('already secured');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.getByLabel('Future GPA-bearing credits', { exact: true }).focus();
  await expect(page.getByLabel('Future GPA-bearing credits', { exact: true })).toBeFocused();
  if (width === 320) await page.screenshot({ path: info.outputPath('academic-320.png'), fullPage: true });
});
