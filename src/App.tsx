import { useEffect, useState } from 'react';
import { apiRequest, setAuthToken, setUnauthorizedHandler } from './api';
import { AuthGate } from './components/AuthGate';
import { SidebarLayout } from './components/SidebarLayout';
import {
  fetchVerifiedSuperAdminProfileDirect,
  getBrowserSupabaseClient,
  initBrowserSupabaseClient,
} from './lib/supabaseClient';
import { AccountsPage } from './pages/AccountsPage';
import { DashboardPage } from './pages/DashboardPage';
import { HistoryPage } from './pages/HistoryPage';
import { IntegrationsPage } from './pages/IntegrationsPage';
import { QueuePage } from './pages/QueuePage';
import { SettingsPage } from './pages/SettingsPage';
import { UploadPage } from './pages/UploadPage';
import type { AuthStatusResponse, PageId, UserProfile } from './types';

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
  const [appName, setAppName] = useState('ClipMedia');
  const [timezone, setTimezone] = useState('Asia/Jakarta');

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
      {activePage === 'dashboard' && <DashboardPage onNavigate={setActivePage} timezone={timezone} />}
      {activePage === 'upload' && <UploadPage onNavigate={setActivePage} timezone={timezone} />}
      {activePage === 'queue' && <QueuePage timezone={timezone} />}
      {activePage === 'accounts' && <AccountsPage onNavigate={setActivePage} timezone={timezone} />}
      {activePage === 'history' && <HistoryPage timezone={timezone} />}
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
    </SidebarLayout>
  );
}
