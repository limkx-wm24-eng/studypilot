import { useId } from 'react';
import type { TargetResult } from './gradeCalc';
import { formatTarget, targetPositions } from './academicPresentation';

export default function CgpaRange({ result }: { result: TargetResult }) {
  const caption = useId();
  const positions = targetPositions(result);
  if (!positions || !('lowest' in result)) return null;
  return <figure className="cgpa-range" aria-labelledby={caption}>
    <figcaption id={caption}>Estimated final CGPA range</figcaption>
    <div className="cgpa-range-plot" role="img" aria-label={`Grade-point scale from 0 to 4. Lowest possible final CGPA approximately ${result.lowest.toFixed(4)}; highest approximately ${result.highest.toFixed(4)}. Minimum desired target ${formatTarget(result.target)}. Markers are illustrative; the result above determines target status.`}>
      <div className="cgpa-range-track" aria-hidden="true">
        <span className="cgpa-range-fill" style={{ left: `${positions.low}%`, width: `${positions.width}%` }} />
        <span className="cgpa-range-end" style={{ left: `${positions.low}%` }} />
        <span className="cgpa-range-end" style={{ left: `${positions.high}%` }} />
        <span className="cgpa-target-marker" style={{ left: `${positions.target}%` }} />
      </div>
      <div className="cgpa-range-axis" aria-hidden="true"><span>0.0000</span><span>4.0000</span></div>
    </div>
    <div className="cgpa-range-legend" aria-hidden="true"><span><i className="range-key" />Possible final range</span><span><i className="target-key" />Minimum desired target</span></div>
    <div className="cgpa-range-values"><p>Lowest possible final CGPA: approximately <b>{result.lowest.toFixed(4)}</b>.</p><p>Highest possible final CGPA: approximately <b>{result.highest.toFixed(4)}</b>.</p><p>Minimum desired target: <b>{formatTarget(result.target)}</b>.</p></div>
    <p className="hint cgpa-range-note">Bounds and marker positions are approximate. Rounded markers can overlap; their positions do not determine whether a target is met.</p>
  </figure>;
}
