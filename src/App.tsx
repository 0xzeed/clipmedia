import { Component, type ErrorInfo, type ReactNode, useEffect, useState } from 'react';
import { apiRequest, setAuthToken, setUnauthorizedHandler } from './api';
import { AuthGate } from './components/AuthGate';
import { SidebarLayout } from './components/SidebarLayout';
import {
  fetchVerifiedSuperAdminProfileDirect,
  getBrowserSupabaseClient,
  initBrowserSupabaseClient,
} from './lib/supabaseClient';
import { AccountsPage } from './pages/AccountsPage';
import { AgentsPage } from './pages/AgentsPage';
import { ContentCalendarPage } from './pages/ContentCalendarPage';
import { ContentPipelinePage } from './pages/ContentPipelinePage';
import { DashboardPage } from './pages/DashboardPage';
import { HistoryPage } from './pages/HistoryPage';
import { IntegrationsPage } from './pages/IntegrationsPage';
import { PrivacyPage, TermsPage } from './pages/LegalPages';
import { MediaLibraryPage } from './pages/MediaLibraryPage';
import { ProductionMonitorPage } from './pages/ProductionMonitorPage';
import { QueuePage } from './pages/QueuePage';
import { SettingsPage } from './pages/SettingsPage';
import { UploadPage } from './pages/UploadPage';
import type { AuthStatusResponse, PageId, UserProfile } from './types';

type PublicLegalRoute = 'terms' | 'privacy' | null;

function getPublicLegalRoute(pathname: string): PublicLegalRoute {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/terms') return 'terms';
  if (normalized === '/privacy') return 'privacy';
  return null;
}

