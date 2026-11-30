import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { assertContrast } from './support/rendered-contrast';
import { widths } from './support/layout-fixture';

test.use({ serviceWorkers: 'block' });
const record = (creditHours: number, grade: string | null, courseName = 'Synthetic course', semesterLabel = 'Synthetic term') => ({ creditHours, grade, courseName, semesterLabel });
async function open(page: Page, rows: ReturnType<typeof record>[] = []) {
  expect((await page.request.post('/api/auth/register', { data: { email: `academic-ui-${crypto.randomUUID()}@example.test`, password: 'synthetic-password-123' } })).status()).toBe(201);
  for (const data of rows) expect((await page.request.post('/api/courses', { data })).status()).toBe(201);
  await page.goto('/'); await page.getByRole('button', { name: 'Progress', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'CGPA tracker', exact: true })).toBeVisible();
}
const planner = (page: Page) => page.locator('.academic-planner');
const value = (page: Page, key: string) => page.locator(`[data-summary="${key}"] > b`);
async function target(page: Page, minimum: string, future: string) {
  await page.getByLabel('Minimum desired CGPA', { exact: true }).fill(minimum);
  await page.getByLabel('Future GPA-bearing credits', { exact: true }).fill(future);
}
async function reflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(await page.evaluate(() => innerWidth));
  const outside = await page.locator('.academic-overview,.academic-planner').evaluateAll(sections => sections.flatMap(section => [...section.querySelectorAll('input,select,button,summary,.course-row b')]).filter(node => node.getClientRects().length).map(node => node.getBoundingClientRect()).filter(rect => rect.left < -0.5 || rect.right > innerWidth + 0.5).length);
  expect(outside).toBe(0);
}

test('P5-D summary cards separate fractional bearing and pending credits and update with grades', async ({ page }) => {
  await open(page, [record(0.1, 'A', 'Synthetic pass'), record(0.2, 'F', 'Synthetic fail'), record(0.1, null, 'Synthetic pending one'), record(0.2, null, 'Synthetic pending two')]);
  await expect(value(page, 'cgpa')).toHaveText('1.3333'); await expect(value(page, 'bearing')).toHaveText('0.3');
  await expect(value(page, 'pending')).toHaveText('0.3'); await expect(value(page, 'courses')).toHaveText('4');
  await expect(page.locator('[data-summary=bearing]')).toContainText('2 graded courses, including F');
  await expect(page.locator('[data-summary=pending]')).toContainText('2 courses without a grade');
  await page.getByLabel('Grade for Synthetic pending one', { exact: true }).selectOption('F');
  await expect(value(page, 'bearing')).toHaveText('0.4'); await expect(value(page, 'pending')).toHaveText('0.2');
  await expect(value(page, 'cgpa')).toHaveText('1.0000');
  await page.getByRole('button', { name: 'Delete Synthetic fail', exact: true }).click();
  await expect(value(page, 'courses')).toHaveText('3'); await expect(value(page, 'bearing')).toHaveText('0.2');
});

for (const [name, rows, gpa, bearing, pending, count] of [
  ['empty', [], '—', '0', '0', '0'],
  ['all pending', [record(0.1, null), record(0.2, null)], '—', '0', '0.3', '2'],
  ['all failed', [record(0.1, 'F'), record(0.2, 'F')], '0.0000', '0.3', '0', '2'],
] as const) test(`P5-D ${name} academic history`, async ({ page }) => {
  await open(page, [...rows]);
  for (const [key, expected] of [['cgpa', gpa], ['bearing', bearing], ['pending', pending], ['courses', count]]) await expect(value(page, key)).toHaveText(expected);
  await expect(page.getByRole('group', { name: 'Current academic summary' })).toBeVisible();
  if (name === 'empty') await expect(page.getByText('Add completed courses to calculate your GPA and CGPA.')).toBeVisible();
  if (name === 'all failed') await expect(page.locator('.semester-gpa b')).toHaveText('0.0000');
  if (name === 'all pending') await expect(page.locator('.semester-gpa b')).toHaveText('—');
});

