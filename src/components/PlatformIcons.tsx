import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  MinusCircle,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import type { PlatformId } from '../types';

export function PlatformIcon({
  platform,
  className = 'w-4 h-4',
}: {
  platform: PlatformId;
  className?: string;
}) {
  if (platform === 'youtube') {
    return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
        <path
          className="text-red-600 dark:text-red-500"
          d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31.2 31.2 0 0 0 0 12a31.2 31.2 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31.2 31.2 0 0 0 24 12a31.2 31.2 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.3 3.6-6.3 3.6Z"
        />
      </svg>
    );
  }
  if (platform === 'tiktok') {
    return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
        <path
          className="text-zinc-900 dark:text-zinc-100"
          d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.28 0 .54.04.79.1V9.01a6.33 6.33 0 0 0-.79-.05 6.34 6.34 0 0 0-6.34 6.34 6.34 6.34 0 0 0 6.34 6.34 6.34 6.34 0 0 0 6.33-6.34V8.69a8.18 8.18 0 0 0 4.78 1.52V6.76a4.85 4.85 0 0 1-1.01-.07Z"
        />
      </svg>
    );
  }
  if (platform === 'facebook') {
    return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
        <path
          className="text-blue-600 dark:text-blue-500"
          d="M24 12.07C24 5.41 18.63 0 12 0S0 5.41 0 12.07c0 6.02 4.39 11.01 10.13 11.93v-8.44H7.08v-3.49h3.05V9.41c0-3.02 1.79-4.69 4.53-4.69 1.31 0 2.68.24 2.68.24v2.97h-1.51c-1.49 0-1.95.93-1.95 1.89v2.25h3.33l-.53 3.49h-2.8V24C19.61 23.08 24 18.09 24 12.07Z"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
      <path
        className="text-pink-600 dark:text-pink-500"
        d="M12 2.16c3.2 0 3.58.01 4.85.07 3.25.15 4.77 1.69 4.92 4.92.06 1.27.07 1.65.07 4.85s-.01 3.58-.07 4.85c-.15 3.23-1.66 4.77-4.92 4.92-1.27.06-1.64.07-4.85.07s-3.58-.01-4.85-.07c-3.26-.15-4.77-1.7-4.92-4.92-.06-1.27-.07-1.64-.07-4.85s.01-3.58.07-4.85C2.38 3.86 3.9 2.31 7.15 2.23 8.42 2.17 8.8 2.16 12 2.16ZM12 0C8.74 0 8.33.01 7.05.07 2.7.27.27 2.7.07 7.05.01 8.33 0 8.74 0 12s.01 3.67.07 4.95c.2 4.35 2.63 6.78 6.98 6.98C8.33 23.99 8.74 24 12 24s3.67-.01 4.95-.07c4.35-.2 6.78-2.63 6.98-6.98.06-1.28.07-1.69.07-4.95s-.01-3.67-.07-4.95C23.73 2.7 21.3.27 16.95.07 15.67.01 15.26 0 12 0Zm0 5.84A6.16 6.16 0 1 0 18.16 12 6.16 6.16 0 0 0 12 5.84ZM12 16a4 4 0 1 1 4-4 4 4 0 0 1-4 4Zm6.41-11.85a1.44 1.44 0 1 0 1.44 1.44 1.44 1.44 0 0 0-1.44-1.44Z"
      />
    </svg>
  );
}

export function platformLabel(platform: PlatformId): string {
  const map: Record<PlatformId, string> = {
    youtube: 'YouTube Shorts',
    tiktok: 'TikTok',
    facebook: 'Facebook Reels',
    instagram: 'Instagram Reels',
  };
  return map[platform] || platform;
}

const STATUS_LABEL_ID: Record<string, string> = {
  'Not Configured': 'Belum Dikonfigurasi',
  Configured: 'Terkonfigurasi',
  'Authorization Required': 'Perlu Otorisasi',
  Connected: 'Terhubung',
  'Refreshing Token': 'Memperbarui Token',
  'Token Expired': 'Token Kedaluwarsa',
  'Reconnection Required': 'Perlu Hubungkan Ulang',
  'Insufficient Permissions': 'Izin Tidak Mencukupi',
  'Approval Required': 'Perlu Persetujuan',
  Disabled: 'Dinonaktifkan',
  Error: 'Galat',
  Disconnected: 'Terputus',
  Draft: 'Draf',
  Queued: 'Dalam Antrean',
  Scheduled: 'Terjadwal',
  'Creating Container': 'Membuat Kontainer',
  Uploading: 'Mengunggah',
  Processing: 'Memproses',
  'Ready to Publish': 'Siap Dipublikasikan',
  Publishing: 'Memublikasikan',
  Published: 'Terpublikasi',
  'Retry Scheduled': 'Retry Terjadwal',
  Failed: 'Gagal',
  Partial: 'Sebagian Terbit',
  Cancelled: 'Dibatalkan',
  'Action Required': 'Perlu Tindakan',
};

export function translateStatus(status: string): string {
  return STATUS_LABEL_ID[status] || status;
}

export function StatusIndicator({ status }: { status: string }) {
  const label = translateStatus(status);

  if (status === 'Connected' || status === 'Published') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }
  if (
    status === 'Creating Container' ||
    status === 'Uploading' ||
    status === 'Processing' ||
    status === 'Ready to Publish' ||
    status === 'Publishing' ||
    status === 'Refreshing Token'
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
        <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" />
        <span>{label}</span>
      </span>
    );
  }
  if (
    status === 'Scheduled' ||
    status === 'Queued' ||
    status === 'Retry Scheduled' ||
    status === 'Authorization Required' ||
    status === 'Configured'
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-yellow-400 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }
  if (
    status === 'Action Required' ||
    status === 'Token Expired' ||
    status === 'Reconnection Required' ||
    status === 'Insufficient Permissions' ||
    status === 'Approval Required' ||
    status === 'Partial'
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-orange-700 dark:text-orange-400 whitespace-nowrap">
        <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }
  if (status === 'Failed' || status === 'Error') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400 whitespace-nowrap">
        <XCircle className="w-3.5 h-3.5 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }
  if (status === 'Not Configured' || status === 'Disabled' || status === 'Draft' || status === 'Cancelled' || status === 'Disconnected') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
        <MinusCircle className="w-3.5 h-3.5 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-600 dark:text-zinc-300 whitespace-nowrap">
      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
      <span>{label}</span>
    </span>
  );
}
