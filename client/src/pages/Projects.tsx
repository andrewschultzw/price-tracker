import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { HttpError } from '../api';
import type { Project, ProjectDetail } from '../types';
import { listProjects, getProject, createProject } from '../api';
import { ProjectListCard } from '../components/ProjectListCard';
import { LoadFailed } from '../components/LoadFailed';
import { errorText } from '../lib/error-text';

type StatusFilter = 'active' | 'archived';

export default function ProjectsPage() {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active');
  // Null until they have loaded.
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The projects whose items didn't load: named in a note, not shown as empty.
  const [failed, setFailed] = useState<{ names: string[]; reason: string } | null>(null);
  const [details, setDetails] = useState<Map<number, ProjectDetail>>(new Map());
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState('');
  const [newTarget, setNewTarget] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Only the newest load may answer: the filter may have changed meanwhile.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const list = await listProjects(statusFilter);
      // Fetch details for each project to render members + last alert.
      // For small N this is fine — 3-5 projects per user typical.
      const answers = await Promise.allSettled(list.map(p => getProject(p.id)));
      if (mine !== latest.current) return;
      // On its way to the sign-in page: stay as it is.
      if (answers.some(a => a.status === 'rejected' && errorText(a.reason) === null)) return;
      const loaded = new Map<number, ProjectDetail>();
      const names: string[] = [];
      let reason: string | null = null;
      answers.forEach((answer, i) => {
        if (answer.status === 'fulfilled') loaded.set(list[i].id, answer.value);
        // Deleted since the list was read: it just isn't there any more.
        else if ((answer.reason as HttpError).status !== 404) {
          names.push(list[i].name);
          reason ??= errorText(answer.reason);
        }
      });
      setProjects(list.filter(p => loaded.has(p.id)));
      setDetails(loaded);
      setFailed(reason === null ? null : { names, reason });
      setLoadError(null);
    } catch (e) {
      if (mine === latest.current) setLoadError(errorText(e));
    }
  }, [statusFilter]);

  useEffect(() => {
    load();
    return () => { latest.current++; };
  }, [load]);

  function showStatus(s: StatusFilter) {
    if (s === statusFilter) return;
    setProjects(null);
    setLoadError(null);
    setFailed(null);
    setStatusFilter(s);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      const target = Number(newTarget);
      if (!newName.trim() || !Number.isFinite(target) || target <= 0) {
        setError('Enter a name, and a target above 0.');
        return;
      }
      setSaving(true);
      const project = await createProject({ name: newName.trim(), target_total: target });
      // A new project is active: show it there.
      if (statusFilter === 'active') {
        setProjects(prev => prev && [project, ...prev]);
        // Read again: a load already under way doesn't know the new one.
        load();
      } else showStatus('active');
      setNewName('');
      setNewTarget('');
      setCreating(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="max-w-4xl mx-auto p-4">
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-2xl font-bold">Projects</h1>
        <button
          onClick={() => setCreating(c => !c)}
          className="px-3 py-1.5 rounded bg-primary text-white text-sm font-medium hover:opacity-90"
        >
          {creating ? 'Cancel' : '+ New Project'}
        </button>
      </div>

      <div className="flex gap-2 mb-4">
        {(['active', 'archived'] as const).map(s => (
          <button
            key={s}
            onClick={() => showStatus(s)}
            // The new project goes on the list that was showing when it was sent.
            disabled={saving}
            className={`px-3 py-1 rounded text-sm disabled:opacity-50 ${statusFilter === s ? 'bg-primary text-white' : 'bg-surface border border-border'}`}
          >
            {s.charAt(0).toUpperCase() + s.slice(1)}
          </button>
        ))}
      </div>

      {creating && (
        <form onSubmit={handleCreate} className="bg-surface border border-border rounded-lg p-4 mb-4 space-y-3">
          <input
            autoFocus
            placeholder="Project name (e.g., NAS Build)"
            value={newName}
            onChange={e => setNewName(e.target.value)}
            className="w-full bg-bg border border-border rounded px-3 py-2"
          />
          <input
            type="number" step="0.01" min="0.01"
            placeholder="Target total (in your items' currency)"
            value={newTarget}
            onChange={e => setNewTarget(e.target.value)}
            className="w-full bg-bg border border-border rounded px-3 py-2"
          />
          <button type="submit" disabled={saving} className="px-4 py-2 rounded bg-primary text-white font-medium disabled:opacity-50">Create</button>
        </form>
      )}

      {error && <div role="alert" className="text-danger text-sm mb-4">{error}</div>}

      {loadError && projects !== null && (
        <div className="mb-4"><LoadFailed compact what="all your projects" reason={loadError} onRetry={load} /></div>
      )}
      {failed && (
        <div className="mb-4"><LoadFailed compact what={failed.names.join(', ')} reason={failed.reason} onRetry={load} /></div>
      )}
      {loadError && projects === null ? (
        <LoadFailed what="your projects" reason={loadError} onRetry={load} />
      ) : projects === null ? (
        <div className="text-center py-12 text-text-muted">Loading...</div>
      ) : projects.length === 0 && failed ? null : projects.length === 0 ? (
        <div className="text-center py-12 text-text-muted">
          No {statusFilter} projects.{' '}
          <Link to="/" className="text-primary underline">Browse your items</Link> to add to a project.
        </div>
      ) : (
        <div className="space-y-3">
          {projects.map(p => {
            const detail = details.get(p.id);
            const lastAlert = detail?.recent_notifications[0]?.sent_at ?? null;
            return (
              <ProjectListCard
                key={p.id}
                project={p}
                members={detail?.members ?? []}
                lastAlertAt={lastAlert}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
