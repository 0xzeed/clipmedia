import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CalendarClock,
  HardDrive,
  Plug,
  RefreshCw,
  UploadCloud,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from '../components/PlatformIcons';
import type { DashboardResponse, PageId } from '../types';

export function DashboardPage({
  onNavigate,
  timezone,
}: {
  onNavigate: (page: PageId) => void;
  timezone: string;
}) {
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<DashboardResponse>('/api/dashboard');
      setData({
        ...res,
        integrations: Array.isArray(res?.integrations) ? res.integrations : [],
        upcomingScheduled: Array.isArray(res?.upcomingScheduled) ? res.upcomingScheduled : [],
        recentActivity: Array.isArray(res?.recentActivity) ? res.recentActivity : [],
        infra: {
          ...res.infra,
          missingMandatoryVars: Array.isArray(res?.infra?.missingMandatoryVars)
            ? res.infra.missingMandatoryVars
            : [],
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat dasbor.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDashboard();
  }, []);

  if (loading && !data) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div
              key={idx}
              className="h-24 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
            />
          ))}
        </div>
        <div className="h-64 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="p-6 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3">
        <p className="text-sm text-red-600 dark:text-red-400">{error || 'Data dasbor tidak tersedia.'}</p>
        <button
          type="button"
          onClick={loadDashboard}
          className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        >
          Muat Ulang
        </button>
      </div>
    );
  }

  const metrics = [
    { label: 'Terjadwal', value: data.stats.scheduled, sub: 'Menunggu waktu publikasi' },
    { label: 'Diproses', value: data.stats.processing, sub: 'Mengunggah atau verifikasi' },
    { label: 'Terpublikasi', value: data.stats.published, sub: 'Dikonfirmasi platform' },
    { label: 'Gagal / Tindakan', value: data.stats.failed, sub: 'Memerlukan perhatian' },
    {
      label: 'Akun Terhubung',
      value: data.stats.connectedAccounts,
      sub: `Dari ${data.stats.totalAccounts} akun terdaftar`,
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Ringkasan Distribusi</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Statistik nyata dari antrean publikasi, akun media sosial, dan penyimpanan sementara.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={loadDashboard}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Segarkan</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('upload')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 transition-colors"
          >
            <UploadCloud className="w-3.5 h-3.5" />
            <span>Kelola Konten</span>
          </button>
        </div>
      </div>

      {data.infra.missingMandatoryVars.length > 0 && (
        <div className="p-4 rounded-xl bg-amber-50/70 dark:bg-yellow-950/20 border border-amber-200 dark:border-yellow-900/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-yellow-400 shrink-0 mt-0.5" />
            <div className="text-xs space-y-0.5">
              <p className="font-semibold text-zinc-900 dark:text-zinc-100">
                Infrastruktur Produksi Belum Lengkap ({data.infra.missingMandatoryVars.length} variabel belum diisi)
              </p>
              <p className="text-zinc-600 dark:text-zinc-400">
                {!data.infra.r2Configured ? 'Penyimpanan menggunakan mode preview lokal. ' : ''}
                {!data.infra.supabaseConfigured ? 'Database menggunakan penyimpanan SQLite lokal. ' : ''}
                Lihat status lengkap di halaman Pengaturan.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-300 dark:border-yellow-800 bg-white dark:bg-zinc-900 hover:bg-amber-50 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
          >
            Buka Pengaturan
          </button>
        </div>
      )}

      {/* Metric Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        {metrics.map((m) => (
          <div
            key={m.label}
            className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-1.5"
          >
            <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{m.label}</p>
            <p className="text-2xl font-bold font-mono-tabular">{m.value}</p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-500">{m.sub}</p>
          </div>
        ))}
      </div>

      {/* Platform & Agent / Storage Row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Status Integrasi Platform</h2>
            <button
              type="button"
              onClick={() => onNavigate('integrations')}
              className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-yellow-400 hover:underline"
            >
              <span>Kelola Integrasi</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {data.integrations.map((item) => (
              <div key={item.platform} className="py-2.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <PlatformIcon platform={item.platform} className="w-4 h-4 shrink-0" />
                  <span className="text-sm font-medium truncate">{platformLabel(item.platform)}</span>
                </div>
                <StatusIndicator status={item.status} />
              </div>
            ))}
          </div>
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex flex-col justify-between gap-5">
          <button
            type="button"
            onClick={() => onNavigate('media')}
            className="group w-full text-left -m-2 p-2 rounded-lg hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70 transition-colors space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-yellow-400"
            aria-label="Buka Pustaka Media dari kartu Penyimpanan Sementara"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-semibold flex items-center gap-2 group-hover:text-amber-700 dark:group-hover:text-yellow-400 transition-colors">
                <HardDrive className="w-4 h-4 text-zinc-500 group-hover:text-amber-600 dark:group-hover:text-yellow-400" />
                <span>Penyimpanan Sementara</span>
              </span>
              <span className="text-xs text-zinc-500">
                {data.infra.r2Configured ? 'Cloudflare R2' : 'Lokal Preview'}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-2xl font-bold font-mono-tabular">
                {formatBytes(data.stats.tempBytes)}
              </span>
              <span className="text-xs text-zinc-500 font-mono-tabular">
                {data.stats.tempFiles} file aktif
              </span>
            </div>
            <div className="flex items-center justify-between text-xs font-medium text-amber-700 dark:text-yellow-400">
              <span>Buka Pustaka Media</span>
              <ArrowUpRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
            </div>
          </button>

          <div className="pt-4 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold flex items-center gap-2">
                <Bot className="w-4 h-4 text-zinc-500" />
                <span>Agen AI Muse (REST API)</span>
              </span>
              <span className="text-xs font-mono-tabular text-zinc-500">
                {data.stats.activeApiKeys} kunci aktif
              </span>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {data.lastAgentRequest
                ? `Permintaan terakhir: ${data.lastAgentRequest.path} (${data.lastAgentRequest.status_code}) · ${formatDateId(data.lastAgentRequest.created_at, timezone)}`
                : 'Belum ada aktivitas API agen eksternal.'}
            </p>
          </div>
        </div>
      </div>

      {/* Upcoming & Recent Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <CalendarClock className="w-4 h-4 text-zinc-500" />
              <span>Jadwal Publikasi Mendatang</span>
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('queue')}
              className="text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
            >
              Lihat Antrean
            </button>
          </div>

          {data.upcomingScheduled.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                Belum ada publikasi terjadwal
              </p>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Unggah video atau kirim tugas melalui REST API Muse untuk menjadwalkan distribusi.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {data.upcomingScheduled.map((job) => (
                <div key={job.id} className="py-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <PlatformIcon platform={job.platform} className="w-4 h-4 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{job.title}</p>
                      <p className="text-xs text-zinc-500 truncate">
                        {job.account_name} · {formatDateId(job.scheduled_for, timezone)}
                      </p>
                    </div>
                  </div>
                  <StatusIndicator status={job.status} />
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <Plug className="w-4 h-4 text-zinc-500" />
              <span>Aktivitas Publikasi Terbaru</span>
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('history')}
              className="text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
            >
              Lihat Riwayat
            </button>
          </div>

          {data.recentActivity.length === 0 ? (
            <div className="py-8 text-center space-y-3">
              <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                Belum ada aktivitas publikasi
              </p>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Konfigurasikan integrasi platform terlebih dahulu lalu hubungkan akun sosial Anda.
              </p>
              <button
                type="button"
                onClick={() => onNavigate('integrations')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <Plug className="w-3.5 h-3.5" />
                <span>Atur Integrasi</span>
              </button>
            </div>
          ) : (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {data.recentActivity.map((act) => (
                <div key={act.id} className="py-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <PlatformIcon platform={act.platform} className="w-4 h-4 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{act.title}</p>
                      <p className="text-xs text-zinc-500 truncate">
                        {act.account_name} · {act.source_type === 'muse_agent' ? 'Muse Agent' : 'Manual'}
                      </p>
                    </div>
                  </div>
                  <StatusIndicator status={act.status} />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
