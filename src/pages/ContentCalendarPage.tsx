import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import type {
  AccountGroup,
  AiAgentSummary,
  CalendarEvent,
  ContentBatch,
  ContentProject,
  PageId,
  ScheduleConflict,
  SmartSlotSuggestion,
  SocialAccount,
} from '../types';

interface Props {
  timezone: string;
  onNavigate?: (page: PageId) => void;
}

type CalendarViewMode = 'month' | 'week' | 'day' | 'list';

const DAY_NAMES = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

function toDateKey(d: Date, tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value || '2026';
    const m = parts.find((p) => p.type === 'month')?.value || '01';
    const day = parts.find((p) => p.type === 'day')?.value || '01';
    return `${y}-${m}-${day}`;
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

function toTimeLabel(iso: string, tz: string): string {
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
}

function toDatetimeLocalValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function statusTone(status: string): string {
  const s = status.toLowerCase();
  if (s.includes('publish') && !s.includes('un') && !s.includes('partial')) {
    return 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300';
  }
  if (s.includes('fail')) {
    return 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300';
  }
  if (s.includes('partial')) {
    return 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-700 dark:text-amber-300';
  }
  return 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800 text-zinc-800 dark:text-zinc-200';
}

export function ContentCalendarPage({ timezone, onNavigate }: Props) {
  const [viewMode, setViewMode] = useState<CalendarViewMode>('month');
  const [anchorDate, setAnchorDate] = useState<Date>(() => new Date());
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [calendarTz, setCalendarTz] = useState<string>(timezone || 'Asia/Jakarta');
  const [conflictCount, setConflictCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Reference lists for all 7 filters
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [projects, setProjects] = useState<ContentProject[]>([]);
  const [batches, setBatches] = useState<ContentBatch[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);

  // 7 Filters
  const [agentId, setAgentId] = useState('all');
  const [projectId, setProjectId] = useState('all');
  const [batchId, setBatchId] = useState('all');
  const [platform, setPlatform] = useState('all');
  const [accountId, setAccountId] = useState('all');
  const [accountGroupId, setAccountGroupId] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  // Event Preview & Reschedule modal
  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null);
  const [rescheduleInput, setRescheduleInput] = useState('');
  const [rescheduleConflicts, setRescheduleConflicts] = useState<ScheduleConflict[]>([]);
  const [savingReschedule, setSavingReschedule] = useState(false);

  // Rule-based Smart Slots panel
  const [smartSlots, setSmartSlots] = useState<SmartSlotSuggestion[]>([]);
  const [smartDisclaimer, setSmartDisclaimer] = useState<string>('');
  const [loadingSlots, setLoadingSlots] = useState(false);

  // Drag & drop state
  const [draggingEvent, setDraggingEvent] = useState<CalendarEvent | null>(null);

  const rangeBounds = useMemo(() => {
    const base = new Date(anchorDate);
    if (viewMode === 'month') {
      const start = new Date(base.getFullYear(), base.getMonth(), 1);
      start.setDate(start.getDate() - start.getDay());
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 42);
      return { start, end };
    }
    if (viewMode === 'week') {
      const start = new Date(base);
      start.setDate(base.getDate() - base.getDay());
      start.setHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 7);
      return { start, end };
    }
    if (viewMode === 'day') {
      const start = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0);
      const end = new Date(start);
      end.setDate(end.getDate() + 1);
      return { start, end };
    }
    // List: 30 days window
    const start = new Date(base.getFullYear(), base.getMonth(), base.getDate() - 3, 0, 0, 0, 0);
    const end = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 30, 23, 59, 59, 999);
    return { start, end };
  }, [anchorDate, viewMode]);

  useEffect(() => {
    Promise.all([
      apiRequest<{ agents?: AiAgentSummary[] }>('/api/agents').catch(() => ({ agents: [] })),
      apiRequest<{ projects?: ContentProject[] }>('/api/projects').catch(() => ({ projects: [] })),
      apiRequest<{ batches?: ContentBatch[] }>('/api/batches').catch(() => ({ batches: [] })),
      apiRequest<{ accounts?: SocialAccount[]; groups?: AccountGroup[] }>('/api/accounts').catch(() => ({
        accounts: [],
        groups: [],
      })),
    ]).then(([agRes, projRes, batchRes, accRes]) => {
      setAgents(agRes.agents || []);
      setProjects(projRes.projects || []);
      setBatches(batchRes.batches || []);
      setAccounts(accRes.accounts || []);
      setGroups(accRes.groups || []);
    });
  }, []);

  const loadCalendar = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        from: rangeBounds.start.toISOString(),
        to: rangeBounds.end.toISOString(),
      });
      if (agentId !== 'all') qs.set('agentId', agentId);
      if (projectId !== 'all') qs.set('projectId', projectId);
      if (batchId !== 'all') qs.set('batchId', batchId);
      if (platform !== 'all') qs.set('platform', platform);
      if (accountId !== 'all') qs.set('accountId', accountId);
      if (accountGroupId !== 'all') qs.set('accountGroupId', accountGroupId);
      if (statusFilter !== 'all') qs.set('status', statusFilter);

      const res = await apiRequest<{
        timezone: string;
        events: CalendarEvent[];
        conflictCount: number;
      }>(`/api/calendar?${qs.toString()}`);
      setEvents(res.events || []);
      setCalendarTz(res.timezone || timezone || 'Asia/Jakarta');
      setConflictCount(res.conflictCount || 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat kalender konten.');
    } finally {
      setLoading(false);
    }
  }, [
    rangeBounds,
    agentId,
    projectId,
    batchId,
    platform,
    accountId,
    accountGroupId,
    statusFilter,
    timezone,
  ]);

  useEffect(() => {
    void loadCalendar();
  }, [loadCalendar]);

  const loadSmartSlots = async (targetAccountIds: string[] = []) => {
    setLoadingSlots(true);
    try {
      const res = await apiRequest<{ slots: SmartSlotSuggestion[]; disclaimer: string }>(
        '/api/calendar/smart-slots',
        {
          method: 'POST',
          body: JSON.stringify({
            accountIds: targetAccountIds.length > 0 ? targetAccountIds : accountId !== 'all' ? [accountId] : [],
            count: 5,
            minGapMinutes: 60,
          }),
        }
      );
      setSmartSlots(res.slots || []);
      setSmartDisclaimer(res.disclaimer || '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat saran slot kosong.');
    } finally {
      setLoadingSlots(false);
    }
  };

  const openEventModal = (ev: CalendarEvent) => {
    setSelectedEvent(ev);
    setRescheduleInput(toDatetimeLocalValue(ev.scheduledAt));
    setRescheduleConflicts([]);
  };

  const checkConflictsForModal = async (iso: string, ev: CalendarEvent) => {
    if (!ev.accountId) return;
    try {
      const res = await apiRequest<{ conflicts: ScheduleConflict[] }>('/api/calendar/conflicts', {
        method: 'POST',
        body: JSON.stringify({
          accountIds: [ev.accountId],
          scheduledAt: iso,
          excludeJobId: ev.jobId || undefined,
          excludeContentItemId: ev.contentItemId || undefined,
        }),
      });
      setRescheduleConflicts(res.conflicts || []);
    } catch {
      // ignore non-fatal preview check
    }
  };

  const handleSaveReschedule = async (targetEvent: CalendarEvent, newIso: string) => {
    if (!targetEvent.jobId) {
      setError('Hanya jadwal publikasi (publish job) aktif yang dapat dijadwalkan ulang langsung dari kalender.');
      return;
    }
    setSavingReschedule(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; conflicts?: ScheduleConflict[] }>('/api/calendar/reschedule', {
        method: 'POST',
        body: JSON.stringify({ jobId: targetEvent.jobId, scheduledFor: newIso }),
      });
      const warn =
        res.conflicts && res.conflicts.length > 0
          ? ` (Perhatian: terdeteksi ${res.conflicts.length} jadwal berdekatan dalam ±30 menit)`
          : '';
      setNotice(`Jadwal "${targetEvent.title}" berhasil dipindahkan ke ${formatDateId(newIso, calendarTz)}.${warn}`);
      setSelectedEvent(null);
      await loadCalendar();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menjadwalkan ulang.');
    } finally {
      setSavingReschedule(false);
    }
  };

  const handleDropOnDay = async (targetDayKey: string) => {
    if (!draggingEvent || !draggingEvent.jobId) {
      setDraggingEvent(null);
      return;
    }
    const orig = new Date(draggingEvent.scheduledAt);
    const [y, m, d] = targetDayKey.split('-').map(Number);
    const nextDate = new Date(orig);
    nextDate.setFullYear(y, m - 1, d);
    if (nextDate.getTime() <= Date.now()) {
      setError('Tidak dapat memindahkan jadwal ke waktu yang sudah berlalu.');
      setDraggingEvent(null);
      return;
    }
    const ev = draggingEvent;
    setDraggingEvent(null);
    await handleSaveReschedule(ev, nextDate.toISOString());
  };

  const shiftAnchor = (dir: -1 | 1) => {
    setAnchorDate((prev) => {
      const d = new Date(prev);
      if (viewMode === 'month') d.setMonth(d.getMonth() + dir);
      else if (viewMode === 'week') d.setDate(d.getDate() + dir * 7);
      else d.setDate(d.getDate() + dir);
      return d;
    });
  };

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const ev of events) {
      const key = toDateKey(new Date(ev.scheduledAt), calendarTz);
      const list = map.get(key) || [];
      list.push(ev);
      map.set(key, list);
    }
    return map;
  }, [events, calendarTz]);

  const calendarDays = useMemo(() => {
    const days: Date[] = [];
    const total = viewMode === 'month' ? 42 : viewMode === 'week' ? 7 : 1;
    for (let i = 0; i < total; i++) {
      const d = new Date(rangeBounds.start);
      d.setDate(rangeBounds.start.getDate() + i);
      days.push(d);
    }
    return days;
  }, [rangeBounds, viewMode]);

  const headerTitle = useMemo(() => {
    if (viewMode === 'month') {
      return new Intl.DateTimeFormat('id-ID', { month: 'long', year: 'numeric' }).format(anchorDate);
    }
    if (viewMode === 'week') {
      return `Minggu ${formatDateId(rangeBounds.start.toISOString(), calendarTz).split(',')[0]}`;
    }
    if (viewMode === 'day') {
      return new Intl.DateTimeFormat('id-ID', { dateStyle: 'full', timeZone: calendarTz }).format(anchorDate);
    }
    return 'Daftar Jadwal 30 Hari';
  }, [anchorDate, viewMode, rangeBounds, calendarTz]);

  const applyPreset = (preset: '1h' | '3h' | 'tmrw9' | '1d') => {
    if (!selectedEvent) return;
    const now = Date.now();
    let target: Date;
    if (preset === '1h') target = new Date(now + 60 * 60 * 1000);
    else if (preset === '3h') target = new Date(now + 3 * 60 * 60 * 1000);
    else if (preset === '1d') target = new Date(now + 24 * 60 * 60 * 1000);
    else {
      target = new Date(now + 24 * 60 * 60 * 1000);
      target.setHours(9, 0, 0, 0);
    }
    setRescheduleInput(toDatetimeLocalValue(target.toISOString()));
    void checkConflictsForModal(target.toISOString(), selectedEvent);
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
            Kalender Konten
          </h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            Zona waktu aktif: <strong className="text-zinc-700 dark:text-zinc-200">{calendarTz}</strong> · Deteksi konflik otomatis ±30 menit · Seret kartu terjadwal untuk memindahkan tanggal.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadSmartSlots()}
            disabled={loadingSlots}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <Sparkles className="w-3.5 h-3.5 text-yellow-500" />
            {loadingSlots ? 'Mencari Slot...' : 'Saran Slot Bebas Konflik'}
          </button>
          <button
            type="button"
            onClick={() => void loadCalendar()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Segarkan
          </button>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('pipeline')}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
            >
              Pipeline Konten
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}><X className="w-4 h-4" /></button>
        </div>
      )}

      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)}><X className="w-4 h-4" /></button>
        </div>
      )}

      {/* Rule-Based Smart Slots Panel */}
      {smartSlots.length > 0 && (
        <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-bold text-zinc-900 dark:text-zinc-100">
                Saran Slot Kosong Bebas Konflik
              </h2>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                {smartDisclaimer || 'Dihitung berdasarkan jadwal aktif dan jarak aman bebas konflik (bukan analitik performa audiens).'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSmartSlots([])}
              className="p-1 text-zinc-400 hover:text-zinc-600"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
            {smartSlots.map((slot) => (
              <div
                key={slot.scheduledAt}
                className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs"
              >
                <div className="font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                  {slot.localLabel}
                </div>
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">{slot.reason}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 7-Filter Bar */}
      <div className="p-3.5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
        <select
          value={agentId}
          onChange={(e) => setAgentId(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
        >
          <option value="all">Semua AI Agent</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </select>

        <select
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
        >
          <option value="all">Semua Proyek</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>

        <select
          value={batchId}
          onChange={(e) => setBatchId(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
        >
          <option value="all">Semua Batch</option>
          {batches.map((b) => (
            <option key={b.id} value={b.id}>{b.name}</option>
          ))}
        </select>

        <select
          value={platform}
          onChange={(e) => setPlatform(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
        >
          <option value="all">Semua Platform</option>
          <option value="youtube">YouTube</option>
          <option value="tiktok">TikTok</option>
          <option value="instagram">Instagram</option>
          <option value="facebook">Facebook</option>
        </select>

        <select
          value={accountId}
          onChange={(e) => setAccountId(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
        >
          <option value="all">Semua Akun</option>
          {accounts.map((acc) => (
            <option key={acc.id} value={acc.id}>{acc.display_name} ({acc.platform})</option>
          ))}
        </select>

        <select
          value={accountGroupId}
          onChange={(e) => setAccountGroupId(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
        >
          <option value="all">Semua Grup Akun</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </select>

        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
        >
          <option value="all">Semua Status</option>
          <option value="Scheduled">Scheduled</option>
          <option value="Queued">Queued</option>
          <option value="Published">Published</option>
          <option value="Failed">Failed</option>
        </select>
      </div>

      {/* View Switcher & Date Nav */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => shiftAnchor(-1)}
            className="p-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <ChevronLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setAnchorDate(new Date())}
            className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            Hari Ini
          </button>
          <button
            type="button"
            onClick={() => shiftAnchor(1)}
            className="p-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <ChevronRight className="w-4 h-4" />
          </button>
          <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-100 ml-2 capitalize">
            {headerTitle}
          </h2>
          {conflictCount > 0 && (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-600 dark:text-amber-400 ml-2">
              <AlertTriangle className="w-3.5 h-3.5" /> {conflictCount} konflik jadwal
            </span>
          )}
        </div>

        <div className="inline-flex rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-0.5 text-xs">
          {(
            [
              { id: 'month', label: 'Bulanan' },
              { id: 'week', label: 'Mingguan' },
              { id: 'day', label: 'Harian' },
              { id: 'list', label: 'Daftar' },
            ] as const
          ).map((v) => (
            <button
              key={v.id}
              type="button"
              onClick={() => setViewMode(v.id)}
              className={`px-3 py-1 rounded-md font-medium transition-colors ${
                viewMode === v.id
                  ? 'bg-zinc-900 text-white dark:bg-yellow-400 dark:text-zinc-950'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
              }`}
            >
              {v.label}
            </button>
          ))}
        </div>
      </div>

      {/* Calendar Body */}
      {viewMode === 'list' ? (
        <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          {events.length === 0 ? (
            <div className="p-10 text-center text-xs text-zinc-500">
              Tidak ada jadwal konten dalam rentang waktu dan filter ini.
            </div>
          ) : (
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {events.map((ev) => (
                <div
                  key={ev.id}
                  onClick={() => openEventModal(ev)}
                  className="p-3.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/40 cursor-pointer flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-mono font-semibold tabular-nums text-zinc-700 dark:text-zinc-300">
                        {formatDateId(ev.scheduledAt, calendarTz)}
                      </span>
                      <span className="text-[11px] uppercase font-semibold text-zinc-500">
                        {ev.platform}
                      </span>
                      {ev.hasConflict && (
                        <span className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 inline-flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3" /> Konflik
                        </span>
                      )}
                    </div>
                    <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate mt-0.5">
                      {ev.title}
                    </div>
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      {ev.accountName || 'Akun belum ditentukan'}
                      {ev.agentName ? ` · ${ev.agentName}` : ''}
                      {ev.projectName ? ` · Proyek: ${ev.projectName}` : ''}
                      {ev.batchName ? ` · Batch: ${ev.batchName}` : ''}
                    </div>
                  </div>
                  <div className="text-xs font-semibold text-zinc-600 dark:text-zinc-300 shrink-0">
                    {ev.status}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          {viewMode !== 'day' && (
            <div className="grid grid-cols-7 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
              {DAY_NAMES.map((d) => (
                <div key={d} className="py-2 px-3 text-center">
                  {d}
                </div>
              ))}
            </div>
          )}

          <div
            className={`grid ${
              viewMode === 'day' ? 'grid-cols-1' : 'grid-cols-7'
            } divide-x divide-y divide-zinc-100 dark:divide-zinc-800`}
          >
            {calendarDays.map((day) => {
              const dayKey = toDateKey(day, calendarTz);
              const todayKey = toDateKey(new Date(), calendarTz);
              const isToday = dayKey === todayKey;
              const isCurrentMonth = day.getMonth() === anchorDate.getMonth();
              const dayEvents = eventsByDay.get(dayKey) || [];

              return (
                <div
                  key={dayKey}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => void handleDropOnDay(dayKey)}
                  className={`p-2 ${viewMode === 'day' ? 'min-h-[340px]' : 'min-h-[120px]'} ${
                    viewMode === 'month' && !isCurrentMonth
                      ? 'bg-zinc-50/70 dark:bg-zinc-950/60 text-zinc-400'
                      : 'bg-white dark:bg-zinc-900'
                  }`}
                >
                  <div className="flex items-center justify-between mb-1.5">
                    <span
                      className={`text-xs font-semibold tabular-nums ${
                        isToday
                          ? 'px-1.5 py-0.5 rounded bg-yellow-400 text-zinc-950'
                          : 'text-zinc-600 dark:text-zinc-400'
                      }`}
                    >
                      {day.getDate()}
                    </span>
                    {dayEvents.length > 0 && (
                      <span className="text-[10px] text-zinc-400 tabular-nums">{dayEvents.length}</span>
                    )}
                  </div>

                  <div className="space-y-1">
                    {dayEvents.slice(0, viewMode === 'month' ? 4 : 20).map((ev) => (
                      <div
                        key={ev.id}
                        draggable={Boolean(ev.jobId)}
                        onDragStart={() => setDraggingEvent(ev)}
                        onClick={() => openEventModal(ev)}
                        className={`p-1.5 rounded-md border text-[11px] cursor-pointer transition-opacity hover:opacity-90 ${statusTone(
                          ev.status
                        )}`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-mono font-semibold tabular-nums">
                            {toTimeLabel(ev.scheduledAt, calendarTz)}
                          </span>
                          <span className="uppercase text-[10px] font-semibold opacity-75">
                            {ev.platform.slice(0, 2)}
                          </span>
                        </div>
                        <div className="font-medium truncate mt-0.5">{ev.title}</div>
                        {ev.hasConflict && (
                          <div className="text-[10px] text-amber-600 dark:text-amber-400 font-semibold mt-0.5">
                            ⚠ Konflik
                          </div>
                        )}
                      </div>
                    ))}
                    {viewMode === 'month' && dayEvents.length > 4 && (
                      <button
                        type="button"
                        onClick={() => {
                          setAnchorDate(day);
                          setViewMode('day');
                        }}
                        className="text-[10px] font-semibold text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200"
                      >
                        +{dayEvents.length - 4} lainnya
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Event Preview & Reschedule Modal */}
      {selectedEvent && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
          onClick={() => setSelectedEvent(null)}
        >
          <div
            className="w-full max-w-lg rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-zinc-200 dark:border-zinc-800 pb-3">
              <div>
                <div className="text-[11px] uppercase font-semibold text-zinc-500 flex items-center gap-2">
                  <CalendarIcon className="w-3.5 h-3.5 text-yellow-500" />
                  {selectedEvent.platform} · {selectedEvent.status}
                </div>
                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100 mt-1">
                  {selectedEvent.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedEvent(null)}
                className="p-1 text-zinc-400 hover:text-zinc-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs text-zinc-600 dark:text-zinc-400 space-y-1.5">
              <div>
                <strong className="text-zinc-800 dark:text-zinc-200">Akun:</strong>{' '}
                {selectedEvent.accountName || '-'}
              </div>
              <div>
                <strong className="text-zinc-800 dark:text-zinc-200">Jadwal Saat Ini:</strong>{' '}
                {formatDateId(selectedEvent.scheduledAt, calendarTz)}
              </div>
              {selectedEvent.agentName && (
                <div>
                  <strong className="text-zinc-800 dark:text-zinc-200">AI Agent:</strong>{' '}
                  {selectedEvent.agentName}
                </div>
              )}
              {selectedEvent.projectName && (
                <div>
                  <strong className="text-zinc-800 dark:text-zinc-200">Proyek:</strong>{' '}
                  {selectedEvent.projectName}
                </div>
              )}
              {selectedEvent.caption && (
                <div className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 mt-2">
                  {selectedEvent.caption}
                </div>
              )}
              {selectedEvent.publishedUrl && (
                <a
                  href={selectedEvent.publishedUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-yellow-600 dark:text-yellow-400 font-semibold pt-1"
                >
                  Buka Tautan Publikasi <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
              {selectedEvent.errorMessage && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300">
                  {selectedEvent.errorMessage}
                </div>
              )}
            </div>

            {selectedEvent.jobId && ['Scheduled', 'Queued', 'Pending', 'Failed'].includes(selectedEvent.status) && (
              <div className="space-y-3 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-yellow-500" /> Jadwalkan Ulang
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {[
                    { id: '1h', label: '+1 Jam' },
                    { id: '3h', label: '+3 Jam' },
                    { id: 'tmrw9', label: 'Besok 09:00' },
                    { id: '1d', label: '+1 Hari' },
                  ].map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => applyPreset(p.id as '1h' | '3h' | 'tmrw9' | '1d')}
                      className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <input
                  type="datetime-local"
                  value={rescheduleInput}
                  onChange={(e) => {
                    setRescheduleInput(e.target.value);
                    const d = new Date(e.target.value);
                    if (!Number.isNaN(d.getTime())) {
                      void checkConflictsForModal(d.toISOString(), selectedEvent);
                    }
                  }}
                  className="w-full px-3 py-2 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                />

                {rescheduleConflicts.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-[11px] text-amber-800 dark:text-amber-300 space-y-1">
                    <div className="font-semibold flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5" /> Terdeteksi {rescheduleConflicts.length} jadwal berdekatan (±30 menit):
                    </div>
                    {rescheduleConflicts.map((c, idx) => (
                      <div key={idx}>
                        • {c.title} ({c.accountName}) — jarak {c.diffMinutes} menit
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedEvent(null)}
                    className="px-3 py-1.5 rounded-lg text-xs border border-zinc-200 dark:border-zinc-700"
                  >
                    Tutup
                  </button>
                  <button
                    type="button"
                    disabled={savingReschedule || !rescheduleInput}
                    onClick={() => {
                      const d = new Date(rescheduleInput);
                      if (!Number.isNaN(d.getTime())) {
                        void handleSaveReschedule(selectedEvent, d.toISOString());
                      }
                    }}
                    className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
                  >
                    {savingReschedule ? 'Menyimpan...' : 'Simpan Jadwal Baru'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
