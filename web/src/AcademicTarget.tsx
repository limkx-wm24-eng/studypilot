import { useEffect, useId, useState } from 'react';
import type { TargetResult } from './gradeCalc';
import { formatTarget } from './academicPresentation';
import CgpaRange from './CgpaRange';

const headings = {
  invalid: 'Check your planning inputs',
  'insufficient-data': 'Add planning data',
  'already-secured': 'Minimum target secured',
  achievable: 'Future GPA required',
  unreachable: 'Target beyond these credits',
  'met-no-future': 'Current target met',
  'not-met-no-future': 'Current target not met',
};

export default function AcademicTarget({ result }: { result: TargetResult }) {
  const headingId = useId();
  const [announcement, setAnnouncement] = useState('');
  const message = result.status === 'invalid' ? result.error : `${headings[result.status]}.${'needed' in result ? ` Minimum future GPA ${result.needed.toFixed(4)}.` : ''}`;
  useEffect(() => {
    // A stable, short announcement after editing settles, rather than reading the
    // whole projection or repeatedly announcing the same incomplete-input error.
    const timer = window.setTimeout(() => setAnnouncement(message), 700);
    return () => window.clearTimeout(timer);
  }, [message]);
  const announcementNode = <p className="academic-sr-only" role="status" aria-label="CGPA planner result" aria-atomic="true">{announcement}</p>;
  if (result.status === 'invalid') return <div className="academic-result" data-state="invalid">{announcementNode}<h3>{headings.invalid}</h3><p className="academic-input-error" id="cgpa-planner-validation">{result.error}</p></div>;
  if (result.status === 'insufficient-data') return <div className="academic-result" data-state="insufficient-data">{announcementNode}<h3>{headings['insufficient-data']}</h3><p>Enter future GPA-bearing credits or add graded courses to calculate a target.</p></div>;
  const target = formatTarget(result.target);
  let advice;
  switch (result.status) {
    case 'already-secured': advice = <>Your minimum target of {target} is already secured over the specified future credits. Even a future GPA of <b>0.0000</b> would leave your CGPA at approximately {result.lowest.toFixed(4)}.</>; break;
    case 'achievable': advice = <>To meet your minimum CGPA of {target}, you need a credit-weighted future GPA of at least <b>{result.needed.toFixed(4)}</b>. This is achievable within numerical bounds; particular course and letter-grade combinations may differ.</>; break;
    case 'unreachable': advice = <>Your minimum target cannot be reached with the specified future credits. The mathematical requirement exceeds the scale maximum of 4.0000. Even a future GPA of 4.0000 leaves your final CGPA below the target. The highest attainable final CGPA is approximately {result.highest.toFixed(4)}; rounding this estimate does not mean the target is met.</>; break;
    case 'met-no-future': advice = <>Your current CGPA meets the minimum target of {target}. No future credits have been entered.</>; break;
    case 'not-met-no-future': advice = <>Your current CGPA is below the minimum target of {target}, and no additional credits have been entered. Comparisons use underlying totals, even when displayed CGPAs round to the same value.</>; break;
  }
  return <div className="academic-result" data-state={result.status} aria-labelledby={headingId}>{announcementNode}<h3 id={headingId}>{headings[result.status]}</h3>{'needed' in result && <p className="academic-requirement"><span>Minimum future GPA</span><strong>{result.needed.toFixed(4)}</strong></p>}<p>{advice}</p><CgpaRange result={result} /></div>;
}
