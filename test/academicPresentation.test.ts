import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeAcademic, formatTarget, targetPositions } from '../web/src/academicPresentation.ts';
import { calculateCgpa, neededAverage } from '../web/src/gradeCalc.ts';

const course = (creditHours: number, grade: string | null, semesterLabel = 'Synthetic term') => ({ semesterLabel, creditHours, grade });

test('P5-D summary separates passing, failed and pending credits using decimal totals', () => {
  const summary = summarizeAcademic([course(0.1, 'A'), course(0.2, 'F'), course(0.1, null), course(0.2, null)]);
  assert.equal(summary.calculation.gpa, 1.3333); assert.equal(summary.calculation.credits, 0.3);
  assert.equal(summary.pendingCredits, 0.3); assert.equal(summary.recordedCourses, 4);
  assert.equal(summary.gradedCourses, 2); assert.equal(summary.pendingCourses, 2);
});

test('P5-D empty, all-pending and all-failed summaries distinguish unavailable GPA from zero', () => {
  for (const [rows, gpa, bearing, pending, gradedCount, pendingCount] of [
    [[], null, 0, 0, 0, 0],
    [[course(0.1, null), course(0.2, null)], null, 0, 0.3, 0, 2],
    [[course(0.1, 'F'), course(0.2, 'F')], 0, 0.3, 0, 2, 0],
  ] as const) {
    const summary = summarizeAcademic(rows);
    assert.equal(summary.calculation.gpa, gpa); assert.equal(summary.calculation.credits, bearing);
    assert.equal(summary.pendingCredits, pending); assert.equal(summary.gradedCourses, gradedCount);
    assert.equal(summary.pendingCourses, pendingCount); assert.equal(summary.recordedCourses, rows.length);
  }
});

test('P5-D invalid records withhold the entire summary instead of showing valid partial totals', () => {
  for (const courses of [null, {}, [null], [course(3, 'A'), course(3, 'D')], [course(0, null)], [course(Infinity, 'A')]]) {
    const summary = summarizeAcademic(courses);
    assert.equal(summary.calculation.status, 'invalid');
    for (const field of ['pendingCredits', 'recordedCourses', 'gradedCourses', 'pendingCourses'] as const) assert.equal(summary[field], null);
  }
});

test('P5-D semester summaries preserve the engine result and pending credit precision', () => {
  const rows = [course(0.1, 'B', 'Z'), course(0.2, 'C', 'Z'), course(0.7, 'A', 'A'), course(1e-300, null, 'Z')];
  const summary = summarizeAcademic(rows);
  assert.deepEqual(summary.calculation, calculateCgpa(rows));
  assert.equal(summary.calculation.gpa, 3.5); assert.equal(summary.pendingCredits, 1e-300);
  assert.equal(summarizeAcademic(rows.filter(row => row.semesterLabel === 'Z')).calculation.gpa, 2.3333);
});

test('P5-D formatting retains all meaningful accepted target digits', () => {
  for (const [value, expected] of [[0, '0.0000'], [4, '4.0000'], [3.2, '3.2000'], [3.0000000000000004, '3.0000000000000004'], [3.9934, '3.9934'], [0.00001, '0.00001'], [1e-300, '1e-300']] as const) assert.equal(formatTarget(value), expected);
});

test('P5-D visualization excludes invalid and insufficient states', () => {
  const current = calculateCgpa([]);
  assert.equal(targetPositions(neededAverage(current, '', 20)), null);
  assert.equal(targetPositions(neededAverage(current, 3, 0)), null);
});

test('P5-D illustrative positions include zero and four and retain narrow or zero-width ranges', () => {
  const current = calculateCgpa([course(10, 'A')]);
  const zero = neededAverage(current, 0, 0), four = neededAverage(current, 4, 1e-10);
  assert.equal(targetPositions(zero)?.target, 0);
  assert.equal(targetPositions(four)?.target, 100);
  assert.equal(targetPositions(zero)?.width, 0);
  assert.equal(targetPositions(four)?.width, 0);
  assert.equal(zero.status, 'met-no-future'); assert.equal(four.status, 'achievable');
});

test('P5-D overlapping rounded upper/target markers preserve authoritative unreachable status', () => {
  const result = neededAverage(calculateCgpa([course(1, 'B')]), 3.9934, 150);
  assert.equal(result.status, 'unreachable');
  const positions = targetPositions(result)!;
  assert.equal(positions.high, positions.target);
  assert.equal(result.status, 'unreachable');
});
