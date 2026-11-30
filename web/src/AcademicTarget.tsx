import type { TargetResult } from './gradeCalc';

export default function AcademicTarget({ result }: { result: TargetResult }) {
  if (result.status === 'invalid') return <p role="alert">{result.error}</p>;
  if (result.status === 'insufficient-data') return <p role="status">Enter future GPA-bearing credits or add graded courses to calculate a target.</p>;
  const target = result.target.toFixed(4);
  let advice;
  switch (result.status) {
    case 'already-secured': advice = <>Your minimum target of {target} is already secured over the specified future credits. Even a future GPA of <b>0.0000</b> would leave your CGPA at approximately {result.lowest.toFixed(4)}.</>; break;
    case 'achievable': advice = <>To meet your minimum CGPA of {target}, you need a credit-weighted future GPA of at least <b>{result.needed.toFixed(4)}</b>. This is achievable within numerical bounds; particular course and letter-grade combinations may differ.</>; break;
    case 'unreachable': advice = <>Your minimum target cannot be reached with the specified future credits. The mathematical requirement exceeds the scale maximum of 4.0000. Even a future GPA of 4.0000 leaves your final CGPA below the target. The highest attainable final CGPA is approximately {result.highest.toFixed(4)}; rounding this estimate does not mean the target is met.</>; break;
    case 'met-no-future': advice = <>Your current CGPA meets the minimum target of {target}. No future credits have been entered.</>; break;
    case 'not-met-no-future': advice = <>Your current CGPA is below the minimum target of {target}, and no additional credits have been entered. Comparisons use underlying totals, even when displayed CGPAs round to the same value.</>; break;
  }
  return <div aria-live="polite"><p>{advice}</p><p>Lowest possible final CGPA: approximately <b>{result.lowest.toFixed(4)}</b>. Highest possible final CGPA: approximately <b>{result.highest.toFixed(4)}</b>.</p></div>;
}
