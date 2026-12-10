import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  Bell,
  BookOpen,
  Bot,
  Check,
  Copy,
  ExternalLink,
  Link2,
  MessageSquare,
  PlaySquare,
  RefreshCw,
  Send,
  Server,
  Shield,
  Trash2,
  Webhook,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { ApiKeyManager } from '../components/ApiKeyManager';
import { PlatformIcon, StatusIndicator } from '../components/PlatformIcons';
import { TelegramRouterSettingsCard } from '../components/TelegramRouterSettingsCard';
import type {
  AccountGroup,
  IntegrationItem,
  MuseTestResult,
  PageId,
  PlatformId,
  TelegramConfig,
  TelegramIntegrationResponse,
  TelegramLogItem,
  TelegramNotificationKey,
  TelegramNotificationPrefs,
  TelegramSendMessageResponse,
  TelegramTestResponse,
  WebhookDeliveryItem,
  WebhookEndpointItem,
} from '../types';

const WEBHOOK_EVENTS = [
  'publishing.completed',
  'publishing.failed',
  'publishing.partially_completed',
  'account.disconnected',
  'scheduled.created',
];

const DEFAULT_TELEGRAM_PREFS: TelegramNotificationPrefs = {
  video_received: true,
  publishing_scheduled: true,
  publishing_started: true,
  publishing_successful: true,
  publishing_failed: true,
  published_post_links: true,
  batch_summary: true,
};

const DEFAULT_TELEGRAM_CONFIG: TelegramConfig = {
  configured: false,
  hasBotToken: false,
  botTokenMasked: '',
  chatId: '',
  botUsername: null,
  botName: null,
  chatTitle: null,
  isEnabled: false,
  connectionStatus: 'Not Configured',
  notifications: DEFAULT_TELEGRAM_PREFS,
  lastTestedAt: null,
  lastNotifiedAt: null,
  lastError: null,
  updatedAt: null,
};

function normalizeTelegramConfig(raw?: Partial<TelegramConfig> | null): TelegramConfig {
  return {
    ...DEFAULT_TELEGRAM_CONFIG,
    ...(raw && typeof raw === 'object' ? raw : {}),
    notifications: {
      ...DEFAULT_TELEGRAM_PREFS,
      ...(raw?.notifications && typeof raw.notifications === 'object' ? raw.notifications : {}),
    },
  };
}

const TELEGRAM_NOTIFICATION_OPTIONS: Array<{
  key: TelegramNotificationKey;
  label: string;
  description: string;
}> = [
  {
    key: 'video_received',
    label: 'Video diterima',
    description: 'Kirim notifikasi saat file video dari Muse atau unggahan manual selesai dikonfirmasi.',
  },
  {
    key: 'publishing_scheduled',
    label: 'Publikasi dijadwalkan',
    description: 'Kirim konfirmasi saat jadwal terbit baru atau penjadwalan ulang dibuat.',
  },
  {
    key: 'publishing_started',
    label: 'Publikasi dimulai',
    description: 'Beritahu saat worker mulai mengunggah video ke platform tujuan.',
  },
  {
    key: 'publishing_successful',
    label: 'Publikasi berhasil',
    description: 'Beritahu ketika video selesai terbit dan dikonfirmasi oleh platform.',
  },
  {
    key: 'publishing_failed',
    label: 'Publikasi gagal',
    description: 'Beritahu segera jika publikasi gagal permanen atau butuh otorisasi ulang.',
  },
  {
    key: 'published_post_links',
    label: 'Link postingan terbit',
    description: 'Sertakan tautan langsung menuju Shorts/Reels/TikTok yang berhasil dipublikasikan.',
  },
  {
    key: 'batch_summary',
    label: 'Ringkasan batch publikasi',
    description: 'Kirim rekapitulasi hasil per platform setelah seluruh target untuk satu video selesai.',
  },
];

const TELEGRAM_EVENT_LABELS: Record<string, string> = {
  connection_test: 'Uji Koneksi Bot',
  test_message: 'Pesan Uji Telegram',
  video_received: 'Video Diterima',
  publishing_scheduled: 'Publikasi Dijadwalkan',
  publishing_started: 'Publikasi Dimulai',
  publishing_successful: 'Publikasi Berhasil',
  publishing_failed: 'Publikasi Gagal',
  published_post_links: 'Link Postingan Terbit',
  batch_summary: 'Ringkasan Batch',
};

