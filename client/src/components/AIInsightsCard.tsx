import type { Tracker } from '../types';
import { targetNote } from '../lib/advice';
import { VerdictPill } from './VerdictPill';
import { LinkedText } from './SafeLink';

interface Props {
  tracker: Tracker;
}

/** Is it a good price, and why. Nothing when there is no advice to give. */
export function AIInsightsCard({ tracker }: Props) {
  if (!tracker.ai_verdict_tier) return null;
  const note = targetNote(tracker);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <VerdictPill tier={tracker.ai_verdict_tier} reasonKey={tracker.ai_verdict_reason_key} size="md" />
        <p className="text-sm font-medium text-text break-words">
          {tracker.ai_verdict_reason}
          {note && <span className="text-success"> {note}</span>}
        </p>
      </div>

      {tracker.ai_summary && (
        <p className="text-sm italic text-text-muted break-words mt-2">
          <LinkedText text={tracker.ai_summary} />
        </p>
      )}
    </div>
  );
}
