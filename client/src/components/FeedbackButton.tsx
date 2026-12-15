import { lazy, Suspense, useState } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

// The form only loads when someone opens it.
const FeedbackModal = lazy(() => import('./FeedbackModal'));

/** A floating "Feedback" button, for signed-in users only. */
export default function FeedbackButton() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  if (!user) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed bottom-4 right-4 z-40 flex items-center gap-2 px-4 py-2 rounded-full bg-primary hover:bg-primary-dark text-white text-sm font-medium shadow-lg transition-colors"
      >
        <MessageSquarePlus className="w-4 h-4" />
        Feedback
      </button>
      {open && (
        <Suspense fallback={null}>
          <FeedbackModal onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
