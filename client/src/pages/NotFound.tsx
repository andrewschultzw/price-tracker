import { Link } from 'react-router-dom';
import useTitle from '../useTitle';

/** Any address the app has no page for, signed in or not. */
export default function NotFound() {
  useTitle('Page not found');
  return (
    <div className="flex flex-col items-center justify-center gap-3 min-h-64 text-center px-4 py-8">
      <h1 className="text-2xl font-bold text-text">Page not found</h1>
      <p className="text-text-muted">There is no page at this address.</p>
      <Link to="/" className="text-primary hover:underline">Go to the home page</Link>
    </div>
  );
}
