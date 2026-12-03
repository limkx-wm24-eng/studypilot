import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateGpa, calculateCgpa, neededAverage, numericInput } from '../web/src/gradeCalc.ts';
import { GRADE_SCALE, LETTER_GRADES, SCALE_NAME } from '../src/academic/gradeScale.ts';

const course = (creditHours: number, grade: string | null, semesterLabel = 'Synthetic semester') => ({ semesterLabel, creditHours, grade });
const plan = (credits: number, grade: string | null, future: unknown, target: unknown) => neededAverage(calculateCgpa([course(credits, grade)]), target, future);

test('P5-02/03/08 shared standard scale preserves canonical grades and adds only F', () => {
  assert.equal(SCALE_NAME, 'StudyPilot Standard 4.00 Scale');
  assert.deepEqual(GRADE_SCALE, { A: 4, 'A−': 3.75, 'B+': 3.5, B: 3, 'B−': 2.75, 'C+': 2.5, C: 2, F: 0 });
  assert.deepEqual(LETTER_GRADES, Object.keys(GRADE_SCALE));
});

const acceptance = [
  [10, 'A', 1, 3, 'already-secured', 0, 3.6364, 4],
  [10, 'B', 5, 3.2, 'achievable', 3.6, 2, 3.3333],
  [10, 'B', 1, 3.8, 'unreachable', undefined, 2.7273, 3.0909],
  [1, 'B', 6, 3.2, 'achievable', 3.2334, 0.4286, 3.8571],
  [10, 'B+', 0, 3, 'met-no-future', undefined, 3.5, 3.5],
  [10, 'B+', 0, 3.8, 'not-met-no-future', undefined, 3.5, 3.5],
] as const;
for (const [credits, grade, future, target, state, needed, low, high] of acceptance) test(`P5 acceptance ${credits} credits at ${grade}, future ${future}, target ${target}`, () => {
  const result = plan(credits, grade, future, target);
  assert.equal(result.status, state);
  assert.ok('lowest' in result); assert.equal(result.lowest, low); assert.equal(result.highest, high);
  if (needed !== undefined) { assert.ok('needed' in result); assert.equal(result.needed, needed); }
});

test('P5-02 failures contribute credits; pending records contribute neither credits nor points', () => {
  const mixed = calculateCgpa([course(3, 'A'), course(3, 'F'), course(12, null)]);
  assert.equal(mixed.gpa, 2); assert.equal(mixed.credits, 6); assert.equal(mixed.points, 12);
  const failed = calculateCgpa([course(3, 'F'), course(0.1, 'F')]);
  assert.equal(failed.status, 'valid'); assert.equal(failed.gpa, 0); assert.equal(failed.gpa.toFixed(4), '0.0000');
  for (const rows of [[], [course(3, null)]]) { const pending = calculateGpa(rows); assert.equal(pending.status, 'unavailable'); assert.equal(pending.gpa, null); assert.equal(pending.credits, 0); }
});

test('P5-07 first-semester planning includes empty and all-pending histories', () => {
  for (const rows of [[], [course(3, null)]]) {
    const current = calculateCgpa(rows), result = neededAverage(current, 3.5, 20);
    assert.equal(result.status, 'achievable'); assert.ok('needed' in result); assert.equal(result.needed, 3.5);
    assert.deepEqual(neededAverage(current, 3, 0), { status: 'insufficient-data' });
  }
});

test('P5-01 exact minimum-final boundary is secured and never requires a negative GPA', () => {
  const result = plan(3, 'A', 1, 3);
  assert.equal(result.status, 'already-secured'); assert.ok('needed' in result); assert.equal(result.needed, 0);
  assert.equal(plan(3, 'A', 1, 3.0000000000000004).status, 'achievable');
});

test('P5-04/05 exact maximum is achievable at 4; the next representable target is unreachable', () => {
  const exact = plan(1, 'C', 1, 3);
  assert.equal(exact.status, 'achievable'); assert.ok('needed' in exact); assert.equal(exact.needed, 4);
  assert.equal(plan(1, 'C', 1, 3.0000000000000004).status, 'unreachable');
  assert.equal(plan(1, 'B', 150, 3.9934).status, 'unreachable');
});

test('P5-04 actionable upward rounding is sufficient and the next lower displayed value is insufficient', () => {
  const result = plan(1, 'B', 6, 3.2);
  assert.equal(result.status, 'achievable'); assert.ok('needed' in result);
  const units = BigInt(Math.round(result.needed * 10000));
  assert.ok(30000n + 6n * units >= 224000n);
  assert.ok(30000n + 6n * (units - 1n) < 224000n);
  assert.equal(plan(10, 'B', 5, 3.2).status, 'achievable');
  const exact = plan(0.1, 'B', 0.3, 2.25);
  assert.ok('needed' in exact); assert.equal(exact.needed, 2);
});

