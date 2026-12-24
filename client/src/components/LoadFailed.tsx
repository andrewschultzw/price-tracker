import { useState } from 'react';
import { RefreshCw } from 'lucide-react';

interface Props {
  /** What didn't load, to follow "Couldn't load": "your trackers". */
  what: string;
  /** Why, in plain words (lib/error-text.ts errorText). */
  reason?: string | null;
  onRetry: () => unknown;
  /** One line, for a card or above a page that is still showing older data. */
  compact?: boolean;
}

/**
 * Shown in place of data that failed to load, so a failure never looks like
 * "there is nothing here".
 */
export function LoadFailed({ what, reason, onRetry, compact = false }: Props) {
  const [retrying, setRetrying] = useState(false);

  const retry = async () => {
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  const button = (
    <button
      type="button"
      onClick={retry}
      disabled={retrying}
      className={`flex items-center gap-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 flex-shrink-0 ${
        compact
          ? 'px-3 py-1.5 border border-border text-text hover:bg-surface-hover'
          : 'px-4 py-2 bg-primary hover:bg-primary-dark text-white'
      }`}
    >
      <RefreshCw className={`w-4 h-4 ${retrying ? 'animate-spin' : ''}`} />
      Try again
    </button>
  );

  if (compact) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 bg-danger/10 rounded-lg px-3 py-2">
        <p role="alert" className="text-sm text-danger min-w-0 break-words">
          Couldn't load {what}.{reason ? ` ${reason}` : ''}
        </p>
        {button}
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center justify-center gap-3 min-h-64 text-center px-4 py-8">
      <div role="alert" className="flex flex-col gap-2">
        <p className="text-text font-medium">Couldn't load {what}.</p>
        {reason && <p className="text-sm text-text-muted">{reason}</p>}
      </div>
      {button}
    </div>
  );
}
