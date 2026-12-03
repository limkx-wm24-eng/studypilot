import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateCgpa, calculateGpa, neededAverage } from '../web/src/gradeCalc.ts';
import { approximate } from '../src/academic/rational.ts';

test('semester GPA uses the preserved standard points and reports four decimals', () => {
  const result = calculateGpa([{ semesterLabel: 'Sem 1', creditHours: 3, grade: 'A' }, { semesterLabel: 'Sem 1', creditHours: 2, grade: 'B+' }, { semesterLabel: 'Sem 1', creditHours: 1, grade: 'C' }]);
  assert.equal(result.points, 21); assert.equal(result.credits, 6); assert.equal(result.gpa, 3.5);
});
test('cumulative CGPA weights semesters by credit hours', () => {
  const result = calculateCgpa([{ semesterLabel: 'Sem 1', creditHours: 3, grade: 'A−' }, { semesterLabel: 'Sem 2', creditHours: 1, grade: 'C+' }]);
  assert.equal(result.gpa, 3.4375);
});
test('target calculator reports the needed average and unreachable targets', () => {
  const current = calculateCgpa(Array.from({ length: 2 }, () => ({ semesterLabel: 'Sem 1', creditHours: 10, grade: 'B' })));
  const achievable = neededAverage(current, 3.25, 20);
  assert.equal(achievable.status, 'achievable');
  if (achievable.status === 'achievable') assert.equal(achievable.needed, 3.5);
  const unreachable = neededAverage(current, 3.8, 10);
  assert.equal(unreachable.status, 'unreachable');
  if (unreachable.status === 'unreachable') assert.equal(approximate(unreachable.required), 5.4);
});
