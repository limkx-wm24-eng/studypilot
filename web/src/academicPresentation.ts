import { calculateCgpa, type GradeCourse, type Gpa, type TargetResult } from './gradeCalc';
import { add, approximate, decimal, ZERO } from '../../src/academic/rational';

export type AcademicSummary = {
  calculation: Gpa;
  pendingCredits: number | null;
  recordedCourses: number | null;
  gradedCourses: number | null;
  pendingCourses: number | null;
};

// The engine validates the entire collection first. Invalid records never become
// apparently valid partial counts or credit totals. No academic policy lives here.
export function summarizeAcademic(courses: unknown): AcademicSummary {
  const calculation = calculateCgpa(courses);
  if (calculation.status === 'invalid') return { calculation, pendingCredits: null, recordedCourses: null, gradedCourses: null, pendingCourses: null };
  const rows = courses as GradeCourse[];
  let pending = ZERO, pendingCourses = 0;
  for (const course of rows) if (course.grade === null) {
    pending = add(pending, decimal(course.creditHours));
    pendingCourses++;
  }
  return { calculation, pendingCredits: approximate(pending), recordedCourses: rows.length, gradedCourses: rows.length - pendingCourses, pendingCourses };
}

// Keep extra accepted target digits whenever four-decimal formatting would change
// the entered numeric value. This equality controls presentation only, never status.
export function formatTarget(value: number): string {
  const four = value.toFixed(4);
  return Number(four) === value ? four : value.toString();
}

// Positions are illustrative, based on the engine's displayed bounds. In particular,
// overlapping markers must never be used to decide whether the target is reachable.
export function targetPositions(result: TargetResult) {
  if (!('lowest' in result)) return null;
  return { low: result.lowest * 25, high: result.highest * 25, target: result.target * 25, width: (result.highest - result.lowest) * 25 };
}
