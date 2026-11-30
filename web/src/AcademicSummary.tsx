import type { AcademicSummary } from './academicPresentation';

export function AcademicSummaryCards({ summary }: { summary: AcademicSummary }) {
  const { calculation, gradedCourses, pendingCourses, recordedCourses, pendingCredits } = summary;
  const unavailable = calculation.status === 'invalid';
  return <div className="stats cgpa-stats academic-stats" role="group" aria-label="Current academic summary">
    <div className="stat-card" data-summary="cgpa"><b>{calculation.gpa?.toFixed(4) ?? '—'}</b><span>Current cumulative CGPA</span><small>{unavailable ? 'Check academic records' : calculation.gpa === null ? 'No graded history yet' : 'From recorded grades'}</small></div>
    <div className="stat-card" data-summary="bearing"><b>{calculation.credits ?? '—'}</b><span>GPA-bearing credit hours</span><small>{gradedCourses === null ? 'Unavailable' : `${gradedCourses} graded course${gradedCourses === 1 ? '' : 's'}, including F`}</small></div>
    <div className="stat-card" data-summary="pending"><b>{pendingCredits ?? '—'}</b><span>Pending credit hours</span><small>{pendingCourses === null ? 'Unavailable' : `${pendingCourses} course${pendingCourses === 1 ? '' : 's'} without a grade`}</small></div>
    <div className="stat-card" data-summary="courses"><b>{recordedCourses ?? '—'}</b><span>Recorded courses</span><small>{unavailable ? 'Check academic records' : 'Graded and pending records'}</small></div>
  </div>;
}

export function SemesterCreditSummary({ summary }: { summary: AcademicSummary }) {
  return <dl className="academic-semester-totals">
    <div><dt>GPA-bearing credits</dt><dd>{summary.calculation.credits ?? '—'}</dd></div>
    <div><dt>Pending credits</dt><dd>{summary.pendingCredits ?? '—'}</dd></div>
    <div><dt>Recorded courses</dt><dd>{summary.recordedCourses ?? '—'}</dd></div>
  </dl>;
}
