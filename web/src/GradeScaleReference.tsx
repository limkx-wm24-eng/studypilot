import { GRADE_SCALE, LETTER_GRADES, SCALE_NAME } from './gradeScale';

export default function GradeScaleReference() {
  return <details className="academic-scale">
    <summary><span>{SCALE_NAME}</span><span className="mut">View grade-point reference</span></summary>
    <div className="academic-scale-content">
      <table>
        <caption>Grade points used for academic planning</caption>
        <thead><tr><th scope="col">Grade</th><th scope="col">Points</th><th scope="col">Credit treatment</th></tr></thead>
        <tbody>{LETTER_GRADES.map(grade => <tr key={grade}><th scope="row">{grade}</th><td>{GRADE_SCALE[grade].toFixed(4)}</td><td>{grade === 'F' ? 'Failed; credits count' : 'GPA-bearing'}</td></tr>)}<tr><th scope="row">Not yet</th><td>—</td><td>Ungraded; excluded</td></tr></tbody>
      </table>
      <p className="hint">F contributes zero points and its credits count. Pending grades do not count toward GPA or CGPA. Actual university regulations may differ; these are planning estimates, not official transcripts.</p>
    </div>
  </details>;
}
