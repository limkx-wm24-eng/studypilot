// Exact arithmetic over the canonical decimal representation of finite JS numbers.
// No epsilon, binary intermediate arithmetic, or intermediate GPA rounding.
export type Fraction = Readonly<{ n: bigint; d: bigint }>;
export const ZERO: Fraction = { n: 0n, d: 1n };
export function fraction(n: bigint, d = 1n): Fraction {
  if (d <= 0n) throw new Error('A fraction requires a positive denominator.');
  let a = n < 0n ? -n : n, b = d;
  while (b) [a, b] = [b, a % b];
  return { n: n / a, d: d / a };
}
export function decimal(value: number): Fraction {
  if (!Number.isFinite(value)) throw new Error('A finite decimal is required.');
  const [mantissa, exponent = '0'] = value.toString().split('e');
  const places = mantissa.split('.')[1]?.length ?? 0;
  const scale = places - Number(exponent);
  const n = BigInt(mantissa.replace('.', ''));
  return scale >= 0 ? fraction(n, 10n ** BigInt(scale)) : fraction(n * 10n ** BigInt(-scale));
}
export const add = (a: Fraction, b: Fraction) => fraction(a.n * b.d + b.n * a.d, a.d * b.d);
export const subtract = (a: Fraction, b: Fraction) => fraction(a.n * b.d - b.n * a.d, a.d * b.d);
export const multiply = (a: Fraction, b: Fraction) => fraction(a.n * b.n, a.d * b.d);
export const divide = (a: Fraction, b: Fraction) => fraction(a.n * b.d, a.d * b.n);
export const compare = (a: Fraction, b: Fraction) => {
  const delta = a.n * b.d - b.n * a.d;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
};
export function fourDecimals(value: Fraction, upward = false): number {
  if (value.n < 0n) throw new Error('Only nonnegative academic results can be displayed.');
  const scaled = value.n * 10000n;
  const units = upward ? (scaled + value.d - 1n) / value.d : (2n * scaled + value.d) / (2n * value.d);
  return Number(units) / 10000;
}
// Approximate aliases for displaying totals only. Exact fractions remain authoritative,
// including quality points smaller than Number.MIN_VALUE.
export function approximate(value: Fraction): number {
  if (value.n === 0n) return 0;
  const scale = 18 + value.d.toString().length - value.n.toString().length;
  const digits = scale >= 0 ? value.n * 10n ** BigInt(scale) / value.d : value.n / (value.d * 10n ** BigInt(-scale));
  return Number(`${digits}e${-scale}`);
}