export function IntegrationsPage({
  baseUrl,
  timezone,
  onNavigate,
}: {
  baseUrl: string;
  timezone: string;
  onNavigate: (page: PageId) => void;
}) {
  const [integrations, setIntegrations] = useState<IntegrationItem[]>([]);
  const [productionUrl, setProductionUrl] = useState<string | null>(null);
  const [oauthReady, setOauthReady] = useState(false);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [webhooks, setWebhooks] = useState<WebhookEndpointItem[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryItem[]>([]);
  const [editingPlatform, setEditingPlatform] = useState<IntegrationItem | null>(null);
  const [clientIdInput, setClientIdInput] = useState('');
  const [clientSecretInput, setClientSecretInput] = useState('');
  const [enabledInput, setEnabledInput] = useState(true);
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Webhook form
  const [whName, setWhName] = useState('');
  const [whUrl, setWhUrl] = useState('');
  const [whEvents, setWhEvents] = useState<string[]>(WEBHOOK_EVENTS);
  const [createdWhSecretOnce, setCreatedWhSecretOnce] = useState<string | null>(null);

  // Muse workflow & docs state
  const [museTestResult, setMuseTestResult] = useState<MuseTestResult | null>(null);
  const [testingMuse, setTestingMuse] = useState(false);
  const [activeDocTab, setActiveDocTab] = useState<'accounts' | 'presign' | 'publish' | 'schedule' | 'jobs'>('presign');

  // Telegram Bot (shared outgoing notification) state
  const [telegramConfig, setTelegramConfig] = useState<TelegramConfig | null>(null);
  const [telegramLogs, setTelegramLogs] = useState<TelegramLogItem[]>([]);
  const [tgBotTokenInput, setTgBotTokenInput] = useState('');
  const [tgChatIdInput, setTgChatIdInput] = useState('');
  const [tgEnabledInput, setTgEnabledInput] = useState(false);
  const [tgNotifications, setTgNotifications] = useState<TelegramNotificationPrefs>(DEFAULT_TELEGRAM_PREFS);
  const [savingTelegram, setSavingTelegram] = useState(false);
  const [testingTelegram, setTestingTelegram] = useState(false);
  const [sendingTgTestMsg, setSendingTgTestMsg] = useState(false);

  // Meta Page discovery fallback (multi-page selection & manual Facebook Page ID lookup)
  type MetaCandidatePage = {
    id: string;
    name: string;
    profilePictureUrl: string | null;
    hasPageToken: boolean;
    tasks: string[];
    discoveryMethod: string;
    instagramAccount: {
      id: string;
      username: string | null;
      name: string | null;
      profilePictureUrl: string | null;
    } | null;
  };
  type MetaInspectedPageState = {
    metaSessionId: string;
    page: MetaCandidatePage;
    canConnectFacebook: boolean;
    canConnectInstagram: boolean;
    instagramLinked: boolean;
    missingFacebookPermissions: string[];
    missingInstagramPermissions: string[];
    message: string;
  };
  const [metaFallbackPlatform, setMetaFallbackPlatform] = useState<'facebook' | 'instagram' | null>(null);
  const [metaSessionId, setMetaSessionId] = useState<string | null>(null);
  const [metaCandidatePages, setMetaCandidatePages] = useState<MetaCandidatePage[]>([]);
  const [metaSelectedPageIds, setMetaSelectedPageIds] = useState<string[]>([]);
  const [metaDiscoverySteps, setMetaDiscoverySteps] = useState<string[]>([]);
  const [metaManualPageId, setMetaManualPageId] = useState('');
  const [metaInspectedPage, setMetaInspectedPage] = useState<MetaInspectedPageState | null>(null);
  const [metaPanelError, setMetaPanelError] = useState<string | null>(null);
  const [metaPanelNotice, setMetaPanelNotice] = useState<string | null>(null);
  const [metaInspecting, setMetaInspecting] = useState(false);
  const [metaConnecting, setMetaConnecting] = useState(false);

  const loadAll = async (silent = false) => {
    if (!silent) setLoading(true);
    setLoadError(null);
    const errors: string[] = [];

    try {
      const [intRes, accRes, whRes, tgRes] = await Promise.allSettled([
        apiRequest<{
          integrations?: IntegrationItem[];
          productionUrl?: string | null;
          oauthReady?: boolean;
        }>('/api/integrations'),
        apiRequest<{ groups?: AccountGroup[] }>('/api/accounts'),
        apiRequest<{ endpoints?: WebhookEndpointItem[]; deliveries?: WebhookDeliveryItem[] }>('/api/webhooks'),
        apiRequest<TelegramIntegrationResponse>('/api/telegram'),
      ]);

      if (intRes.status === 'fulfilled') {
        setIntegrations(Array.isArray(intRes.value?.integrations) ? intRes.value.integrations : []);
        setProductionUrl(intRes.value?.productionUrl ?? null);
        setOauthReady(Boolean(intRes.value?.oauthReady));
      } else {
        errors.push(intRes.reason instanceof Error ? intRes.reason.message : 'Gagal memuat daftar integrasi.');
      }

      if (accRes.status === 'fulfilled') {
        setGroups(Array.isArray(accRes.value?.groups) ? accRes.value.groups : []);
      } else {
        errors.push(accRes.reason instanceof Error ? accRes.reason.message : 'Gagal memuat grup akun.');
      }

      if (whRes.status === 'fulfilled') {
        setWebhooks(Array.isArray(whRes.value?.endpoints) ? whRes.value.endpoints : []);
        setDeliveries(Array.isArray(whRes.value?.deliveries) ? whRes.value.deliveries : []);
      } else {
        errors.push(whRes.reason instanceof Error ? whRes.reason.message : 'Gagal memuat webhook.');
      }

      if (tgRes.status === 'fulfilled') {
        const cfg = normalizeTelegramConfig(tgRes.value?.config);
        setTelegramConfig(cfg);
        setTelegramLogs(Array.isArray(tgRes.value?.logs) ? tgRes.value.logs : []);
        setTgChatIdInput(cfg.chatId || '');
        setTgEnabledInput(cfg.configured ? cfg.isEnabled : true);
        setTgNotifications(cfg.notifications);
      } else {
        setTelegramConfig((prev) => prev ?? DEFAULT_TELEGRAM_CONFIG);
        setTelegramLogs((prev) => (Array.isArray(prev) ? prev : []));
        errors.push(tgRes.reason instanceof Error ? tgRes.reason.message : 'Gagal memuat konfigurasi Telegram.');
      }

      if (errors.length > 0) {
        setLoadError(errors.join(' · '));
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Gagal memuat konfigurasi integrasi.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) {
        return;
      }
      const msgType = event.data?.type;
      const msgPlatform = event.data?.platform;
      if (msgType === 'OAUTH_AUTH_SUCCESS') {
        setNotice(event.data.message || 'Akun media sosial berhasil terhubung.');
        if (msgPlatform === 'facebook' || msgPlatform === 'instagram') {
          setMetaFallbackPlatform((prev) => (prev === msgPlatform ? null : prev));
          setMetaSessionId(null);
          setMetaCandidatePages([]);
          setMetaSelectedPageIds([]);
          setMetaInspectedPage(null);
        }
        void loadAll();
      } else if (msgType === 'OAUTH_META_SELECTION_REQUIRED') {
        if (msgPlatform === 'facebook' || msgPlatform === 'instagram') {
          const candidates: MetaCandidatePage[] = Array.isArray(event.data?.candidatePages)
            ? event.data.candidatePages
            : [];
          const steps: string[] = Array.isArray(event.data?.discoverySteps)
            ? event.data.discoverySteps
            : [];
          setMetaFallbackPlatform(msgPlatform);
          setMetaSessionId(typeof event.data?.metaSessionId === 'string' ? event.data.metaSessionId : null);
          setMetaCandidatePages(candidates);
          setMetaSelectedPageIds(candidates.length > 0 ? [candidates[0].id] : []);
          setMetaDiscoverySteps(steps);
          setMetaInspectedPage(null);
          setMetaPanelError(null);
          setMetaPanelNotice(event.data?.message || 'Pilih Halaman Meta yang ingin dihubungkan.');
          setError(null);
          setNotice(event.data?.message || null);
        }
        void loadAll(true);
      } else if (msgType === 'OAUTH_META_MANUAL_PAGE_REQUIRED') {
        if (msgPlatform === 'facebook' || msgPlatform === 'instagram') {
          const candidates: MetaCandidatePage[] = Array.isArray(event.data?.candidatePages)
            ? event.data.candidatePages
            : [];
          const steps: string[] = Array.isArray(event.data?.discoverySteps)
            ? event.data.discoverySteps
            : [];
          setMetaFallbackPlatform(msgPlatform);
          setMetaSessionId(typeof event.data?.metaSessionId === 'string' ? event.data.metaSessionId : null);
          setMetaCandidatePages(candidates);
          setMetaSelectedPageIds([]);
          setMetaDiscoverySteps(steps);
          setMetaInspectedPage(null);
          setMetaPanelNotice(null);
          setMetaPanelError(
            event.data?.message ||
              'Tidak ditemukan Halaman melalui deteksi otomatis. Masukkan ID Halaman Facebook untuk melanjutkan.'
          );
          setError(null);
        }
        void loadAll(true);
      } else if (msgType === 'OAUTH_AUTH_ERROR') {
        setError(event.data.message || 'Otorisasi OAuth gagal.');
        void loadAll();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const copyValue = async (text: string, label: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedText(label);
    setTimeout(() => setCopiedText(null), 1800);
  };

  const openConfigureModal = (item: IntegrationItem) => {
    setEditingPlatform(item);
    setClientIdInput('');
    setClientSecretInput('');
    setEnabledInput(item.hasCredentials ? item.isEnabled : true);
    setError(null);
  };

  const handleSaveCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPlatform) return;
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/integrations/${editingPlatform.platform}`, {
        method: 'PUT',
        body: JSON.stringify({
          clientId: clientIdInput.trim() || undefined,
          clientSecret: clientSecretInput.trim() || undefined,
          isEnabled: enabledInput,
        }),
      });
      setNotice(`Kredensial ${editingPlatform.label} disimpan terenkripsi AES-256-GCM.`);
      setEditingPlatform(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan kredensial.');
    }
  };

  const handleToggleEnable = async (item: IntegrationItem) => {
    setError(null);
    try {
      await apiRequest(`/api/integrations/${item.platform}`, {
        method: 'PUT',
        body: JSON.stringify({ isEnabled: !item.isEnabled }),
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status integrasi.');
    }
  };

  const handleTestConnection = async (platform: PlatformId) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; status: string; message: string }>(
        `/api/integrations/${platform}/test`,
        { method: 'POST' }
      );
      if (res.ok) setNotice(res.message);
      else setError(res.message);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pengujian koneksi gagal.');
    }
  };

  const handleConnectAccount = async (platform: PlatformId) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ url: string }>(`/api/integrations/${platform}/oauth-url`);
      const popup = window.open(res.url, 'clipmedia_oauth', 'width=600,height=720');
      if (!popup) {
        setError('Popup OAuth diblokir oleh browser. Izinkan popup untuk situs ini.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat URL otorisasi OAuth.');
    }
  };

  const toggleMetaFallbackPanel = (platform: 'facebook' | 'instagram') => {
    if (metaFallbackPlatform === platform) {
      setMetaFallbackPlatform(null);
      setMetaPanelError(null);
      setMetaPanelNotice(null);
      return;
    }
    setMetaFallbackPlatform(platform);
    setMetaPanelError(null);
    setMetaPanelNotice(null);
    setMetaInspectedPage(null);
  };

  const handleInspectMetaPage = async (platform: 'facebook' | 'instagram', detectInstagram = false) => {
    const trimmedId = metaManualPageId.trim();
    if (!trimmedId) {
      setMetaPanelError('ID Halaman tidak valid. Masukkan ID Halaman Facebook berupa angka.');
      return;
    }
    setMetaInspecting(true);
    setMetaPanelError(null);
    setMetaPanelNotice(null);
    setMetaInspectedPage(null);
    try {
      const res = await apiRequest<MetaInspectedPageState & { ok: boolean }>(
        `/api/integrations/${platform}/meta/inspect-page`,
        {
          method: 'POST',
          body: JSON.stringify({
            pageId: trimmedId,
            metaSessionId: metaSessionId || undefined,
            detectInstagram: detectInstagram || platform === 'instagram',
          }),
        }
      );
      setMetaSessionId(res.metaSessionId);
      setMetaInspectedPage(res);
      setMetaPanelNotice(res.message);
    } catch (err) {
      setMetaPanelError(err instanceof Error ? err.message : 'Gagal memeriksa Halaman Facebook.');
    } finally {
      setMetaInspecting(false);
    }
  };

  const handleConnectMetaPages = async (params: {
    platform: 'facebook' | 'instagram';
    pageIds: string[];
    connectFacebook?: boolean;
    connectInstagram?: boolean;
  }) => {
    if (!metaSessionId) {
      setMetaPanelError('Otorisasi ulang diperlukan. Klik "Hubungkan Akun" terlebih dahulu.');
      return;
    }
    if (params.pageIds.length === 0) {
      setMetaPanelError('Pilih minimal satu Halaman Facebook untuk dihubungkan.');
      return;
    }
    setMetaConnecting(true);
    setMetaPanelError(null);
    setMetaPanelNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; message: string }>(
        `/api/integrations/${params.platform}/meta/connect-pages`,
        {
          method: 'POST',
          body: JSON.stringify({
            metaSessionId,
            pageIds: params.pageIds,
            connectFacebook: params.connectFacebook,
            connectInstagram: params.connectInstagram,
          }),
        }
      );
      setNotice(res.message);
      setMetaFallbackPlatform(null);
      setMetaSessionId(null);
      setMetaCandidatePages([]);
      setMetaSelectedPageIds([]);
      setMetaInspectedPage(null);
      setMetaManualPageId('');
      setMetaDiscoverySteps([]);
      await loadAll();
    } catch (err) {
      setMetaPanelError(err instanceof Error ? err.message : 'Gagal menghubungkan akun Meta.');
    } finally {
      setMetaConnecting(false);
    }
  };

  const handleTestMuseEndpoint = async () => {
    setTestingMuse(true);
    setError(null);
    try {
      const res = await apiRequest<MuseTestResult>('/api/integrations/muse/test', { method: 'POST' });
      setMuseTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menguji endpoint REST API Muse.');
    } finally {
      setTestingMuse(false);
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreatedWhSecretOnce(null);
    try {
      const res = await apiRequest<{ secretOnce: string }>('/api/webhooks', {
        method: 'POST',
        body: JSON.stringify({ name: whName.trim(), url: whUrl.trim(), events: whEvents }),
      });
      setCreatedWhSecretOnce(res.secretOnce);
      setWhName('');
      setWhUrl('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan endpoint webhook.');
    }
  };

  const handleTestWebhook = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ success: boolean; statusCode: number | null; responseBody: string }>(
        `/api/webhooks/${id}/test`,
        { method: 'POST' }
      );
      if (res.success) {
        setNotice(`Uji webhook berhasil (HTTP ${res.statusCode}).`);
      } else {
        setError(`Uji webhook gagal (${res.statusCode ?? 'jaringan'}): ${res.responseBody}`);
      }
      await loadAll(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menguji endpoint webhook.');
    }
  };

  const handleToggleWebhookEnabled = async (endpoint: WebhookEndpointItem) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/webhooks/${endpoint.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isEnabled: !Boolean(endpoint.is_enabled) }),
      });
      await loadAll(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memperbarui status webhook.');
    }
  };

  const handleDeleteWebhook = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/webhooks/${id}`, { method: 'DELETE' });
      setNotice('Endpoint webhook berhasil dihapus.');
      await loadAll(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus endpoint webhook.');
    }
  };

  const handleSaveTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingTelegram(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; config?: TelegramConfig }>('/api/telegram', {
        method: 'PUT',
        body: JSON.stringify({
          botToken: tgBotTokenInput.trim() || undefined,
          chatId: tgChatIdInput.trim(),
          isEnabled: tgEnabledInput,
          notifications: tgNotifications,
        }),
      });
      if (!res?.ok || !res.config) {
        throw new Error('Server gagal mengonfirmasi penyimpanan konfigurasi Bot Telegram.');
      }
      const savedCfg = normalizeTelegramConfig(res.config);
      setTelegramConfig(savedCfg);
      setTgChatIdInput(savedCfg.chatId || '');
      setTgEnabledInput(savedCfg.configured ? savedCfg.isEnabled : true);
      setTgNotifications(savedCfg.notifications);
      setTgBotTokenInput('');
      setNotice('Konfigurasi Bot Telegram disimpan terenkripsi. Klik "Uji Koneksi Bot" untuk memverifikasi Bot Token dan Chat ID.');
      await loadAll(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan konfigurasi Bot Telegram.');
    } finally {
      setSavingTelegram(false);
    }
  };

  const handleToggleTelegramPref = async (key: TelegramNotificationKey) => {
    const previousPrefs = tgNotifications;
    const nextPrefs = {
      ...tgNotifications,
      [key]: !tgNotifications[key],
    };
    setTgNotifications(nextPrefs);

    if (!telegramConfig?.configured) return;
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; config?: TelegramConfig }>('/api/telegram', {
        method: 'PUT',
        body: JSON.stringify({ notifications: { [key]: nextPrefs[key] } }),
      });
      if (!res?.ok || !res.config) {
        throw new Error('Server gagal mengonfirmasi pembaruan preferensi notifikasi Telegram.');
      }
      const updatedCfg = normalizeTelegramConfig(res.config);
      setTelegramConfig(updatedCfg);
      setTgNotifications(updatedCfg.notifications);
    } catch (err) {
      setTgNotifications(previousPrefs);
      setError(err instanceof Error ? err.message : 'Gagal memperbarui preferensi notifikasi Telegram.');
    }
  };

  const handleTestTelegramConnection = async () => {
    setTestingTelegram(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<TelegramTestResponse>('/api/telegram/test', {
        method: 'POST',
      });
      setTelegramConfig(normalizeTelegramConfig(res.config));
      setTelegramLogs(Array.isArray(res.logs) ? res.logs : []);
      if (res.ok) setNotice(res.message);
      else setError(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menguji koneksi Bot Telegram.');
    } finally {
      setTestingTelegram(false);
    }
  };

  const handleSendTelegramTestMessage = async () => {
    setSendingTgTestMsg(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<TelegramSendMessageResponse>('/api/telegram/test-message', {
        method: 'POST',
      });
      setTelegramConfig(normalizeTelegramConfig(res.config));
      setTelegramLogs(Array.isArray(res.logs) ? res.logs : []);
      if (res.ok) setNotice(res.message);
      else setError(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengirim pesan uji Telegram.');
    } finally {
      setSendingTgTestMsg(false);
    }
  };

  const handleDeleteTelegramConfig = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<TelegramIntegrationResponse & { ok: boolean }>('/api/telegram', {
        method: 'DELETE',
      });
      setTelegramConfig(normalizeTelegramConfig(res.config));
      setTelegramLogs(Array.isArray(res.logs) ? res.logs : []);
      setTgBotTokenInput('');
      setTgChatIdInput('');
      setTgNotifications(DEFAULT_TELEGRAM_PREFS);
      setNotice('Konfigurasi Bot Telegram opsional telah dibersihkan.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus konfigurasi Telegram.');
    }
  };

  const trustedExternalOrigin = productionUrl;
  const activeApiBaseUrl = `${trustedExternalOrigin || baseUrl}/api/v1`;
  const previewApiBaseUrl = `${baseUrl}/api/v1`;

  const museSetupInstructions = `=== PANDUAN INTEGRASI MUSE AI AGENT -> CLIPMEDIA REST API ===
Alur: Bot Telegram Bersama <-> Muse AI Agent <-> ClipMedia REST API + Notifikasi Keluar Telegram <-> YouTube Shorts / TikTok / Instagram Reels / Facebook Reels

1. BASE URL & AUTENTIKASI
- Base URL: ${activeApiBaseUrl}
- Header Wajib: Authorization: Bearer <CLIPMEDIA_API_KEY>
- Format API Key: cf_live_... (dibuat di menu Integrasi ClipMedia)
- Pembagian Peran Bot Telegram Bersama:
  * Muse menangani pesan masuk & webhook Telegram secara independen.
  * ClipMedia HANYA mengirim notifikasi status keluar via Telegram Bot API (tanpa mengubah webhook).

2. ALUR PUBLIKASI OTOMATIS (4 LANGKAH)
Langkah A — Cek Akun Tujuan:
  GET ${activeApiBaseUrl}/accounts
  Ambil daftar social_account_id atau account_group_ids yang berstatus Connected.

Langkah B — Minta Presigned URL Cloudflare R2:
  POST ${activeApiBaseUrl}/media/presign
  Body JSON: { "filename": "klip.mp4", "contentType": "video/mp4", "fileSizeBytes": 12345678, "sha256Hash": "<sha256>", "durationSeconds": 45 }
  Unggah biner MP4 langsung ke uploadUrl dengan method PUT dan Content-Type: video/mp4.

Langkah C — Konfirmasi Upload Selesai (memicu notifikasi video_received):
  POST ${activeApiBaseUrl}/media/complete
  Body JSON: { "mediaAssetId": "<mediaAssetId>" }

Langkah D — Publikasikan atau Jadwalkan Otomatis:
  - Terbit langsung: POST ${activeApiBaseUrl}/publish
  - Terjadwal: POST ${activeApiBaseUrl}/schedule
  Body JSON:
  {
    "mediaAssetId": "<mediaAssetId>",
    "title": "Judul Klip",
    "caption": "Deskripsi video...",
    "hashtags": "#shorts #reels",
    "tags": ["shorts", "klip podcast", "kreator"],
    "accountIds": ["<social_account_id>"],
    "privacyStatus": "public",
    "instructions": { "source": "muse", "autoDistribute": true }
  }

3. NOTIFIKASI OTOMATIS (TELEGRAM & WEBHOOK)
- Telegram Bot API: Notifikasi keluar opsional untuk event video_received, publishing_scheduled, publishing_started, publishing_successful, publishing_failed, published_post_links, dan batch_summary.
- Webhook HTTP Bertanda Tangan (X-ClipMedia-Signature): publishing.completed, publishing.failed, publishing.partially_completed, scheduled.created.`;

  const docExamples: Record<
    typeof activeDocTab,
    { title: string; method: string; path: string; scope: string; code: string }
  > = {
    accounts: {
      title: 'Cek Kesehatan API & Daftar Akun Sosial Terhubung',
      method: 'GET',
      path: '/accounts',
      scope: 'accounts:read',
      code: `curl -s "${activeApiBaseUrl}/accounts" \\
  -H "Authorization: Bearer cf_live_YOUR_KEY"`,
    },
    presign: {
      title: 'Minta Presigned Upload URL Cloudflare R2 & Konfirmasi Selesai',
      method: 'POST',
      path: '/media/presign & /media/complete',
      scope: 'media:write',
      code: `# 1. Minta Presigned PUT URL
curl -X POST "${activeApiBaseUrl}/media/presign" \\
  -H "Authorization: Bearer cf_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "filename": "clip-podcast-01.mp4",
    "contentType": "video/mp4",
    "fileSizeBytes": 15482910,
    "sha256Hash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "durationSeconds": 48,
    "width": 1080,
    "height": 1920
  }'

# 2. Unggah file ke uploadUrl via PUT, lalu konfirmasi:
curl -X POST "${activeApiBaseUrl}/media/complete" \\
  -H "Authorization: Bearer cf_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "mediaAssetId": "MEDIA_UUID" }'`,
    },
    publish: {
      title: 'Publikasikan Konten Secara Otomatis ke Multi-Platform',
      method: 'POST',
      path: '/publish',
      scope: 'publish:write',
      code: `curl -X POST "${activeApiBaseUrl}/publish" \\
  -H "Authorization: Bearer cf_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "mediaAssetId": "MEDIA_UUID",
    "title": "3 Strategi Fokus Kerja Kreator",
    "caption": "Ringkasan episode terbaru tentang manajemen waktu.",
    "hashtags": "#shorts #reels #produktivitas",
    "tags": ["fokus", "kreator", "produktivitas"],
    "accountIds": ["ACCOUNT_UUID_1", "ACCOUNT_UUID_2"],
    "privacyStatus": "public",
    "instructions": { "requestedBy": "muse", "priority": "normal" },
    "idempotencyKey": "muse-clip-20261206-01"
  }'`,
    },
    schedule: {
      title: 'Jadwalkan Konten Otomatis dari Muse',
      method: 'POST',
      path: '/schedule',
      scope: 'publish:write',
      code: `curl -X POST "${activeApiBaseUrl}/schedule" \\
  -H "Authorization: Bearer cf_live_YOUR_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "mediaAssetId": "MEDIA_UUID",
    "title": "Highlight Diskusi Bisnis",
    "caption": "Jadwal otomatis untuk jam prime time.",
    "hashtags": "#bisnis #shorts",
    "tags": ["bisnis", "podcast"],
    "accountIds": ["ACCOUNT_UUID_1"],
    "scheduledAt": "2026-12-07T12:00:00.000Z"
  }'`,
    },
    jobs: {
      title: 'Pantau Status Antrean & Ulangi Job Gagal',
      method: 'GET / POST',
      path: '/jobs/:id & /jobs/:id/retry',
      scope: 'jobs:read / publish:write',
      code: `# Pantau status job
curl -s "${activeApiBaseUrl}/jobs/JOB_UUID" \\
  -H "Authorization: Bearer cf_live_YOUR_KEY"

# Ulangi jika gagal
curl -X POST "${activeApiBaseUrl}/jobs/JOB_UUID/retry" \\
  -H "Authorization: Bearer cf_live_YOUR_KEY"`,
    },
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Integrasi Platform & Agen AI Muse</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Konfigurasikan kredensial OAuth resmi secara dinamis tanpa redeploy, kelola API key Muse, dan atur webhook bertanda tangan.
          </p>
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={() => void loadAll()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50 shrink-0 self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Muat Ulang</span>
        </button>
      </div>

      {loadError && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-red-700 dark:text-red-300">
          <span>{loadError}</span>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white font-semibold shrink-0 self-start sm:self-auto"
          >
            Coba Lagi
          </button>
        </div>
      )}
      {error && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {/* Section 1: Social Media Dynamic Config */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Platform Media Sosial (OAuth 2.0 Dinamis)</h2>
          <span className="text-xs text-zinc-500 flex items-center gap-1.5">
            <Shield className="w-3.5 h-3.5" />
            <span>Terenkripsi AES-256-GCM di server</span>
          </span>
        </div>

        {!oauthReady && !loading && (
          <div className="p-4 rounded-xl bg-amber-50 dark:bg-yellow-950/30 border border-amber-300 dark:border-yellow-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-xs">
              <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-yellow-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-semibold text-amber-900 dark:text-yellow-300">
                  Integrasi OAuth Dinonaktifkan Hingga URL Produksi Dikonfigurasi
                </p>
                <p className="text-amber-800 dark:text-yellow-200/80">
                  ClipMedia hanya mengizinkan callback OAuth menggunakan URL Produksi HTTPS tepercaya yang dikonfigurasi secara eksplisit oleh administrator (bukan origin preview).
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('settings')}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 shrink-0"
            >
              Atur URL Produksi di Pengaturan
            </button>
          </div>
        )}

        {loading && integrations.length === 0 ? (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 animate-pulse">
            {Array.from({ length: 4 }).map((_, idx) => (
              <div
                key={idx}
                className="h-56 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
              />
            ))}
          </div>
        ) : integrations.length === 0 ? (
          <div className="p-6 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center space-y-2">
            <p className="text-sm font-medium">Konfigurasi platform belum tersedia</p>
            <p className="text-xs text-zinc-500">
              Muat ulang halaman atau periksa koneksi backend untuk menampilkan daftar integrasi platform.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {integrations.map((item) => (
            <div
              key={item.platform}
              className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
                    <PlatformIcon platform={item.platform} className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold truncate">{item.label}</h3>
                    <p className="text-xs text-zinc-500 truncate">{item.apiName}</p>
                  </div>
                </div>
                <StatusIndicator status={oauthReady ? item.status : 'Disabled'} />
              </div>

              <div className="text-xs space-y-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">URL Callback OAuth</span>
                  {item.callbackUrl && (
                    <button
                      type="button"
                      onClick={() => void copyValue(item.callbackUrl!, `cb-${item.platform}`)}
                      className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                    >
                      {copiedText === `cb-${item.platform}` ? (
                        <>
                          <Check className="w-3 h-3" />
                          <span>Tersalin</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          <span>Salin Callback</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
                <p className="font-mono-tabular text-[11px] p-2 rounded bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 break-all text-zinc-600 dark:text-zinc-400">
                  {item.callbackUrl || 'OAuth dinonaktifkan — konfigurasikan URL Produksi HTTPS di Pengaturan terlebih dahulu.'}
                </p>

                {item.hasCredentials ? (
                  <div className="grid grid-cols-2 gap-2 pt-1 font-mono-tabular text-[11px]">
                    <div>
                      <span className="text-zinc-500 block font-sans">Client ID</span>
                      <span>{item.clientIdMasked}</span>
                    </div>
                    <div>
                      <span className="text-zinc-500 block font-sans">Akun Terhubung</span>
                      <span>
                        {item.connectedAccounts} akun
                        {(item.issueAccounts ?? 0) > 0 && (
                          <span className="text-orange-600 dark:text-orange-400">
                            {' '}· {item.issueAccounts} perlu perhatian
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px] text-zinc-500">
                    Kredensial belum diatur. Menyimpan kredensial tidak otomatis menghubungkan akun; otorisasi dilakukan terpisah via OAuth.
                  </p>
                )}

                {item.lastError && (
                  <p className="text-[11px] text-red-600 dark:text-red-400">{item.lastError}</p>
                )}

                <p className="text-[11px] text-zinc-500 leading-relaxed">{item.approvalNote}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => openConfigureModal(item)}
                  className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90"
                >
                  {item.hasCredentials ? 'Edit Kredensial' : 'Konfigurasi'}
                </button>

                {item.hasCredentials && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleToggleEnable(item)}
                      className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      {item.isEnabled ? 'Nonaktifkan' : 'Aktifkan'}
                    </button>
                    <button
                      type="button"
                      disabled={!oauthReady}
                      onClick={() => void handleTestConnection(item.platform)}
                      className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                    >
                      Uji Koneksi
                    </button>
                    <button
                      type="button"
                      disabled={!oauthReady || !item.isEnabled}
                      onClick={() => void handleConnectAccount(item.platform)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                    >
                      <Link2 className="w-3.5 h-3.5" />
                      <span>{item.connectedAccounts > 0 ? 'Tambah Akun' : 'Hubungkan Akun'}</span>
                    </button>
                    {(item.platform === 'facebook' || item.platform === 'instagram') && (
                      <button
                        type="button"
                        disabled={!oauthReady || !item.isEnabled}
                        onClick={() => toggleMetaFallbackPanel(item.platform as 'facebook' | 'instagram')}
                        className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                      >
                        Hubungkan dengan ID Halaman
                      </button>
                    )}
                  </>
                )}
              </div>

              {(item.platform === 'facebook' || item.platform === 'instagram') &&
                metaFallbackPlatform === item.platform && (
                  <div className="mt-3 pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">Hubungkan dengan ID Halaman</span>
                      <button
                        type="button"
                        onClick={() => setMetaFallbackPlatform(null)}
                        className="text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
                      >
                        Tutup
                      </button>
                    </div>

                    {metaDiscoverySteps.length > 0 && (
                      <div className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                        {metaDiscoverySteps.map((step, idx) => (
                          <p key={idx}>• {step}</p>
                        ))}
                      </div>
                    )}

                    {metaPanelError && (
                      <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-[11px] text-red-700 dark:text-red-300">
                        {metaPanelError}
                      </div>
                    )}

                    {metaPanelNotice && (
                      <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-[11px] text-emerald-700 dark:text-emerald-300">
                        {metaPanelNotice}
                      </div>
                    )}

                    {metaCandidatePages.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-[11px] text-zinc-500">
                          Pilih Halaman yang terdeteksi dari otorisasi Meta Anda:
                        </p>
                        <div className="space-y-1.5 max-h-44 overflow-y-auto">
                          {metaCandidatePages.map((pg) => {
                            const checked = metaSelectedPageIds.includes(pg.id);
                            const igMissingForIgCard = item.platform === 'instagram' && !pg.instagramAccount;
                            return (
                              <label
                                key={pg.id}
                                className="flex items-start gap-2 p-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={igMissingForIgCard}
                                  onChange={(e) => {
                                    setMetaSelectedPageIds((prev) =>
                                      e.target.checked
                                        ? Array.from(new Set([...prev, pg.id]))
                                        : prev.filter((id) => id !== pg.id)
                                    );
                                  }}
                                  className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700"
                                />
                                <div className="min-w-0 flex-1">
                                  <p className="font-medium truncate">{pg.name}</p>
                                  <p className="text-[11px] text-zinc-500 font-mono-tabular">
                                    ID Halaman: {pg.id}
                                    {pg.instagramAccount
                                      ? ` · IG: ${pg.instagramAccount.username ? `@${pg.instagramAccount.username}` : pg.instagramAccount.id}`
                                      : item.platform === 'instagram'
                                      ? ' · Instagram belum terhubung ke Halaman Facebook.'
                                      : ''}
                                  </p>
                                </div>
                              </label>
                            );
                          })}
                        </div>
                        <button
                          type="button"
                          disabled={metaConnecting || metaSelectedPageIds.length === 0}
                          onClick={() =>
                            void handleConnectMetaPages({
                              platform: item.platform as 'facebook' | 'instagram',
                              pageIds: metaSelectedPageIds,
                              connectFacebook: item.platform === 'facebook',
                              connectInstagram: item.platform === 'instagram',
                            })
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                        >
                          <Link2 className="w-3.5 h-3.5" />
                          <span>{metaConnecting ? 'Menghubungkan...' : 'Hubungkan Akun'}</span>
                        </button>
                      </div>
                    )}

                    <div className="space-y-2 pt-1">
                      <label className="block text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
                        ID Halaman Facebook
                      </label>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          value={metaManualPageId}
                          onChange={(e) => setMetaManualPageId(e.target.value)}
                          placeholder="Masukkan ID Halaman Facebook (angka)"
                          className="flex-1 px-2.5 py-1.5 text-xs font-mono-tabular rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 focus:outline-none focus:ring-1 focus:ring-yellow-400"
                        />
                        <button
                          type="button"
                          disabled={metaInspecting || !metaManualPageId.trim()}
                          onClick={() =>
                            void handleInspectMetaPage(
                              item.platform as 'facebook' | 'instagram',
                              item.platform === 'instagram'
                            )
                          }
                          className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 shrink-0"
                        >
                          {metaInspecting ? 'Memeriksa...' : 'Periksa Halaman'}
                        </button>
                        <button
                          type="button"
                          disabled={metaInspecting || !metaManualPageId.trim()}
                          onClick={() =>
                            void handleInspectMetaPage(item.platform as 'facebook' | 'instagram', true)
                          }
                          className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 shrink-0"
                        >
                          Deteksi Instagram Terhubung
                        </button>
                      </div>
                      <p className="text-[11px] text-zinc-500">
                        Verifikasi dilakukan langsung di server menggunakan sesi OAuth Meta Anda. Token tidak pernah dimasukkan secara manual.
                      </p>
                    </div>

                    {metaInspectedPage && (
                      <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2.5">
                        <div className="space-y-0.5">
                          <p className="font-semibold text-xs">{metaInspectedPage.page.name}</p>
                          <p className="text-[11px] text-zinc-500 font-mono-tabular">
                            ID Halaman Facebook: {metaInspectedPage.page.id}
                          </p>
                          {metaInspectedPage.page.instagramAccount ? (
                            <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
                              Instagram Terhubung:{' '}
                              {metaInspectedPage.page.instagramAccount.username
                                ? `@${metaInspectedPage.page.instagramAccount.username}`
                                : metaInspectedPage.page.instagramAccount.id}
                            </p>
                          ) : (
                            <p className="text-[11px] text-zinc-500">
                              Instagram belum terhubung ke Halaman Facebook.
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap gap-2">
                          {item.platform === 'facebook' && metaInspectedPage.canConnectFacebook && (
                            <button
                              type="button"
                              disabled={metaConnecting}
                              onClick={() =>
                                void handleConnectMetaPages({
                                  platform: 'facebook',
                                  pageIds: [metaInspectedPage.page.id],
                                  connectFacebook: true,
                                  connectInstagram: false,
                                })
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                            >
                              <Link2 className="w-3.5 h-3.5" />
                              <span>{metaConnecting ? 'Menghubungkan...' : 'Hubungkan Akun'}</span>
                            </button>
                          )}

                          {item.platform === 'instagram' && metaInspectedPage.canConnectInstagram && (
                            <button
                              type="button"
                              disabled={metaConnecting}
                              onClick={() =>
                                void handleConnectMetaPages({
                                  platform: 'instagram',
                                  pageIds: [metaInspectedPage.page.id],
                                  connectFacebook: false,
                                  connectInstagram: true,
                                })
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                            >
                              <Link2 className="w-3.5 h-3.5" />
                              <span>{metaConnecting ? 'Menghubungkan...' : 'Hubungkan Akun'}</span>
                            </button>
                          )}

                          {item.platform === 'facebook' && metaInspectedPage.canConnectInstagram && (
                            <button
                              type="button"
                              disabled={metaConnecting}
                              onClick={() =>
                                void handleConnectMetaPages({
                                  platform: 'facebook',
                                  pageIds: [metaInspectedPage.page.id],
                                  connectFacebook: true,
                                  connectInstagram: true,
                                })
                              }
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                            >
                              <span>Hubungkan Facebook & Instagram</span>
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
            </div>
          ))}
          </div>
        )}
      </section>

      {/* Section 2: Muse AI Agent REST API & Workflow */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <Bot className="w-4 h-4 text-zinc-500" />
            <span>Integrasi Agen AI Muse (REST API v1)</span>
          </h2>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <button
              type="button"
              onClick={() => void copyValue(museSetupInstructions, 'muse-guide')}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 font-semibold"
            >
              {copiedText === 'muse-guide' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedText === 'muse-guide' ? 'Panduan Tersalin' : 'Salin Panduan Setup Muse'}</span>
            </button>
            <button
              type="button"
              disabled={testingMuse}
              onClick={() => void handleTestMuseEndpoint()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-50"
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{testingMuse ? 'Menguji...' : 'Uji Endpoint Agen'}</span>
            </button>
            <a
              href="/api/v1/openapi.json"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-zinc-600 dark:text-zinc-300 hover:underline"
            >
              <span>OpenAPI 3.1 JSON</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </div>

        {/* Visual Integration Workflow + Copyable Base URL */}
        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <div className="space-y-1">
            <p className="text-xs font-semibold">Alur Kerja Bot Telegram Bersama ↔ Muse ↔ ClipMedia</p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Satu Bot Telegram digunakan bersama: Muse menangani pesan masuk secara independen, sementara ClipMedia menerima video, judul, caption, tagar, tags, dan instruksi via REST API serta mengirim notifikasi status keluar melalui Telegram Bot API (tanpa mengubah webhook).
            </p>
          </div>

          <div className="flex flex-col lg:flex-row items-stretch lg:items-center gap-2.5">
            {[
              {
                icon: MessageSquare,
                title: 'Bot Telegram Bersama',
                sub: 'Masuk ke Muse · Notifikasi keluar dari ClipMedia',
              },
              {
                icon: Bot,
                title: 'Muse AI Agent',
                sub: 'Clipping, subtitle, judul, tagar & tags',
              },
              {
                icon: Server,
                title: 'ClipMedia REST API',
                sub: 'R2 upload, antrean otomatis & notifikasi',
              },
              {
                icon: PlaySquare,
                title: 'Platform Sosial',
                sub: 'YouTube, TikTok, IG, FB Reels',
              },
            ].map((node, idx, arr) => {
              const Icon = node.icon;
              return (
                <div key={node.title} className="flex-1 flex flex-col lg:flex-row items-center gap-2.5">
                  <div className="w-full flex-1 p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-1">
                    <div className="flex items-center gap-2 text-xs font-semibold">
                      <Icon className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400 shrink-0" />
                      <span>{node.title}</span>
                    </div>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{node.sub}</p>
                  </div>
                  {idx < arr.length - 1 && (
                    <ArrowLeftRight className="w-4 h-4 text-zinc-400 shrink-0 rotate-90 lg:rotate-0" />
                  )}
                </div>
              );
            })}
          </div>

          {/* Copyable Base URLs */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-zinc-200 dark:border-zinc-800 text-xs">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">REST API Base URL (Preview Saat Ini)</span>
                <button
                  type="button"
                  onClick={() => void copyValue(previewApiBaseUrl, 'api-preview-base')}
                  className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                >
                  {copiedText === 'api-preview-base' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedText === 'api-preview-base' ? 'Tersalin' : 'Salin Base URL'}</span>
                </button>
              </div>
              <p className="font-mono-tabular text-[11px] p-2 rounded bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 break-all">
                {previewApiBaseUrl}
              </p>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-zinc-500">REST API Base URL (Produksi — Opsional)</span>
                {trustedExternalOrigin && (
                  <button
                    type="button"
                    onClick={() => void copyValue(`${trustedExternalOrigin}/api/v1`, 'api-prod-base')}
                    className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                  >
                    {copiedText === 'api-prod-base' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedText === 'api-prod-base' ? 'Tersalin' : 'Salin URL Produksi'}</span>
                  </button>
                )}
              </div>
              <p className="font-mono-tabular text-[11px] p-2 rounded bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 break-all text-zinc-600 dark:text-zinc-400">
                {trustedExternalOrigin
                  ? `${trustedExternalOrigin}/api/v1`
                  : 'Opsional saat preview — atur URL Produksi di Pengaturan setelah deploy.'}
              </p>
            </div>
          </div>

          {museTestResult && (
            <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 text-xs space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">Hasil Uji Kesiapan Endpoint Muse</span>
                <span
                  className={
                    museTestResult.ok
                      ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                      : 'text-amber-700 dark:text-yellow-400 font-medium'
                  }
                >
                  {museTestResult.ok ? 'Siap Menerima Agen' : 'Perlu API Key Aktif'}
                </span>
              </div>
              <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{museTestResult.message}</p>
              <p className="text-[11px] text-zinc-500 font-mono-tabular">
                API Key Aktif: {museTestResult.activeApiKeys} · Akun Sosial Terhubung: {museTestResult.connectedAccounts} ·
                Platform Aktif: {museTestResult.enabledPlatforms} · Webhook Aktif: {museTestResult.enabledWebhooks}
              </p>
            </div>
          )}
        </div>

        {/* Interactive API Documentation & Examples */}
        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3.5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h3 className="text-xs font-semibold flex items-center gap-2">
              <BookOpen className="w-3.5 h-3.5 text-zinc-500" />
              <span>Dokumentasi & Contoh Request REST API</span>
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: 'presign', label: 'Upload R2' },
                  { id: 'publish', label: 'Publish' },
                  { id: 'schedule', label: 'Jadwal' },
                  { id: 'accounts', label: 'Akun' },
                  { id: 'jobs', label: 'Status & Retry' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveDocTab(tab.id)}
                  className={`px-2.5 py-1 text-[11px] font-medium rounded-md border ${
                    activeDocTab === tab.id
                      ? 'bg-yellow-400/20 border-yellow-400 text-zinc-950 dark:text-yellow-300'
                      : 'border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="font-semibold">{docExamples[activeDocTab].title}</p>
                <p className="text-[11px] text-zinc-500 font-mono-tabular">
                  {docExamples[activeDocTab].method} {docExamples[activeDocTab].path} · Scope:{' '}
                  {docExamples[activeDocTab].scope}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void copyValue(docExamples[activeDocTab].code, `doc-${activeDocTab}`)}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                {copiedText === `doc-${activeDocTab}` ? (
                  <Check className="w-3 h-3 text-emerald-600" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
                <span>{copiedText === `doc-${activeDocTab}` ? 'Tersalin' : 'Salin Contoh'}</span>
              </button>
            </div>
            <pre className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono-tabular overflow-x-auto leading-relaxed">
              {docExamples[activeDocTab].code}
            </pre>
          </div>
        </div>

        <ApiKeyManager
          timezone={timezone}
          groups={groups}
          title="Manajemen API Key Muse & Log Aktivitas"
          subtitle="Kelola API Key REST API v1 dengan filter status, pencabutan langsung, penghapusan permanen kunci nonaktif, dan riwayat audit persisten."
        />
      </section>

      {/* Section 3: Telegram Bot Outgoing Notifications (Shared with Muse) */}
      <section className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-zinc-500" />
              <span>Bot Telegram (Notifikasi Keluar Bersama Muse)</span>
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Opsional hingga bot dihubungkan. ClipMedia hanya mengirim notifikasi keluar melalui Telegram Bot API dan tidak menyentuh webhook Telegram milik Muse.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <StatusIndicator status={telegramConfig?.connectionStatus || 'Not Configured'} />
            {telegramConfig?.configured && (
              <button
                type="button"
                onClick={() => void handleDeleteTelegramConfig()}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:text-red-600 dark:hover:text-red-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Putuskan Bot</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left: Bot Token, Chat ID & Verification Controls */}
          <form
            onSubmit={handleSaveTelegram}
            className="lg:col-span-5 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold flex items-center gap-2">
                <Send className="w-3.5 h-3.5 text-zinc-500" />
                <span>Kredensial Bot Telegram</span>
              </h3>
              <span className="text-[11px] text-zinc-500 flex items-center gap-1">
                <Shield className="w-3 h-3" />
                <span>AES-256-GCM</span>
              </span>
            </div>

            <div>
              <label className="block text-xs font-medium mb-1">Bot Token Telegram (Opsional)</label>
              <input
                type="password"
                value={tgBotTokenInput}
                onChange={(e) => setTgBotTokenInput(e.target.value)}
                placeholder={
                  telegramConfig?.hasBotToken
                    ? `Tersimpan: ${telegramConfig.botTokenMasked} (kosongkan jika tidak diubah)`
                    : 'Contoh: 123456789:AAH...'
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>

            <div>
              <label className="block text-xs font-medium mb-1">Chat ID Target Notifikasi</label>
              <input
                type="text"
                value={tgChatIdInput}
                onChange={(e) => setTgChatIdInput(e.target.value)}
                placeholder="Contoh: -1001234567890 atau 123456789"
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
              <p className="text-[11px] text-zinc-500 mt-1">
                Gunakan Chat ID grup/channel atau user ID yang sama dengan bot Muse Anda.
              </p>
            </div>

            <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={tgEnabledInput}
                onChange={(e) => setTgEnabledInput(e.target.checked)}
              />
              <span>Aktifkan pengiriman notifikasi keluar Telegram</span>
            </label>

            {telegramConfig?.configured && (
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[11px] space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Identitas Bot</span>
                  <span className="font-mono-tabular font-medium">
                    {telegramConfig.botUsername || telegramConfig.botName || 'Belum diuji'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Target Chat</span>
                  <span className="font-mono-tabular font-medium">
                    {telegramConfig.chatTitle || telegramConfig.chatId}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Terakhir Diuji</span>
                  <span className="font-mono-tabular">
                    {formatDateId(telegramConfig.lastTestedAt, timezone)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Notifikasi Terakhir</span>
                  <span className="font-mono-tabular">
                    {formatDateId(telegramConfig.lastNotifiedAt, timezone)}
                  </span>
                </div>
              </div>
            )}

            {telegramConfig?.lastError && (
              <p className="text-[11px] text-red-600 dark:text-red-400 leading-relaxed">
                {telegramConfig.lastError}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="submit"
                disabled={savingTelegram || (!telegramConfig?.hasBotToken && !tgBotTokenInput.trim())}
                className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
              >
                {savingTelegram ? 'Menyimpan...' : 'Simpan Konfigurasi'}
              </button>
              <button
                type="button"
                disabled={testingTelegram || !telegramConfig?.configured}
                onClick={() => void handleTestTelegramConnection()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testingTelegram ? 'animate-spin' : ''}`} />
                <span>{testingTelegram ? 'Menguji...' : 'Uji Koneksi Bot'}</span>
              </button>
              <button
                type="button"
                disabled={sendingTgTestMsg || !telegramConfig?.configured}
                onClick={() => void handleSendTelegramTestMessage()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{sendingTgTestMsg ? 'Mengirim...' : 'Kirim Pesan Uji'}</span>
              </button>
            </div>
          </form>

          {/* Right: 7 Notification Type Toggles + Delivery Logs */}
          <div className="lg:col-span-7 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold flex items-center gap-2">
                <Bell className="w-3.5 h-3.5 text-zinc-500" />
                <span>Jenis Notifikasi Telegram (Aktifkan / Nonaktifkan Per Event)</span>
              </h3>
              <span className="text-[11px] font-mono-tabular text-zinc-500">
                {Object.values(tgNotifications).filter(Boolean).length}/7 aktif
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {TELEGRAM_NOTIFICATION_OPTIONS.map((opt) => (
                <label
                  key={opt.key}
                  className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-start gap-2.5 cursor-pointer hover:border-zinc-300 dark:hover:border-zinc-700"
                >
                  <input
                    type="checkbox"
                    checked={tgNotifications[opt.key]}
                    onChange={() => void handleToggleTelegramPref(opt.key)}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-xs font-semibold">{opt.label}</p>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
                      {opt.description}
                    </p>
                  </div>
                </label>
              ))}
            </div>

            <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold">Log Aktivitas & Notifikasi Telegram</p>
                <span className="text-[11px] text-zinc-500 font-mono-tabular">
                  {telegramLogs.length} catatan terbaru
                </span>
              </div>
              {telegramLogs.length === 0 ? (
                <p className="text-xs text-zinc-500 py-2">
                  Belum ada aktivitas pengiriman Telegram. Simpan Bot Token dan Chat ID lalu klik Uji Koneksi Bot atau Kirim Pesan Uji.
                </p>
              ) : (
                <div className="max-h-48 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800 text-[11px]">
                  {telegramLogs.map((log) => (
                    <div key={log.id} className="py-2 flex items-start justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 font-medium">
                          <span>{TELEGRAM_EVENT_LABELS[log.event_type] || log.event_type}</span>
                          <span className="text-zinc-400 font-mono-tabular">
                            · {formatDateId(log.created_at, timezone)}
                          </span>
                        </div>
                        <p className="text-zinc-600 dark:text-zinc-400 truncate">{log.message_preview}</p>
                        {log.error_message && (
                          <p className="text-red-600 dark:text-red-400">{log.error_message}</p>
                        )}
                      </div>
                      <span
                        className={`font-mono-tabular shrink-0 ${
                          log.status === 'success'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : log.status === 'failed'
                            ? 'text-red-500'
                            : 'text-zinc-500'
                        }`}
                      >
                        {log.status === 'success'
                          ? `OK${log.telegram_message_id ? ` #${log.telegram_message_id}` : ''}`
                          : log.status === 'failed'
                          ? `Gagal (${log.http_status ?? '-'})`
                          : 'Dilewati'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Telegram Multi-Agent Router (Phase 3 — Inactive by default until controlled migration) */}
        <TelegramRouterSettingsCard timezone={timezone} />
      </section>

      {/* Section 4: Outbound Signed Webhooks */}
      <section className="space-y-4">
        <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-start gap-3">
          <Webhook className="w-4 h-4 text-zinc-500 shrink-0 mt-0.5" />
          <div className="text-xs space-y-1">
            <p className="font-semibold">Outbound Webhook Bertanda Tangan (HTTP Callback ke Muse)</p>
            <p className="text-zinc-600 dark:text-zinc-400">
              Selain notifikasi langsung ke Telegram, Anda juga dapat mendaftarkan URL webhook HTTPS milik Muse untuk menerima payload JSON bertanda tangan <span className="font-mono-tabular">X-ClipMedia-Signature</span> (<span className="font-mono-tabular">publishing.completed</span>, <span className="font-mono-tabular">publishing.failed</span>, <span className="font-mono-tabular">publishing.partially_completed</span>, <span className="font-mono-tabular">scheduled.created</span>).
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <form
            onSubmit={handleCreateWebhook}
            className="lg:col-span-5 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4"
          >
            <h3 className="text-xs font-semibold flex items-center gap-2">
              <Webhook className="w-3.5 h-3.5" />
              <span>Tambah Endpoint Webhook</span>
            </h3>

            {createdWhSecretOnce && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-yellow-950/30 border border-amber-300 dark:border-yellow-800 space-y-1">
                <p className="text-[11px] font-semibold">Secret Penandatanganan HMAC (simpan sekarang):</p>
                <code className="text-[11px] font-mono-tabular break-all block">{createdWhSecretOnce}</code>
              </div>
            )}

            <div>
              <label className="block text-xs font-medium mb-1">Nama Webhook</label>
              <input
                type="text"
                required
                value={whName}
                onChange={(e) => setWhName(e.target.value)}
                placeholder="Muse Notifier"
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">URL Tujuan (HTTPS)</label>
              <input
                type="url"
                required
                value={whUrl}
                onChange={(e) => setWhUrl(e.target.value)}
                placeholder="https://muse.domain-anda.com/webhooks/clipmedia"
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1.5">Event yang Dikirim</label>
              <div className="space-y-1">
                {WEBHOOK_EVENTS.map((ev) => (
                  <label key={ev} className="flex items-center gap-2 text-xs font-mono-tabular cursor-pointer">
                    <input
                      type="checkbox"
                      checked={whEvents.includes(ev)}
                      onChange={() =>
                        setWhEvents((prev) =>
                          prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]
                        )
                      }
                    />
                    <span>{ev}</span>
                  </label>
                ))}
              </div>
            </div>
            <button
              type="submit"
              disabled={!whName.trim() || !whUrl.trim() || whEvents.length === 0}
              className="w-full py-2 px-3 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-yellow-400 text-white dark:text-zinc-950 disabled:opacity-50"
            >
              Simpan Webhook
            </button>
          </form>

          <div className="lg:col-span-7 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
            <h3 className="text-xs font-semibold">Endpoint & Riwayat Pengiriman Webhook</h3>
            {webhooks.length === 0 ? (
              <p className="text-xs text-zinc-500">Belum ada webhook terdaftar.</p>
            ) : (
              <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {webhooks.map((w) => (
                  <div key={w.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{w.name}</p>
                      <p className="text-zinc-500 font-mono-tabular truncate">{w.url}</p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleToggleWebhookEnabled(w)}
                        className="px-2.5 py-1 rounded border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        {w.is_enabled ? 'Nonaktifkan' : 'Aktifkan'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleTestWebhook(w.id)}
                        className="px-2.5 py-1 rounded border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        Uji
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteWebhook(w.id)}
                        className="p-1 text-zinc-500 hover:text-red-500"
                        aria-label="Hapus Webhook"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {deliveries.length > 0 && (
              <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-1.5">
                <p className="text-xs font-semibold">Riwayat Pengiriman Terbaru</p>
                <div className="max-h-40 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800 text-[11px] font-mono-tabular">
                  {deliveries.map((d) => (
                    <div key={d.id} className="py-1.5 flex items-center justify-between gap-2">
                      <span className="truncate">
                        {d.endpoint_name} · {d.event_type}
                      </span>
                      <span className={d.success ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}>
                        {d.success ? `OK (${d.response_status})` : `Gagal (${d.response_status ?? '-'})`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Configure Credentials Modal */}
      {editingPlatform && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveCredentials}
            className="w-full max-w-lg rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-6 space-y-4 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <PlatformIcon platform={editingPlatform.platform} className="w-5 h-5" />
                <h3 className="text-base font-bold">Konfigurasi {editingPlatform.label}</h3>
              </div>
              <a
                href={editingPlatform.consoleUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-yellow-400 hover:underline"
              >
                <span>Buka Konsol Developer</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs space-y-1.5">
              <p className="font-semibold">Langkah Pengaturan:</p>
              <ol className="list-decimal list-inside space-y-1 text-zinc-600 dark:text-zinc-400">
                {(Array.isArray(editingPlatform.setupSteps) ? editingPlatform.setupSteps : []).map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <p className="pt-1 font-semibold">Izin Wajib (Scopes):</p>
              <p className="font-mono-tabular text-[11px] text-zinc-500">
                {(Array.isArray(editingPlatform.requiredScopes) ? editingPlatform.requiredScopes : []).join(', ')}
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium mb-1">
                {editingPlatform.clientIdLabel}
              </label>
              <input
                type="text"
                required={!editingPlatform.hasCredentials}
                value={clientIdInput}
                onChange={(e) => setClientIdInput(e.target.value)}
                placeholder={
                  editingPlatform.hasCredentials
                    ? `Tersimpan: ${editingPlatform.clientIdMasked} (kosongkan jika tidak diubah)`
                    : 'Masukkan Client ID / App ID'
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>

            <div>
              <label className="block text-xs font-medium mb-1">
                {editingPlatform.clientSecretLabel}
              </label>
              <input
                type="password"
                required={!editingPlatform.hasCredentials}
                value={clientSecretInput}
                onChange={(e) => setClientSecretInput(e.target.value)}
                placeholder={
                  editingPlatform.hasCredentials
                    ? `Tersimpan: ${editingPlatform.clientSecretMasked} (kosongkan jika tidak diubah)`
                    : 'Masukkan Client Secret / App Secret'
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>

            <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={enabledInput}
                onChange={(e) => setEnabledInput(e.target.checked)}
              />
              <span>Aktifkan integrasi ini</span>
            </label>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingPlatform(null)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
              >
                Simpan Terenkripsi
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