interface ErrorBoundaryProps {
  pageKey: string;
  onResetToDashboard: () => void;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class PageErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'Terjadi kesalahan rendering pada halaman ini.',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ClipMedia UI ErrorBoundary]', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (prevProps.pageKey !== this.props.pageKey && this.state.hasError) {
      this.setState({ hasError: false, message: '' });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="p-6 rounded-xl bg-white dark:bg-zinc-900 border border-red-200 dark:border-red-900 space-y-3 max-w-xl">
          <h2 className="text-sm font-bold text-red-700 dark:text-red-400">
            Halaman Gagal Ditampilkan
          </h2>
          <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
            {this.state.message}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
            >
              Coba Lagi
            </button>
            <button
              type="button"
              onClick={this.props.onResetToDashboard}
              className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              Kembali ke Dasbor
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const [activePage, setActivePage] = useState<PageId>('dashboard');
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem('clipmedia_theme') || window.localStorage.getItem('clipflow_theme');
      if (saved === 'light' || saved === 'dark') return saved;
    }
    return 'dark';
  });
  const [publicRoute, setPublicRoute] = useState<PublicLegalRoute>(() =>
    typeof window !== 'undefined' ? getPublicLegalRoute(window.location.pathname) : null
  );
  const [appName, setAppName] = useState('ClipMedia');
  const [timezone, setTimezone] = useState('Asia/Jakarta');
  const [historyAccountFilter, setHistoryAccountFilter] = useState<string>('all');

  const navigatePublic = (path: '/' | '/terms' | '/privacy') => {
    if (typeof window !== 'undefined' && window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
    setPublicRoute(getPublicLegalRoute(path));
  };

  useEffect(() => {
    const onPopState = () => {
      setPublicRoute(getPublicLegalRoute(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (!publicRoute) {
      document.title = 'ClipMedia — Auto Publisher Multi-Platform';
    }
  }, [publicRoute]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      window.localStorage.setItem('clipmedia_theme', theme);
    } catch {
      // Ignore storage failure
    }
  }, [theme]);

  useEffect(() => {
    setUnauthorizedHandler((msg) => {
      setAuthToken(null);
      setProfile(null);
      const sb = getBrowserSupabaseClient();
      if (sb) {
        void sb.auth.signOut().catch(() => undefined);
      }
      setSessionNotice(msg || 'Sesi Super Admin telah berakhir. Silakan masuk kembali.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | null = null;

    const bootstrapAuth = async () => {
      try {
        // 1. Load public Supabase config & infra status (never queries protected profiles before auth)
        const status = await apiRequest<AuthStatusResponse>('/api/auth/status');
        if (!active) return;

        const supabase = initBrowserSupabaseClient(status.supabaseUrl, status.supabaseAnonKey);

        if (supabase) {
          // 2. Keep in-memory token synced with Supabase Auth session refreshes & sign-outs
          const { data: listener } = supabase.auth.onAuthStateChange((event, session) => {
            if (!active) return;
            if (event === 'SIGNED_OUT' || !session?.access_token) {
              setAuthToken(null);
              if (event === 'SIGNED_OUT') {
                setProfile(null);
              }
              return;
            }
            setAuthToken(session.access_token);
          });
          unsubscribe = () => listener.subscription.unsubscribe();

          // 3. Restore persisted Supabase session across page reloads and verify profile directly via SDK under RLS
          const { data: sessionData } = await supabase.auth.getSession();
          const currentSession = sessionData.session;

          if (currentSession?.access_token && currentSession.user?.id) {
            const directResult = await fetchVerifiedSuperAdminProfileDirect(
              supabase,
              currentSession.user.id
            );
            if (!active) return;

            if (directResult.ok) {
              setAuthToken(currentSession.access_token);
              setProfile(directResult.profile);
              setAuthStatus({
                ...status,
                authenticated: true,
                profile: directResult.profile,
              });
              return;
            }

            // Persisted session is expired, revoked, or no longer an active Super Admin — clear it cleanly
            setAuthToken(null);
            await supabase.auth.signOut().catch(() => undefined);
            if (!active) return;
            if (directResult.status === 403) {
              setSessionNotice(directResult.message);
            }
          }
        }

        if (!active) return;
        setAuthToken(null);
        setProfile(null);
        setAuthStatus({
          ...status,
          authenticated: false,
          profile: null,
        });
      } catch {
        if (!active) return;
        setAuthToken(null);
        setProfile(null);
        setAuthStatus({
          authenticated: false,
          profile: null,
          authMode: 'supabase',
          publicRegistrationEnabled: false,
          supabaseUrl: null,
          supabaseAnonKey: null,
          supabaseAuthConfigured: false,
          supabaseProjectHost: null,
          supabaseUrlError: null,
          baseUrl: window.location.origin,
          previewOrigin: window.location.origin,
          productionUrl: null,
          infra: {
            supabaseConfigured: false,
            r2Configured: false,
            encryptionKeyConfigured: false,
            cronSecretConfigured: false,
            missingMandatoryVars: [],
          },
        });
      }
    };

    void bootstrapAuth();

    return () => {
      active = false;
      if (unsubscribe) unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!profile) return;
    apiRequest<{ settings?: { app_name?: string; timezone?: string } }>('/api/settings')
      .then((res) => {
        if (res.settings?.app_name) setAppName(res.settings.app_name);
        if (res.settings?.timezone) setTimezone(res.settings.timezone);
      })
      .catch(() => undefined);
  }, [profile]);

  const handleLogout = async () => {
    const sb = getBrowserSupabaseClient();
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Best-effort server token cache eviction & legacy cookie cleanup
    }
    if (sb) {
      await sb.auth.signOut().catch(() => undefined);
    }
    setAuthToken(null);
    setProfile(null);
    setSessionNotice(null);
    setAuthStatus((prev) => (prev ? { ...prev, authenticated: false, profile: null } : prev));
  };

  if (publicRoute === 'terms') {
    return (
      <TermsPage
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onNavigate={navigatePublic}
        isAuthenticated={Boolean(profile)}
      />
    );
  }

  if (publicRoute === 'privacy') {
    return (
      <PrivacyPage
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onNavigate={navigatePublic}
        isAuthenticated={Boolean(profile)}
      />
    );
  }

  if (!authStatus) {
    return (
      <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 text-zinc-500 flex items-center justify-center text-sm">
        Memuat ClipMedia...
      </div>
    );
  }

  if (!profile) {
    return (
      <AuthGate
        supabaseUrl={authStatus.supabaseUrl}
        supabaseAnonKey={authStatus.supabaseAnonKey}
        supabaseAuthConfigured={authStatus.supabaseAuthConfigured}
        supabaseProjectHost={authStatus.supabaseProjectHost}
        supabaseUrlError={authStatus.supabaseUrlError}
        sessionNotice={sessionNotice}
        infra={authStatus.infra}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onNavigatePublic={navigatePublic}
        onAuthenticated={(p, prodUrl) => {
          setSessionNotice(null);
          setProfile(p);
          setAuthStatus((prev) =>
            prev
              ? {
                  ...prev,
                  authenticated: true,
                  profile: p,
                  productionUrl: prodUrl ?? prev.productionUrl,
                }
              : prev
          );
        }}
      />
    );
  }

  return (
    <SidebarLayout
      activePage={activePage}
      onNavigate={setActivePage}
      profile={profile}
      appName={appName}
      theme={theme}
      onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
      onLogout={() => void handleLogout()}
    >
      <PageErrorBoundary pageKey={activePage} onResetToDashboard={() => setActivePage('dashboard')}>
        {activePage === 'dashboard' && <DashboardPage onNavigate={setActivePage} timezone={timezone} />}
        {activePage === 'pipeline' && <ContentPipelinePage onNavigate={setActivePage} timezone={timezone} />}
        {activePage === 'calendar' && <ContentCalendarPage onNavigate={setActivePage} timezone={timezone} />}
        {activePage === 'production-monitor' && (
          <ProductionMonitorPage onNavigate={setActivePage} timezone={timezone} />
        )}
        {activePage === 'media' && <MediaLibraryPage onNavigate={setActivePage} timezone={timezone} />}
        {activePage === 'upload' && <UploadPage onNavigate={setActivePage} timezone={timezone} />}
        {activePage === 'queue' && <QueuePage timezone={timezone} />}
        {activePage === 'accounts' && (
          <AccountsPage
            onNavigate={setActivePage}
            onViewAccountHistory={(accountId) => {
              setHistoryAccountFilter(accountId);
              setActivePage('history');
            }}
            timezone={timezone}
          />
        )}
        {activePage === 'agents' && <AgentsPage timezone={timezone} onNavigate={setActivePage} />}
        {activePage === 'history' && (
          <HistoryPage timezone={timezone} initialAccountId={historyAccountFilter} />
        )}
        {activePage === 'integrations' && (
          <IntegrationsPage
            baseUrl={authStatus.previewOrigin || authStatus.baseUrl}
            timezone={timezone}
            onNavigate={setActivePage}
          />
        )}
        {activePage === 'settings' && (
          <SettingsPage
            theme={theme}
            onChangeTheme={setTheme}
            onSettingsUpdated={(name, tz, prodUrl) => {
              setAppName(name);
              setTimezone(tz);
              setAuthStatus((prev) => (prev ? { ...prev, productionUrl: prodUrl } : prev));
            }}
          />
        )}
      </PageErrorBoundary>
    </SidebarLayout>
  );
}
