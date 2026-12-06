import { useEffect, useState } from 'react';
import { apiRequest, setAuthToken, setUnauthorizedHandler } from './api';
import { AuthGate } from './components/AuthGate';
import { SidebarLayout } from './components/SidebarLayout';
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
      setSessionNotice(msg || 'Sesi Super Admin telah berakhir. Silakan masuk kembali.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const loadAuthStatus = async () => {
    try {
      const status = await apiRequest<AuthStatusResponse>('/api/auth/status');
      if (status.token) {
        setAuthToken(status.token);
      }
      setAuthStatus(status);
      setProfile(status.authenticated ? status.profile : null);
    } catch {
      setAuthStatus({
        initialized: true,
        authenticated: false,
        profile: null,
        authMode: 'supabase',
        publicRegistrationEnabled: false,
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

  useEffect(() => {
    void loadAuthStatus();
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
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local session state even if network request fails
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
        initialized={authStatus.initialized}
        sessionNotice={sessionNotice}
        infra={authStatus.infra}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onAuthenticated={(p) => {
          setSessionNotice(null);
          setProfile(p);
          setAuthStatus((prev) => (prev ? { ...prev, initialized: true, authenticated: true, profile: p } : prev));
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
