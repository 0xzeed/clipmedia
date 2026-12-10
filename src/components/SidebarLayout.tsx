import { useState } from 'react';
import {
  Bot,
  Clapperboard,
  FolderOpen,
  History,
  LayoutDashboard,
  ListTodo,
  LogOut,
  Menu,
  Moon,
  Play,
  Plug,
  Settings,
  Sun,
  Users,
  X,
} from 'lucide-react';
import type { PageId, UserProfile } from '../types';

interface SidebarLayoutProps {
  activePage: PageId;
  onNavigate: (page: PageId) => void;
  profile: UserProfile;
  appName: string;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onLogout: () => void;
  children: React.ReactNode;
}

const NAV_ITEMS: Array<{ id: PageId; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'dashboard', label: 'Dasbor', icon: LayoutDashboard },
  { id: 'media', label: 'Pustaka Media', icon: FolderOpen },
  { id: 'upload', label: 'Konten', icon: Clapperboard },
  { id: 'queue', label: 'Antrean', icon: ListTodo },
  { id: 'accounts', label: 'Akun', icon: Users },
  { id: 'agents', label: 'AI Agents', icon: Bot },
  { id: 'history', label: 'Riwayat', icon: History },
  { id: 'integrations', label: 'Integrasi', icon: Plug },
  { id: 'settings', label: 'Pengaturan', icon: Settings },
];

export function SidebarLayout({
  activePage,
  onNavigate,
  profile,
  appName,
  theme,
  onToggleTheme,
  onLogout,
  children,
}: SidebarLayoutProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const activeLabel = NAV_ITEMS.find((n) => n.id === activePage)?.label || 'Dasbor';

  const handleNav = (id: PageId) => {
    onNavigate(id);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:w-[252px] lg:flex-col lg:fixed lg:inset-y-0 border-r border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/70">
        <div className="h-14 px-5 flex items-center gap-2.5 border-b border-zinc-200 dark:border-zinc-800">
          <div className="w-7 h-7 rounded-md bg-yellow-400 text-zinc-950 flex items-center justify-center shrink-0">
            <Play className="w-3.5 h-3.5 fill-current" />
          </div>
          <span className="text-base font-bold tracking-tight truncate">{appName || 'ClipMedia'}</span>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto" aria-label="Navigasi Utama">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activePage === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNav(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-yellow-400/15 text-zinc-950 dark:text-yellow-300 border border-yellow-400/40'
                    : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/70 hover:text-zinc-900 dark:hover:text-zinc-100 border border-transparent'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-amber-600 dark:text-yellow-400' : ''}`} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
          <button
            type="button"
            onClick={onToggleTheme}
            className="w-full flex items-center justify-between px-3 py-2 text-xs font-medium rounded-lg text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/70 transition-colors"
          >
            <span className="flex items-center gap-2">
              {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              <span>{theme === 'dark' ? 'Mode Terang' : 'Mode Gelap'}</span>
            </span>
            <span className="text-[11px] font-mono-tabular text-zinc-400">
              {theme === 'dark' ? 'Gelap' : 'Terang'}
            </span>
          </button>

          <div className="px-3 py-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-semibold truncate">{profile.full_name}</p>
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">{profile.email}</p>
            </div>
            <button
              type="button"
              onClick={onLogout}
              title="Keluar"
              aria-label="Keluar"
              className="p-1.5 rounded-md text-zinc-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors shrink-0"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/50"
            onClick={() => setMobileMenuOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative w-64 max-w-[80vw] bg-white dark:bg-zinc-900 border-r border-zinc-200 dark:border-zinc-800 flex flex-col z-10">
            <div className="h-14 px-4 flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800">
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded-md bg-yellow-400 text-zinc-950 flex items-center justify-center">
                  <Play className="w-3.5 h-3.5 fill-current" />
                </div>
                <span className="text-base font-bold">{appName || 'ClipMedia'}</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 rounded-md text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activePage === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNav(item.id)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-lg ${
                      active
                        ? 'bg-yellow-400/15 text-zinc-950 dark:text-yellow-300'
                        : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
              <button
                type="button"
                onClick={onToggleTheme}
                className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium rounded-lg text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                <span>{theme === 'dark' ? 'Mode Terang' : 'Mode Gelap'}</span>
              </button>
              <button
                type="button"
                onClick={onLogout}
                className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium rounded-lg text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Keluar</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Viewport */}
      <div className="flex-1 lg:pl-[252px] flex flex-col min-w-0">
        <header className="sticky top-0 z-30 h-14 px-4 sm:px-6 border-b border-zinc-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/90 backdrop-blur flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Buka Menu"
              className="lg:hidden p-1.5 rounded-md border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-zinc-500 dark:text-zinc-400 hidden sm:inline">
                {appName || 'ClipMedia'}
              </span>
              <span className="text-zinc-400 hidden sm:inline" aria-hidden="true">
                /
              </span>
              <span className="font-semibold truncate">{activeLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => onNavigate('upload')}
              className="inline-flex items-center gap-2 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 transition-colors whitespace-nowrap shrink-0"
            >
              <Clapperboard className="w-3.5 h-3.5" />
              <span>Kelola Konten</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-[1280px] w-full mx-auto">{children}</main>
      </div>
    </div>
  );
}
