import { useEffect, useState, useCallback } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import type { ProjectDetail } from '../types';
import { getProject, updateProject, deleteProject, type HttpError } from '../api';
import { BasketTotalCard } from '../components/BasketTotalCard';
import { BasketMembersTable } from '../components/BasketMembersTable';
import { AddTrackerModal } from '../components/AddTrackerModal';
import { RecentAlertsSection } from '../components/RecentAlertsSection';
import { basketCurrency, formatBasketMoney } from '../lib/basket';
import { LoadFailed } from '../components/LoadFailed';
import { errorText } from '../lib/error-text';

export default function ProjectDetailPage() {
  const { id: idParam } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const id = Number(idParam);
  const [data, setData] = useState<ProjectDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [editingTarget, setEditingTarget] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [targetInput, setTargetInput] = useState('');
  const [showAddModal, setShowAddModal] = useState(false);

  // State is set only once the project arrives (or fails), never as the
  // load starts.
  const reload = useCallback(() => getProject(id).then(
    d => {
      setData(d);
      setNameInput(d.project.name);
      setTargetInput(String(d.project.target_total));
      setLoadError(null);
    },
    e => {
      if ((e as HttpError).status === 404) setMissing(true);
      else setLoadError(errorText(e));
    },
  ), [id]);

  useEffect(() => { reload(); }, [reload]);

  /** Save a change and show the result; a failure says what wasn't done. */
  async function save(what: string, change: Parameters<typeof updateProject>[1]) {
    setActionError(null);
    try {
      await updateProject(id, change);
      await reload();
    } catch (e) {
      const reason = errorText(e);
      if (reason) setActionError(`Couldn't ${what}. ${reason}`);
    }
  }

  async function saveName() {
    if (!data) return;
    setEditingName(false);
    if (nameInput.trim() === data.project.name) return;
    await save('rename this project', { name: nameInput.trim() });
  }

  async function saveTarget() {
    if (!data) return;
    setEditingTarget(false);
    const t = Number(targetInput);
    if (t === data.project.target_total) return;
    if (!Number.isFinite(t) || t <= 0) {
      setTargetInput(String(data.project.target_total));
      setActionError("Couldn't change the target. The target must be more than 0.");
      return;
    }
    await save('change the target', { target_total: t });
  }

  async function toggleArchive() {
    if (!data) return;
    const next = data.project.status === 'active' ? 'archived' : 'active';
    await save(next === 'archived' ? 'archive this project' : 'unarchive this project', { status: next });
  }

  async function handleDelete() {
    if (!confirm('Delete this project? This cannot be undone.')) return;
    setActionError(null);
    try {
      await deleteProject(id);
      navigate('/projects');
    } catch (e) {
      const reason = errorText(e);
      if (reason) setActionError(`Couldn't delete this project. ${reason}`);
    }
  }

  if (missing) {
    return (
      <div className="p-4 text-center text-text-muted">
        <p className="mb-3">This project isn't here any more. It may have been deleted.</p>
        <Link to="/projects" className="text-primary underline">Back to Projects</Link>
      </div>
    );
  }
  if (!data) {
    return loadError
      ? <LoadFailed what="this project" reason={loadError} onRetry={reload} />
      : <div className="p-4 text-text-muted">Loading…</div>;
  }

  const memberIds = new Set(data.members.map(m => m.tracker_id));

  return (
    <div className="max-w-4xl mx-auto p-4">
      <Link to="/projects" className="inline-flex items-center gap-1.5 text-text-muted hover:text-text text-sm mb-4">
        <ArrowLeft className="w-4 h-4" /> Projects
      </Link>

      {loadError && (
        <div className="mb-4">
          <LoadFailed compact what="the latest, so this may be out of date" reason={loadError} onRetry={reload} />
        </div>
      )}
      {actionError && (
        <p role="alert" className="mb-4 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{actionError}</p>
      )}

      <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
        <div className="flex items-start justify-between gap-2 mb-2">
          <div className="min-w-0 flex-1">
            {editingName ? (
              <input
                autoFocus
                value={nameInput}
                onChange={e => setNameInput(e.target.value)}
                onBlur={saveName}
                onKeyDown={e => { if (e.key === 'Enter') saveName(); }}
                className="bg-bg border border-border rounded px-3 py-1.5 text-xl font-bold w-full"
              />
            ) : (
              <h1 className="text-xl sm:text-2xl font-bold cursor-pointer" onClick={() => setEditingName(true)}>
                {data.project.name}
              </h1>
            )}
            <div className="text-sm text-text-muted mt-1">
              Target:{' '}
              {editingTarget ? (
                <input
                  autoFocus
                  type="number" step="0.01" min="0.01"
                  value={targetInput}
                  onChange={e => setTargetInput(e.target.value)}
                  onBlur={saveTarget}
                  onKeyDown={e => { if (e.key === 'Enter') saveTarget(); }}
                  className="bg-bg border border-border rounded px-2 py-0.5 text-sm w-24"
                />
              ) : (
                <span className="cursor-pointer" onClick={() => setEditingTarget(true)}>
                  {formatBasketMoney(data.project.target_total, basketCurrency(data.members))}
                </span>
              )}
            </div>
          </div>
          <div className="flex gap-2 flex-shrink-0">
            <button onClick={toggleArchive} className="px-2 py-1 text-sm border border-border rounded">
              {data.project.status === 'active' ? 'Archive' : 'Unarchive'}
            </button>
            <button onClick={handleDelete} className="px-2 py-1 text-sm border border-border text-danger rounded">
              Delete
            </button>
          </div>
        </div>
      </div>

      <BasketTotalCard project={data.project} members={data.members} />

      <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mb-6">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-semibold">Items ({data.members.length})</h2>
          <button
            onClick={() => setShowAddModal(true)}
            className="px-3 py-1.5 rounded bg-primary text-white text-sm font-medium"
          >
            + Add Tracker
          </button>
        </div>
        <BasketMembersTable projectId={id} members={data.members} onChange={reload} />
      </div>

      <div className="bg-surface border border-border rounded-xl p-4 sm:p-6">
        <h2 className="font-semibold mb-3">Recent alerts</h2>
        <RecentAlertsSection notifications={data.recent_notifications} currency={basketCurrency(data.members)} />
      </div>

      {showAddModal && (
        <AddTrackerModal
          projectId={id}
          excludeIds={memberIds}
          onClose={() => setShowAddModal(false)}
          onAdded={reload}
        />
      )}
    </div>
  );
}