test('zero and four targets, zero future credits, and unrounded threshold comparisons', () => {
  assert.equal(plan(1, 'F', 1, 0).status, 'already-secured');
  assert.equal(plan(1, 'A', 1, 4).status, 'achievable');
  assert.equal(plan(1, 'B', 1, 4).status, 'unreachable');
  assert.equal(plan(1, 'F', 0, 0).status, 'met-no-future');
  const thirds = calculateCgpa([course(1, 'B'), course(2, 'C')]);
  assert.equal(thirds.gpa, 2.3333);
  assert.equal(neededAverage(thirds, 2.3333, 0).status, 'met-no-future');
  assert.equal(neededAverage(thirds, 2.3333333333333335, 0).status, 'not-met-no-future');
});

test('nearest GPA display rounds decimal halves upward without using that display to meet a target', () => {
  const current = calculateCgpa([course(0.333325, 'A'), course(0.666675, 'C')]);
  assert.equal(current.gpa, 2.6667);
  assert.equal(neededAverage(current, 2.66665, 0).status, 'met-no-future');
  assert.equal(neededAverage(current, 2.6667, 0).status, 'not-met-no-future');
  if (current.status !== 'invalid') {
    for (const points of [NaN, Infinity, -1]) assert.equal(neededAverage({ ...current, points }, 3, 1).status, 'invalid');
  }
});

test('fractional credits are exact decimals and unequal semesters use original quality points', () => {
  const rows = [course(0.1, 'B', 'Semester 1'), course(0.2, 'C', 'Semester 1'), course(0.7, 'A', 'Semester 2')];
  const result = calculateCgpa(rows);
  assert.equal(result.gpa, 3.5); assert.equal(result.credits, 1); assert.equal(result.points, 3.5);
  assert.equal(calculateGpa(rows.slice(0, 2)).gpa, 2.3333);
  const unequal = calculateCgpa([course(10, 'A', 'One'), course(2, 'C', 'Two')]);
  assert.equal(unequal.gpa, 3.6667);
});

test('very small credits retain points below binary number range without losing GPA or boundary accuracy', () => {
  for (const credits of [1e-300, Number.MIN_VALUE]) {
    const current = calculateCgpa([course(credits, 'A−')]);
    assert.equal(current.gpa, 3.75);
    assert.equal(neededAverage(current, 3.75, 0).status, 'met-no-future');
    assert.equal(neededAverage(current, 3.7500000000000004, 0).status, 'not-met-no-future');
    assert.equal(neededAverage(current, 4, credits).status, 'unreachable');
  }
});

test('finite large future credits have no arbitrary cap or overflow', () => {
  const result = plan(1, 'B', Number.MAX_VALUE, 4);
  assert.equal(result.status, 'unreachable');
  const first = neededAverage(calculateCgpa([]), 4, Number.MAX_VALUE);
  assert.equal(first.status, 'achievable'); assert.ok('needed' in first); assert.equal(first.needed, 4);
});

for (const value of ['', ' ', 'NaN', 'Infinity', '1e309', '1e-999', NaN, Infinity, -Infinity, null, undefined, {}, '0x10']) test(`P5-06 invalid numeric input ${String(value)}`, () => {
  assert.equal(numericInput(value), null);
  assert.equal(plan(1, 'A', 1, value).status, 'invalid');
  assert.equal(plan(1, 'A', value, 3).status, 'invalid');
});
for (const value of [-1, 4.0001]) test(`target outside scale ${value}`, () => assert.equal(plan(1, 'A', 1, value).status, 'invalid'));
test('negative future credits are invalid; intentional zero strings are valid', () => {
  assert.equal(plan(1, 'A', -1, 3).status, 'invalid');
  assert.equal(plan(1, 'F', '0', '0').status, 'met-no-future');
});

for (const grade of ['A+', 'C−', 'D', 'A-', 'B-', '', 'toString', undefined, 0]) test(`P5-10 unsupported grade ${String(grade)} is controlled invalid data`, () => {
  const result = calculateCgpa([course(3, 'A'), { ...course(3, null), grade }]);
  assert.equal(result.status, 'invalid'); assert.equal(result.gpa, null);
  assert.equal(neededAverage(result, 3, 1).status, 'invalid');
});
for (const creditHours of [0, -1, 12.0001, NaN, Infinity, -Infinity, '', null, undefined]) test(`P5-09/10 invalid course credits ${String(creditHours)} are not discarded`, () => {
  assert.equal(calculateGpa([course(3, 'A'), { ...course(3, 'B'), creditHours }]).status, 'invalid');
  assert.equal(calculateGpa([{ ...course(3, null), creditHours }]).status, 'invalid');
});
test('malformed records and malformed current totals fail without throwing or returning NaN', () => {
  for (const rows of [null, {}, [null], [3], [{}], [{ grade: 'A', creditHours: 1, semesterLabel: '' }]]) assert.equal(calculateGpa(rows).status, 'invalid');
  for (const current of [null, {}, { status: 'valid', exact: {} }, { status: 'valid', exact: { points: { n: 1n, d: 0n }, credits: { n: 1n, d: 1n } } }]) assert.equal(neededAverage(current as any, 3, 1).status, 'invalid');
});
