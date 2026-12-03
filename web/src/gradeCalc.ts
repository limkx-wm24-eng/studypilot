import { GRADE_SCALE, isCourseCredit, isLetterGrade, COURSE_CREDIT_ERROR, type LetterGrade } from './gradeScale';
import { add, approximate, compare, decimal, divide, fourDecimals, multiply, subtract, ZERO, type Fraction } from '../../src/academic/rational';

export type GradeCourse = { semesterLabel: string; creditHours: number; grade: LetterGrade | null };
type Totals = { points: Fraction; credits: Fraction };
export type Gpa =
  | { status: 'valid' | 'unavailable'; points: number; credits: number; gpa: number | null; exact: Totals }
  | { status: 'invalid'; points: null; credits: null; gpa: null; error: string };
const invalidRecord = (error: string): Gpa => ({ status: 'invalid', points: null, credits: null, gpa: null, error });

export function calculateGpa(courses: unknown): Gpa {
  if (!Array.isArray(courses)) return invalidRecord('Academic course data must be a list.');
  let points = ZERO, credits = ZERO;
  for (const [index, course] of courses.entries()) {
    const prefix = `Course ${index + 1}: `;
    if (!course || typeof course !== 'object' || typeof course.semesterLabel !== 'string' || !course.semesterLabel.trim()) return invalidRecord(prefix + 'invalid course record.');
    if (!isCourseCredit(course.creditHours)) return invalidRecord(prefix + COURSE_CREDIT_ERROR);
    if (course.grade !== null && !isLetterGrade(course.grade)) return invalidRecord(prefix + 'unsupported grade. Choose a displayed grade or Not yet.');
    if (course.grade === null) continue;
    const credit = decimal(course.creditHours);
    credits = add(credits, credit);
    points = add(points, multiply(credit, decimal(GRADE_SCALE[course.grade as LetterGrade])));
  }
  return { status: credits.n ? 'valid' : 'unavailable', points: approximate(points), credits: approximate(credits),
    gpa: credits.n ? fourDecimals(divide(points, credits)) : null, exact: { points, credits } };
}

export function calculateCgpa(courses: unknown): Gpa { return calculateGpa(courses); }

type Invalid = { status: 'invalid'; error: string };
type Bounds = { target: number; lowest: number; highest: number };
export type TargetResult = Invalid | { status: 'insufficient-data' }
  | (Bounds & { status: 'already-secured'; needed: 0 })
  | (Bounds & { status: 'achievable'; needed: number })
  | (Bounds & { status: 'unreachable'; required: Fraction })
  | (Bounds & { status: 'met-no-future' | 'not-met-no-future'; current: number });

// Strings keep blank distinct from zero. Inputs are finite JS numbers; values that
// overflow or underflow that representation are rejected rather than silently clamped.
export function numericInput(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || (number === 0 && /[1-9]/.test(value.trim().split(/e/i)[0]))) return null;
  return number;
}

function validFraction(value: unknown): value is Fraction {
  return !!value && typeof value === 'object' && 'n' in value && typeof value.n === 'bigint' && value.n >= 0n
    && 'd' in value && typeof value.d === 'bigint' && value.d > 0n;
}

export function neededAverage(current: Gpa, targetInput: unknown, futureInput: unknown): TargetResult {
  const target = numericInput(targetInput), future = numericInput(futureInput);
  if (target === null || target < 0 || target > 4) return { status: 'invalid', error: 'Enter a finite minimum desired CGPA between 0 and 4.' };
  if (future === null || future < 0) return { status: 'invalid', error: 'Enter finite future GPA-bearing credits of 0 or more.' };
  if (!current || !['valid', 'unavailable'].includes(current.status) || !('exact' in current)
    || !validFraction(current.exact?.points) || !validFraction(current.exact?.credits)) return { status: 'invalid', error: 'Current academic data is invalid. Correct the course records before planning.' };
  const { points: q, credits: c } = current.exact;
  const four = decimal(4), t = decimal(target), f = decimal(future);
  if (!Number.isFinite(current.points) || !Number.isFinite(current.credits)
    || current.points !== approximate(q) || current.credits !== approximate(c)
    || current.status !== (c.n ? 'valid' : 'unavailable')
    || current.gpa !== (c.n ? fourDecimals(divide(q, c)) : null)) return { status: 'invalid', error: 'Current academic totals are inconsistent or invalid.' };
  if (compare(q, multiply(c, four)) > 0 || (c.n === 0n && q.n !== 0n)) return { status: 'invalid', error: 'Current quality points do not match valid GPA-bearing credits.' };
  if (c.n === 0n && f.n === 0n) return { status: 'insufficient-data' };
  const total = add(c, f), threshold = multiply(t, total), maximum = add(q, multiply(four, f));
  const bounds = { target, lowest: fourDecimals(divide(q, total)), highest: fourDecimals(divide(maximum, total)) };
  if (f.n === 0n) return { ...bounds, status: compare(q, threshold) >= 0 ? 'met-no-future' : 'not-met-no-future', current: bounds.lowest };
  if (compare(q, threshold) >= 0) return { ...bounds, status: 'already-secured', needed: 0 };
  if (compare(maximum, threshold) < 0) return { ...bounds, status: 'unreachable', required: divide(subtract(threshold, q), f) };
  return { ...bounds, status: 'achievable', needed: fourDecimals(divide(subtract(threshold, q), f), true) };
}