test('P5-D invalid and malformed data never become partial or empty academic summaries', async ({ page }) => {
  let rows: unknown = [record(3, 'A'), record(3, 'D')];
  await page.route('**/api/courses', route => route.fulfill({ json: rows }));
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await open(page);
  for (const key of ['cgpa', 'bearing', 'pending', 'courses']) await expect(value(page, key)).toHaveText('—');
  await expect(page.getByText(/Academic calculation unavailable:/)).toBeVisible();
  await expect(planner(page).getByRole('img')).toHaveCount(0);
  rows = [null]; await page.reload(); await page.getByRole('button', { name: 'Progress', exact: true }).click();
  await expect(page.getByText('Course details are unavailable because the academic records are malformed.')).toBeVisible();
  await expect(page.getByText('Add completed courses to calculate your GPA and CGPA.')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('P5-D unavailable course loads withhold cards until retry confirms genuine empty history', async ({ page }) => {
  let failed = true;
  await page.route('**/api/courses', route => failed ? route.fulfill({ status: 503, json: { error: 'Synthetic unavailable records.' } }) : route.continue());
  expect((await page.request.post('/api/auth/register', { data: { email: `academic-load-${crypto.randomUUID()}@example.test`, password: 'synthetic-password-123' } })).status()).toBe(201);
  await page.goto('/'); await page.getByRole('button', { name: 'Progress', exact: true }).click();
  await expect(page.getByText('Some data is unavailable. Retry loading to continue.')).toBeVisible();
  await expect(page.getByRole('group', { name: 'Current academic summary' })).toHaveCount(0);
  failed = false; await page.getByRole('button', { name: 'Retry loading', exact: true }).click();
  await expect(value(page, 'courses')).toHaveText('0'); await expect(value(page, 'cgpa')).toHaveText('—');
});

test('P5-D semesters retain received grouping order and show GPA-bearing, pending and course totals', async ({ page }) => {
  await open(page, [record(0.1, 'A', 'Synthetic A', 'Term Z'), record(0.2, 'F', 'Synthetic F', 'Term Z'), record(0.3, null, 'Synthetic pending', 'Term Z'), record(2, 'B', 'Synthetic B', 'Term A')]);
  const received = await (await page.request.get('/api/courses')).json();
  await expect(page.locator('.academic-semester h4')).toHaveText([...new Set(received.map((row: { semesterLabel: string }) => row.semesterLabel))] as string[]);
  const semester = page.getByRole('region', { name: 'Academic record for Term Z', exact: true });
  await expect(semester.locator('.semester-gpa b')).toHaveText('1.3333');
  await expect(semester.locator('dl > div').nth(0)).toHaveText('GPA-bearing credits0.3');
  await expect(semester.locator('dl > div').nth(1)).toHaveText('Pending credits0.3');
  await expect(semester.locator('dl > div').nth(2)).toHaveText('Recorded courses3');
});

test('P5-D shared scale is a keyboard-operable accessible table with canonical grades', async ({ page }) => {
  await open(page); const scale = page.locator('.academic-scale'); const summary = scale.locator('summary');
  await summary.focus(); await page.keyboard.press('Enter'); await expect(scale).toHaveAttribute('open', '');
  const expected = [['A', '4.0000'], ['A−', '3.7500'], ['B+', '3.5000'], ['B', '3.0000'], ['B−', '2.7500'], ['C+', '2.5000'], ['C', '2.0000'], ['F', '0.0000']];
  for (const [grade, points] of expected) { const row = scale.getByRole('row', { name: `${grade} ${points} ${grade === 'F' ? 'Failed; credits count' : 'GPA-bearing'}`, exact: true }); await expect(row.getByRole('cell').first()).toHaveText(points); }
  await expect(scale.getByRole('row', { name: 'Not yet — Ungraded; excluded', exact: true })).toBeVisible();
  await expect(scale).toContainText('Actual university regulations may differ');
  await expect(scale).toContainText('not official transcripts');
  await page.keyboard.press('Space'); await expect(scale).not.toHaveAttribute('open', '');
});

for (const [state, credits, grade, future, minimum] of [
  ['already-secured', 10, 'A', '1', '3'], ['achievable', 10, 'B', '5', '3.2'], ['unreachable', 10, 'B', '1', '3.8'],
  ['met-no-future', 10, 'B+', '0', '3'], ['not-met-no-future', 10, 'B+', '0', '3.8'],
] as const) test(`P5-D ${state} result keeps authoritative status alongside its visualization`, async ({ page }) => {
  await open(page, [record(credits, grade)]); await target(page, minimum, future);
  await expect(planner(page).locator('.academic-result')).toHaveAttribute('data-state', state);
  await expect(planner(page).getByRole('img')).toHaveAccessibleName(/Grade-point scale from 0 to 4/);
  await expect(planner(page).getByText('Estimated final CGPA range', { exact: true })).toBeVisible();
  await expect(planner(page)).toContainText('Rounded markers can overlap');
});

test('P5-D empty or invalid inputs withhold the graphic and keep field descriptions', async ({ page }) => {
  await open(page); await target(page, '3', '0');
  await expect(planner(page).locator('.academic-result')).toHaveAttribute('data-state', 'insufficient-data');
  await expect(planner(page).getByRole('img')).toHaveCount(0);
  await target(page, '', '20'); await expect(planner(page).locator('.academic-input-error')).toBeVisible();
  await expect(planner(page).getByRole('img')).toHaveCount(0);
  await expect(page.getByLabel('Minimum desired CGPA', { exact: true })).toHaveAttribute('aria-describedby', /cgpa-planner-validation/);
});

test('P5-D zero/four markers and very narrow or zero-width ranges remain visible', async ({ page }) => {
  await open(page, [record(10, 'A')]);
  for (const [minimum, future, state, left] of [['0', '1', 'already-secured', '0%'], ['4', '0.0000000001', 'achievable', '100%'], ['4', '0', 'met-no-future', '100%']]) {
    await target(page, minimum, future);
    await expect(planner(page).locator('.academic-result')).toHaveAttribute('data-state', state);
    await expect(planner(page).locator('.cgpa-target-marker')).toHaveAttribute('style', `left: ${left};`);
    const bounds = await planner(page).locator('.cgpa-range-end').first().boundingBox(); expect(bounds!.width).toBeGreaterThan(0);
    await reflow(page);
    if (future !== '1') await expect(planner(page).locator('.cgpa-range-fill')).toHaveAttribute('style', 'left: 100%; width: 0%;');
  }
});

test('P5-D exact entered target digits and overlapping rounded markers do not imply reachability', async ({ page }) => {
  await open(page, [record(1, 'C')]); await target(page, '3.0000000000000004', '1');
  await expect(planner(page).locator('.academic-result')).toHaveAttribute('data-state', 'unreachable');
  await expect(planner(page).getByRole('img')).toHaveAccessibleName(/Minimum desired target 3\.0000000000000004/);
  await expect(planner(page).locator('.cgpa-range-values')).toContainText('Minimum desired target: 3.0000000000000004');
  await expect(page.getByLabel('Minimum desired CGPA', { exact: true })).toHaveValue('3.0000000000000004');
});

test('P5-D result announcements settle once for repeated invalid input and retain keyboard access', async ({ page }) => {
  await open(page); const live = planner(page).getByRole('status', { name: 'CGPA planner result', exact: true });
  await expect(live).toContainText('Future GPA required');
  const input = page.getByLabel('Minimum desired CGPA', { exact: true }); await input.focus(); await page.keyboard.press('Tab');
  await expect(page.getByLabel('Future GPA-bearing credits', { exact: true })).toBeFocused();
  await input.fill(''); await expect(live).toContainText('minimum desired CGPA between 0 and 4');
  await page.evaluate(() => { const node = document.querySelector('[aria-label="CGPA planner result"]')!; (window as any).academicAnnouncements = 0; new MutationObserver(() => { (window as any).academicAnnouncements++; }).observe(node, { subtree: true, characterData: true, childList: true }); });
  await input.fill('-1'); await input.fill('-2'); await input.fill('-3');
  await page.waitForTimeout(850);
  expect(await page.evaluate(() => (window as any).academicAnnouncements)).toBe(0);
  await input.fill('3.5'); await expect(live).toContainText('Future GPA required');
});

for (const [width, height] of widths) test(`P5-D academic summaries, long names and controls fit ${width}x${height}`, async ({ page }) => {
  await page.setViewportSize({ width, height });
  await open(page, [record(0.1, 'A', 'C'.repeat(80), 'S'.repeat(40)), record(0.2, null, '📚'.repeat(40), 'S'.repeat(40))]);
  await reflow(page); await page.locator('.academic-scale summary').click(); await reflow(page);
  const name = page.locator('.course-row .grow b').first(); await expect(name).toHaveText('C'.repeat(80));
  expect(await name.evaluate(node => getComputedStyle(node).textOverflow !== 'ellipsis')).toBe(true);
  await page.getByLabel('Minimum desired CGPA', { exact: true }).focus(); await expect(page.getByLabel('Minimum desired CGPA', { exact: true })).toBeFocused();
  expect(await page.getByRole('button', { name: 'Delete ' + 'C'.repeat(80), exact: true }).evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
});

const evidenceRoot = resolve(process.env.STUDYPILOT_ACADEMIC_EVIDENCE ?? join(tmpdir(), 'studypilot-p5d-evidence'));
const evidenceRelative = relative(process.cwd(), evidenceRoot);
if (!isAbsolute(evidenceRelative) && evidenceRelative !== '..' && !evidenceRelative.startsWith('..\\') && !evidenceRelative.startsWith('../')) throw new Error('Academic screenshots must stay outside the repository.');
for (const [theme, width, minimum, future, state] of [
  ['light', 1366, '1.5', '1', 'already-secured'], ['dark', 1366, '2.5', '4', 'achievable'],
  ['light', 390, '3.8', '1', 'unreachable'], ['dark', 390, '2.5', '4', 'achievable'],
] as const) test(`P5-D visual evidence and contrast: ${width}px ${theme} ${state}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await open(page, [record(6, 'B', 'Synthetic coursework — ' + 'C'.repeat(57)), record(2, 'F', 'Synthetic failed course'), record(1.5, null, 'Synthetic pending course')]);
  await target(page, minimum, future); await expect(planner(page).locator('.academic-result')).toHaveAttribute('data-state', state); await reflow(page);
  const checks = [];
  for (const selector of ['[data-summary=cgpa] b', '[data-summary=pending] span', '.academic-result h3', '.academic-result>p:not(.academic-sr-only)', '.academic-requirement strong', '.academic-delete', '.academic-scale summary', '.cgpa-range-values p', '.cgpa-range-note']) for (const node of await page.locator(selector).all()) checks.push(await assertContrast(node, 4.5));
  const input = page.getByLabel('Minimum desired CGPA', { exact: true }); await input.focus(); await page.keyboard.press('Tab');
  const futureInput = page.getByLabel('Future GPA-bearing credits', { exact: true }); await expect(futureInput).toBeFocused();
  const focus = await assertContrast(futureInput, 3, true); expect(focus.focusVisible).toBe(true); expect(parseFloat(focus.outlineWidth)).toBeGreaterThanOrEqual(2);
  const focusBounds = await futureInput.evaluate(node => ({ field: node.getBoundingClientRect().toJSON(), header: document.querySelector('header')!.getBoundingClientRect().toJSON(), nav: document.querySelector('header nav')!.getBoundingClientRect().toJSON(), viewport: innerHeight }));
  expect(focusBounds.field.top).toBeGreaterThanOrEqual(focusBounds.header.bottom);
  expect(focusBounds.field.bottom).toBeLessThanOrEqual(width <= 720 ? focusBounds.nav.top : focusBounds.viewport);
  expect(await futureInput.evaluate(node => parseFloat(getComputedStyle(node).transitionDuration))).toBeLessThanOrEqual(.001);
  mkdirSync(evidenceRoot, { recursive: true }); const prefix = `${width === 390 ? 'mobile' : 'desktop'}-${theme}-${state}`;
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: join(evidenceRoot, prefix + '.png') });
  // Component crops omit sticky navigation only during capture, preventing a
  // full-height screenshot artifact. The viewport image above retains real nav.
  const componentStyle = 'header { opacity: 0 !important; }';
  await page.locator('.academic-overview').screenshot({ path: join(evidenceRoot, prefix + '-records.png'), style: componentStyle });
  await planner(page).screenshot({ path: join(evidenceRoot, prefix + '-planner.png'), style: componentStyle });
  writeFileSync(join(evidenceRoot, prefix + '-checks.json'), JSON.stringify({ width, theme, state, checks, focus, focusBounds }, null, 2));
});

for (const [theme, width] of [['light', 1366], ['dark', 390]] as const) test(`P5-D first-semester evidence: ${width}px ${theme}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 }); await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' }); await open(page);
  await expect(value(page, 'cgpa')).toHaveText('—'); await expect(planner(page)).toContainText('at least 3.5000');
  await reflow(page); mkdirSync(evidenceRoot, { recursive: true }); const prefix = `${width === 390 ? 'mobile' : 'desktop'}-${theme}-first-semester`;
  await page.evaluate(() => scrollTo(0, 0)); await page.screenshot({ path: join(evidenceRoot, prefix + '.png') });
  await page.locator('.academic-overview').screenshot({ path: join(evidenceRoot, prefix + '-records.png'), style: 'header { opacity: 0 !important; }' });
  await planner(page).screenshot({ path: join(evidenceRoot, prefix + '-planner.png'), style: 'header { opacity: 0 !important; }' });
});
