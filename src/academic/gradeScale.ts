export const SCALE_NAME = 'StudyPilot Standard 4.00 Scale';
export const GRADE_SCALE = Object.freeze({
  A: 4,
  'A−': 3.75,
  'B+': 3.5,
  B: 3,
  'B−': 2.75,
  'C+': 2.5,
  C: 2,
  F: 0,
} as const);

export type LetterGrade = keyof typeof GRADE_SCALE;
export const LETTER_GRADES = Object.freeze(Object.keys(GRADE_SCALE) as LetterGrade[]);
export const MAX_GRADE_POINT = 4;
export const MAX_COURSE_CREDITS = 12;
export const COURSE_CREDIT_ERROR = 'Enter finite course credit hours greater than 0 and no greater than 12.';
export const isLetterGrade = (value: unknown): value is LetterGrade =>
  typeof value === 'string' && Object.hasOwn(GRADE_SCALE, value);
export const isCourseCredit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_COURSE_CREDITS;
