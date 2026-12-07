import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Moon, Play, Sun } from 'lucide-react';

type LegalLangMode = 'both' | 'en' | 'id';

interface PublicLegalLayoutProps {
  activeDoc: 'terms' | 'privacy';
  titleEn: string;
  titleId: string;
  subtitleEn: string;
  subtitleId: string;
  lastUpdated: string;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onNavigate: (path: '/' | '/terms' | '/privacy') => void;
  isAuthenticated: boolean;
  children: (langMode: LegalLangMode) => ReactNode;
}

interface BilingualSectionProps {
  number: string;
  headingEn: string;
  headingId: string;
  langMode: LegalLangMode;
  en: ReactNode;
  id: ReactNode;
}

function BilingualSection({
  number,
  headingEn,
  headingId,
  langMode,
  en,
  id,
}: BilingualSectionProps) {
  const showEn = langMode === 'both' || langMode === 'en';
  const showId = langMode === 'both' || langMode === 'id';

  return (
    <section className="py-7 border-t border-zinc-200 dark:border-zinc-800 space-y-5">
      <div className="space-y-1">
        {showEn && (
          <h2 className="text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            {number}. {headingEn}
          </h2>
        )}
        {showId && (
          <h3
            className={
              showEn
                ? 'text-sm font-medium text-amber-700 dark:text-yellow-400'
                : 'text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-100'
            }
          >
            {showEn ? headingId : `${number}. ${headingId}`}
          </h3>
        )}
      </div>

      <div
        className={
          langMode === 'both'
            ? 'grid grid-cols-1 lg:grid-cols-2 gap-6 lg:gap-8'
            : 'max-w-3xl'
        }
      >
        {showEn && (
          <div className="space-y-3 text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
            {langMode === 'both' && (
              <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                English
              </p>
            )}
            {en}
          </div>
        )}
        {showId && (
          <div className="space-y-3 text-sm leading-relaxed text-zinc-700 dark:text-zinc-300">
            {langMode === 'both' && (
              <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                Bahasa Indonesia
              </p>
            )}
            {id}
          </div>
        )}
      </div>
    </section>
  );
}

function PublicLegalLayout({
  activeDoc,
  titleEn,
  titleId,
  subtitleEn,
  subtitleId,
  lastUpdated,
  theme,
  onToggleTheme,
  onNavigate,
  isAuthenticated,
  children,
}: PublicLegalLayoutProps) {
  const [langMode, setLangMode] = useState<LegalLangMode>('both');

  useEffect(() => {
    const pageLabel = activeDoc === 'terms' ? 'Terms of Service' : 'Privacy Policy';
    document.title = `${pageLabel} — ClipMedia`;
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [activeDoc]);

  const handleLinkClick = (e: React.MouseEvent<HTMLAnchorElement>, path: '/' | '/terms' | '/privacy') => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onNavigate(path);
  };

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 flex flex-col">
      {/* Three-zone top navigation bar */}
      <header className="sticky top-0 z-20 border-b border-zinc-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-950/95 backdrop-blur-sm">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3.5 sm:py-4 flex items-center justify-between gap-3 sm:gap-8">
          <a
            href="/"
            onClick={(e) => handleLinkClick(e, '/')}
            className="flex items-center gap-2.5 whitespace-nowrap shrink-0"
          >
            <div className="w-7 h-7 rounded-md bg-yellow-400 text-zinc-950 flex items-center justify-center">
              <Play className="w-3.5 h-3.5 fill-current" />
            </div>
            <span className="text-base font-bold tracking-tight">ClipMedia</span>
          </a>

          <nav className="flex items-center gap-4 sm:gap-6 text-xs sm:text-sm font-medium">
            <a
              href="/terms"
              onClick={(e) => handleLinkClick(e, '/terms')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeDoc === 'terms'
                  ? 'text-amber-700 dark:text-yellow-400 underline underline-offset-4'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline underline-offset-4'
              }`}
            >
              <span className="sm:hidden">Terms</span>
              <span className="hidden sm:inline">Terms of Service</span>
            </a>
            <a
              href="/privacy"
              onClick={(e) => handleLinkClick(e, '/privacy')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeDoc === 'privacy'
                  ? 'text-amber-700 dark:text-yellow-400 underline underline-offset-4'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline underline-offset-4'
              }`}
            >
              <span className="sm:hidden">Privacy</span>
              <span className="hidden sm:inline">Privacy Policy</span>
            </a>
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <a
              href="/"
              onClick={(e) => handleLinkClick(e, '/')}
              className="inline-flex items-center gap-1.5 px-3 sm:px-4 py-1.5 sm:py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 transition-colors whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{isAuthenticated ? 'Dashboard' : 'Login'}</span>
            </a>
          </div>
        </div>
      </header>

      <main className="flex-1">
        <div className="max-w-5xl mx-auto px-6 py-10 space-y-8">
          {/* Document header + controls toolbar */}
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <span>ClipMedia Legal Documentation</span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">Last updated: {lastUpdated}</span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div
                  className="inline-flex items-center p-1 rounded-lg bg-zinc-200/70 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
                  role="group"
                  aria-label="Language view selector"
                >
                  {(
                    [
                      { id: 'both', label: 'EN + ID' },
                      { id: 'en', label: 'English' },
                      { id: 'id', label: 'Indonesia' },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setLangMode(item.id)}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        langMode === item.id
                          ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                          : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={onToggleTheme}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
                >
                  {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                  <span>{theme === 'dark' ? 'Mode Terang' : 'Mode Gelap'}</span>
                </button>
              </div>
            </div>

            <div className="space-y-2 max-w-3xl">
              <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-balance">
                {langMode === 'id' ? titleId : titleEn}
                {langMode === 'both' && (
                  <span className="block text-xl sm:text-2xl font-semibold text-amber-700 dark:text-yellow-400 mt-1">
                    {titleId}
                  </span>
                )}
              </h1>
              {(langMode === 'both' || langMode === 'en') && (
                <p className="text-sm sm:text-base text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  {subtitleEn}
                </p>
              )}
              {(langMode === 'both' || langMode === 'id') && (
                <p className="text-sm sm:text-base text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  {subtitleId}
                </p>
              )}
            </div>
          </div>

          <article className="bg-white dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800 rounded-xl px-6 sm:px-8 py-2">
            {children(langMode)}
          </article>
        </div>
      </main>

      <footer className="border-t border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40">
        <div className="max-w-5xl mx-auto px-6 py-5 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-zinc-500 dark:text-zinc-400">
          <span>ClipMedia — Multi-Platform Short Video Publishing &amp; Scheduling Workspace</span>
          <div className="flex items-center gap-4">
            <a
              href="/terms"
              onClick={(e) => handleLinkClick(e, '/terms')}
              className="hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline underline-offset-4"
            >
              Terms of Service
            </a>
            <span aria-hidden="true">·</span>
            <a
              href="/privacy"
              onClick={(e) => handleLinkClick(e, '/privacy')}
              className="hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline underline-offset-4"
            >
              Privacy Policy
            </a>
            <span aria-hidden="true">·</span>
            <a
              href="/"
              onClick={(e) => handleLinkClick(e, '/')}
              className="hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline underline-offset-4"
            >
              {isAuthenticated ? 'Dashboard' : 'Sign In'}
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}

interface LegalRoutePageProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onNavigate: (path: '/' | '/terms' | '/privacy') => void;
  isAuthenticated: boolean;
}

export function TermsPage(props: LegalRoutePageProps) {
  return (
    <PublicLegalLayout
      activeDoc="terms"
      titleEn="Terms of Service"
      titleId="Ketentuan Layanan"
      subtitleEn="These Terms of Service govern access to and use of ClipMedia, including its web application, multi-platform publishing automation, OAuth integrations, and REST API."
      subtitleId="Ketentuan Layanan ini mengatur akses dan penggunaan ClipMedia, termasuk aplikasi web, otomasi publikasi multi-platform, integrasi OAuth, serta REST API."
      lastUpdated="December 7, 2026"
      {...props}
    >
      {(langMode) => (
        <>
          <BilingualSection
            number="1"
            headingEn="Overview of the Service"
            headingId="Ringkasan Layanan"
            langMode={langMode}
            en={
              <>
                <p>
                  ClipMedia is a private multi-platform short-form video management, scheduling, and automated publishing workspace. It allows the authorized workspace administrator to upload video assets, organize captions and publishing targets, and distribute video content to connected social media accounts on YouTube Shorts, TikTok, Facebook Reels, and Instagram Reels.
                </p>
                <p>
                  ClipMedia also provides an authenticated workspace REST API (<code className="font-mono-tabular text-xs">/api/v1</code>) for authorized automation workflows, optional signed outbound webhooks, and optional outgoing status notifications via Telegram Bot API.
                </p>
              </>
            }
            id={
              <>
                <p>
                  ClipMedia adalah ruang kerja pribadi untuk pengelolaan, penjadwalan, dan publikasi otomatis video pendek multi-platform. Aplikasi ini memungkinkan administrator ruang kerja yang berwenang untuk mengunggah aset video, mengatur takarir serta target publikasi, dan mendistribusikan konten video ke akun media sosial yang terhubung pada YouTube Shorts, TikTok, Facebook Reels, dan Instagram Reels.
                </p>
                <p>
                  ClipMedia juga menyediakan REST API ruang kerja terautentikasi (<code className="font-mono-tabular text-xs">/api/v1</code>) untuk alur otomasi yang diizinkan, webhook keluar bertanda tangan opsional, serta notifikasi status keluar opsional melalui Telegram Bot API.
                </p>
              </>
            }
          />

          <BilingualSection
            number="2"
            headingEn="Authorized Access & Workspace Administration"
            headingId="Akses Resmi & Administrasi Ruang Kerja"
            langMode={langMode}
            en={
              <>
                <p>
                  Access to the ClipMedia dashboard is restricted to the authorized Super Admin account authenticated through Supabase Authentication. Public self-registration and anonymous logins are disabled.
                </p>
                <p>
                  The workspace administrator is solely responsible for safeguarding login credentials, workspace API keys, OAuth client credentials, webhook signing secrets, and any third-party tokens configured within ClipMedia.
                </p>
              </>
            }
            id={
              <>
                <p>
                  Akses ke dasbor ClipMedia dibatasi secara khusus untuk akun Super Admin yang sah dan terautentikasi melalui Supabase Authentication. Pendaftaran publik mandiri maupun login anonim dinonaktifkan.
                </p>
                <p>
                  Administrator ruang kerja bertanggung jawab penuh menjaga kerahasiaan kredensial masuk, API key ruang kerja, kredensial klien OAuth, secret penandatanganan webhook, serta token pihak ketiga yang dikonfigurasi di dalam ClipMedia.
                </p>
              </>
            }
          />

          <BilingualSection
            number="3"
            headingEn="Third-Party Platform Integrations & OAuth Compliance"
            headingId="Integrasi Platform Pihak Ketiga & Kepatuhan OAuth"
            langMode={langMode}
            en={
              <>
                <p>
                  Connecting social media accounts in ClipMedia requires explicit OAuth 2.0 authorization granted by the account holder. ClipMedia integrates with official platform APIs:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>YouTube Shorts (YouTube Data API v3):</strong> Subject to the{' '}
                    <a
                      href="https://www.youtube.com/t/terms"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      YouTube Terms of Service
                    </a>{' '}
                    and{' '}
                    <a
                      href="https://policies.google.com/privacy"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Google Privacy Policy
                    </a>
                    .
                  </li>
                  <li>
                    <strong>TikTok (Login Kit &amp; Content Posting API):</strong> Subject to TikTok&apos;s Terms of Service, Developer Terms, and Privacy Policy. Publishing visibility and posting limits follow the authorization level and app review status granted by TikTok.
                  </li>
                  <li>
                    <strong>Facebook Reels &amp; Instagram Reels (Meta Graph API):</strong> Subject to Meta Platform Terms, Facebook Terms, and Instagram Terms of Use. Instagram publishing requires a Professional (Business or Creator) account linked to an authorized Facebook Page.
                  </li>
                </ul>
                <p>
                  By connecting any platform account, you confirm that you have the authority to manage and publish to that account and agree to comply with each platform&apos;s respective terms, content policies, and API rate limits.
                </p>
              </>
            }
            id={
              <>
                <p>
                  Menghubungkan akun media sosial di ClipMedia memerlukan otorisasi OAuth 2.0 eksplisit yang diberikan oleh pemilik akun. ClipMedia terintegrasi dengan API resmi dari masing-masing platform:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>
                    <strong>YouTube Shorts (YouTube Data API v3):</strong> Tunduk pada{' '}
                    <a
                      href="https://www.youtube.com/t/terms"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Ketentuan Layanan YouTube
                    </a>{' '}
                    dan{' '}
                    <a
                      href="https://policies.google.com/privacy"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Kebijakan Privasi Google
                    </a>
                    .
                  </li>
                  <li>
                    <strong>TikTok (Login Kit &amp; Content Posting API):</strong> Tunduk pada Ketentuan Layanan, Ketentuan Pengembang, dan Kebijakan Privasi TikTok. Visibilitas publikasi dan batas unggah mengikuti status otorisasi serta hasil peninjauan aplikasi dari TikTok.
                  </li>
                  <li>
                    <strong>Facebook Reels &amp; Instagram Reels (Meta Graph API):</strong> Tunduk pada Ketentuan Platform Meta, Ketentuan Facebook, dan Ketentuan Penggunaan Instagram. Publikasi Instagram memerlukan akun Profesional (Business atau Creator) yang tertaut ke Halaman Facebook yang berwenang.
                  </li>
                </ul>
                <p>
                  Dengan menghubungkan akun platform apa pun, Anda menyatakan memiliki wewenang sah untuk mengelola dan memublikasikan konten ke akun tersebut serta setuju mematuhi ketentuan, kebijakan konten, dan batas penggunaan API masing-masing platform.
                </p>
              </>
            }
          />

          <BilingualSection
            number="4"
            headingEn="User Content & Ownership"
            headingId="Konten Pengguna & Hak Kepemilikan"
            langMode={langMode}
            en={
              <>
                <p>
                  You retain all ownership rights to the videos, titles, captions, hashtags, tags, and metadata you upload or submit through ClipMedia. ClipMedia processes and transmits your media files solely to execute the storage, scheduling, and publishing actions you initiate directly or through your authorized REST API keys.
                </p>
                <p>
                  You represent and warrant that your content does not infringe third-party copyrights, trademarks, privacy rights, or publicity rights, and complies with applicable laws and the community guidelines of YouTube, TikTok, Facebook, and Instagram.
                </p>
              </>
            }
            id={
              <>
                <p>
                  Anda tetap memegang seluruh hak kepemilikan atas video, judul, takarir, tagar, tag, dan metadata yang Anda unggah atau kirim melalui ClipMedia. ClipMedia hanya memproses dan mengirimkan berkas media Anda untuk menjalankan penyimpanan, penjadwalan, dan publikasi yang Anda picu secara langsung maupun melalui API key resmi Anda.
                </p>
                <p>
                  Anda menyatakan dan menjamin bahwa konten Anda tidak melanggar hak cipta, merek dagang, hak privasi, atau hak publisitas pihak ketiga, serta mematuhi hukum yang berlaku dan pedoman komunitas YouTube, TikTok, Facebook, dan Instagram.
                </p>
              </>
            }
          />

          <BilingualSection
            number="5"
            headingEn="Acceptable Use & Restrictions"
            headingId="Penggunaan yang Diizinkan & Larangan"
            langMode={langMode}
            en={
              <ul className="list-disc pl-5 space-y-1.5">
                <li>Do not use ClipMedia to distribute spam, deceptive content, malware, unlawful material, or automated abuse against third-party platforms.</li>
                <li>Do not attempt to bypass OAuth authorization flows, API rate limits, or platform review restrictions.</li>
                <li>Do not share private API keys (<code className="font-mono-tabular text-xs">cf_live_*</code>) or OAuth credentials with unauthorized parties.</li>
              </ul>
            }
            id={
              <ul className="list-disc pl-5 space-y-1.5">
                <li>Dilarang menggunakan ClipMedia untuk menyebarkan spam, konten menyesatkan, malware, materi melanggar hukum, atau penyalahgunaan otomatis terhadap platform pihak ketiga.</li>
                <li>Dilarang berupaya melewati alur otorisasi OAuth, batas laju permintaan API, maupun pembatasan peninjauan platform.</li>
                <li>Dilarang membagikan API key pribadi (<code className="font-mono-tabular text-xs">cf_live_*</code>) atau kredensial OAuth kepada pihak yang tidak berwenang.</li>
              </ul>
            }
          />

          <BilingualSection
            number="6"
            headingEn="Service Availability & Third-Party Dependencies"
            headingId="Ketersediaan Layanan & Ketergantungan Pihak Ketiga"
            langMode={langMode}
            en={
              <>
                <p>
                  ClipMedia relies on external infrastructure and third-party APIs, including Supabase, Cloudflare R2 (when configured), Google/YouTube APIs, TikTok APIs, Meta Graph APIs, and optionally Telegram Bot API. ClipMedia is provided on an &ldquo;as is&rdquo; and &ldquo;as available&rdquo; basis.
                </p>
                <p>
                  Publishing jobs may fail or require re-authorization if an external platform revokes tokens, updates API endpoints, enforces quota limits, or declines media content.
                </p>
              </>
            }
            id={
              <>
                <p>
                  ClipMedia bergantung pada infrastruktur eksternal dan API pihak ketiga, termasuk Supabase, Cloudflare R2 (apabila dikonfigurasi), API Google/YouTube, API TikTok, API Meta Graph, serta secara opsional Telegram Bot API. ClipMedia disediakan sebagaimana adanya (&ldquo;as is&rdquo;) dan sebagaimana tersedia (&ldquo;as available&rdquo;).
                </p>
                <p>
                  Tugas publikasi dapat gagal atau memerlukan otorisasi ulang apabila platform eksternal mencabut token, memperbarui endpoint API, memberlakukan batas kuota, atau menolak konten media.
                </p>
              </>
            }
          />

          <BilingualSection
            number="7"
            headingEn="Disconnection, Termination & Limitation of Liability"
            headingId="Pemutusan Akses, Penghentian & Batasan Tanggung Jawab"
            langMode={langMode}
            en={
              <>
                <p>
                  The workspace administrator may disconnect connected social accounts, revoke API keys, remove Telegram or webhook configurations, or delete uploaded assets and posts at any time through the ClipMedia interface or via the respective platform&apos;s security settings.
                </p>
                <p>
                  To the maximum extent permitted by applicable law, ClipMedia and its workspace operators are not liable for any indirect, incidental, or consequential damages, account restrictions imposed by third-party social platforms, or loss of content resulting from third-party API outages or misconfiguration.
                </p>
              </>
            }
            id={
              <>
                <p>
                  Administrator ruang kerja dapat memutuskan akun sosial yang terhubung, mencabut API key, menghapus konfigurasi Telegram maupun webhook, atau menghapus aset unggahan serta postingan kapan saja melalui antarmuka ClipMedia atau pengaturan keamanan masing-masing platform.
                </p>
                <p>
                  Sejauh diizinkan oleh hukum yang berlaku, ClipMedia beserta pengelola ruang kerjanya tidak bertanggung jawab atas kerugian tidak langsung, insidental, maupun konsekuensial, pembatasan akun oleh platform media sosial pihak ketiga, atau kehilangan konten akibat gangguan API pihak ketiga maupun kesalahan konfigurasi.
                </p>
              </>
            }
          />

          <BilingualSection
            number="8"
            headingEn="Changes & Operator Contact"
            headingId="Perubahan Ketentuan & Kontak Pengelola"
            langMode={langMode}
            en={
              <p>
                These Terms of Service may be updated as ClipMedia integrations or platform requirements evolve. Any questions regarding these Terms or the operation of this ClipMedia instance should be directed to the workspace owner or system administrator managing this deployment.
              </p>
            }
            id={
              <p>
                Ketentuan Layanan ini dapat diperbarui seiring perkembangan integrasi ClipMedia atau persyaratan platform. Pertanyaan mengenai ketentuan ini atau pengoperasian instans ClipMedia ini dapat ditujukan kepada pemilik ruang kerja atau administrator sistem yang mengelola deployment ini.
              </p>
            }
          />
        </>
      )}
    </PublicLegalLayout>
  );
}

export function PrivacyPage(props: LegalRoutePageProps) {
  return (
    <PublicLegalLayout
      activeDoc="privacy"
      titleEn="Privacy Policy"
      titleId="Kebijakan Privasi"
      subtitleEn="This Privacy Policy explains what information ClipMedia collects and processes when you manage and publish video content to YouTube Shorts, TikTok, Facebook Reels, and Instagram Reels."
      subtitleId="Kebijakan Privasi ini menjelaskan informasi apa saja yang dikumpulkan dan diproses oleh ClipMedia saat Anda mengelola dan memublikasikan konten video ke YouTube Shorts, TikTok, Facebook Reels, dan Instagram Reels."
      lastUpdated="December 7, 2026"
      {...props}
    >
      {(langMode) => (
        <>
          <BilingualSection
            number="1"
            headingEn="Scope & Data Controller"
            headingId="Ruang Lingkup & Pengelola Data"
            langMode={langMode}
            en={
              <p>
                This Privacy Policy applies to the ClipMedia web application and its associated API routes. ClipMedia operates as a private publishing workspace controlled by the instance owner/administrator. No public user accounts or advertising trackers are operated on this service.
              </p>
            }
            id={
              <p>
                Kebijakan Privasi ini berlaku untuk aplikasi web ClipMedia beserta rute API terkait. ClipMedia beroperasi sebagai ruang kerja publikasi pribadi yang dikelola oleh pemilik/administrator instans. Layanan ini tidak mengoperasikan akun publik maupun pelacak periklanan.
              </p>
            }
          />

          <BilingualSection
            number="2"
            headingEn="Information We Collect and Process"
            headingId="Informasi yang Kami Kumpulkan dan Proses"
            langMode={langMode}
            en={
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  <strong>Administrator Account Data:</strong> Super Admin email address, display name, profile ID, role, and workspace settings (application name, timezone, trusted production URL) managed via Supabase Authentication and PostgreSQL.
                </li>
                <li>
                  <strong>Connected Social Account Data &amp; OAuth Tokens:</strong> When you connect YouTube, TikTok, Facebook, or Instagram via OAuth 2.0, ClipMedia retrieves and stores platform account/channel/page IDs, usernames, display names, profile picture URLs, granted scopes, token expiration times, and OAuth access/refresh tokens.
                </li>
                <li>
                  <strong>OAuth Scopes Used:</strong>
                  <ul className="list-disc pl-5 mt-1 space-y-1 text-zinc-600 dark:text-zinc-400">
                    <li>YouTube: <code className="font-mono-tabular text-xs">youtube.upload</code>, <code className="font-mono-tabular text-xs">youtube.readonly</code></li>
                    <li>TikTok: <code className="font-mono-tabular text-xs">user.info.basic</code>, <code className="font-mono-tabular text-xs">video.publish</code>, <code className="font-mono-tabular text-xs">video.upload</code></li>
                    <li>Facebook: <code className="font-mono-tabular text-xs">pages_show_list</code>, <code className="font-mono-tabular text-xs">pages_read_engagement</code>, <code className="font-mono-tabular text-xs">pages_manage_posts</code></li>
                    <li>Instagram: <code className="font-mono-tabular text-xs">instagram_basic</code>, <code className="font-mono-tabular text-xs">instagram_content_publish</code>, <code className="font-mono-tabular text-xs">pages_show_list</code></li>
                  </ul>
                </li>
                <li>
                  <strong>Video Media &amp; Publishing Metadata:</strong> Uploaded video files, file size, MIME type, SHA-256 hash, duration, video dimensions, titles, captions, hashtags, tags, privacy status, scheduled timestamps, and publishing outcome logs (status, published post URL, error details).
                </li>
                <li>
                  <strong>API Keys, Webhooks &amp; Optional Telegram Config:</strong> Workspace API key metadata (name, prefix, permissions, rate limit, SHA-256 hash), API activity logs (HTTP method, path, status code, IP address, timestamp), user-configured webhook URLs and delivery logs, and optional outgoing Telegram Bot token, target Chat ID, and notification delivery logs.
                </li>
              </ul>
            }
            id={
              <ul className="list-disc pl-5 space-y-2">
                <li>
                  <strong>Data Akun Administrator:</strong> Alamat email Super Admin, nama tampilan, ID profil, peran, serta pengaturan ruang kerja (nama aplikasi, zona waktu, URL produksi tepercaya) yang dikelola melalui Supabase Authentication dan PostgreSQL.
                </li>
                <li>
                  <strong>Data Akun Sosial Terhubung &amp; Token OAuth:</strong> Saat Anda menghubungkan YouTube, TikTok, Facebook, atau Instagram melalui OAuth 2.0, ClipMedia mengambil dan menyimpan ID akun/channel/halaman platform, username, nama tampilan, URL foto profil, cakupan izin (scopes), waktu kedaluwarsa token, serta token akses/refresh OAuth.
                </li>
                <li>
                  <strong>Cakupan Izin (OAuth Scopes) yang Digunakan:</strong>
                  <ul className="list-disc pl-5 mt-1 space-y-1 text-zinc-600 dark:text-zinc-400">
                    <li>YouTube: <code className="font-mono-tabular text-xs">youtube.upload</code>, <code className="font-mono-tabular text-xs">youtube.readonly</code></li>
                    <li>TikTok: <code className="font-mono-tabular text-xs">user.info.basic</code>, <code className="font-mono-tabular text-xs">video.publish</code>, <code className="font-mono-tabular text-xs">video.upload</code></li>
                    <li>Facebook: <code className="font-mono-tabular text-xs">pages_show_list</code>, <code className="font-mono-tabular text-xs">pages_read_engagement</code>, <code className="font-mono-tabular text-xs">pages_manage_posts</code></li>
                    <li>Instagram: <code className="font-mono-tabular text-xs">instagram_basic</code>, <code className="font-mono-tabular text-xs">instagram_content_publish</code>, <code className="font-mono-tabular text-xs">pages_show_list</code></li>
                  </ul>
                </li>
                <li>
                  <strong>Media Video &amp; Metadata Publikasi:</strong> Berkas video yang diunggah, ukuran berkas, tipe MIME, hash SHA-256, durasi, dimensi video, judul, takarir, tagar, tag, status privasi, jadwal terbit, serta log hasil publikasi (status, URL postingan terbit, dan rincian galat).
                </li>
                <li>
                  <strong>API Key, Webhook &amp; Konfigurasi Telegram Opsional:</strong> Metadata API key ruang kerja (nama, prefiks, izin, batas laju, hash SHA-256), log aktivitas API (metode HTTP, path, kode status, alamat IP, waktu), URL webhook beserta log pengirimannya, serta token Bot Telegram keluar opsional, Chat ID tujuan, dan log pengiriman notifikasi.
                </li>
              </ul>
            }
          />

          <BilingualSection
            number="3"
            headingEn="How We Use Collected Information"
            headingId="Bagaimana Informasi Digunakan"
            langMode={langMode}
            en={
              <ul className="list-disc pl-5 space-y-1.5">
                <li>Authenticate the authorized Super Admin and isolate workspace data.</li>
                <li>Display connected channels/pages and refresh OAuth tokens so scheduled and immediate publishing tasks can run.</li>
                <li>Store uploaded video files temporarily or reliably in configured object storage so they can be transferred to selected social media platforms.</li>
                <li>Execute publishing requests triggered via the dashboard or authorized <code className="font-mono-tabular text-xs">/api/v1</code> API keys, and record audit logs and delivery status.</li>
                <li>Send optional outgoing status notifications to user-configured webhooks or Telegram chat targets.</li>
                <li>ClipMedia does <strong>not</strong> sell personal data, OAuth tokens, or video content, and does not use connected platform data for third-party advertising or profiling.</li>
              </ul>
            }
            id={
              <ul className="list-disc pl-5 space-y-1.5">
                <li>Mengautentikasi Super Admin yang berwenang dan memisahkan data ruang kerja.</li>
                <li>Menampilkan daftar channel/halaman yang terhubung serta memperbarui token OAuth agar tugas publikasi langsung maupun terjadwal dapat berjalan.</li>
                <li>Menyimpan berkas video yang diunggah pada penyimpanan objek yang dikonfigurasi agar dapat dikirimkan ke platform media sosial tujuan.</li>
                <li>Menjalankan permintaan publikasi yang dipicu melalui dasbor atau API key <code className="font-mono-tabular text-xs">/api/v1</code> yang sah, serta mencatat log audit dan status pengiriman.</li>
                <li>Mengirimkan notifikasi status keluar opsional ke endpoint webhook atau target chat Telegram yang dikonfigurasi pengguna.</li>
                <li>ClipMedia <strong>tidak</strong> menjual data pribadi, token OAuth, maupun konten video, dan tidak menggunakan data platform terhubung untuk periklanan atau pemrofilan pihak ketiga.</li>
              </ul>
            }
          />

          <BilingualSection
            number="4"
            headingEn="Third-Party Services & API Data Sharing"
            headingId="Layanan Pihak Ketiga & Berbagi Data API"
            langMode={langMode}
            en={
              <>
                <p>
                  To perform the actions requested by the administrator, ClipMedia transmits relevant data only to the services configured and authorized for the workspace:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Google LLC (YouTube Data API v3):</strong> Video files, titles, descriptions, tags, privacy settings, and OAuth tokens for publishing to YouTube Shorts. ClipMedia&apos;s use of information received from Google APIs adheres to the{' '}
                    <a
                      href="https://developers.google.com/terms/api-services-user-data-policy"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Google API Services User Data Policy
                    </a>
                    , including the Limited Use requirements.
                  </li>
                  <li><strong>TikTok Inc. (TikTok Open API):</strong> Video files, captions, privacy settings, and OAuth tokens for publishing to connected TikTok accounts.</li>
                  <li><strong>Meta Platforms, Inc. (Facebook &amp; Instagram Graph API):</strong> Video media, captions, Page/IG identifiers, and OAuth tokens for publishing Facebook Reels and Instagram Reels.</li>
                  <li><strong>Infrastructure Providers:</strong> Supabase (authentication and PostgreSQL database persistence) and Cloudflare R2 (S3-compatible media object storage, when configured).</li>
                  <li><strong>Optional Notification Targets:</strong> Telegram Bot API (outgoing <code className="font-mono-tabular text-xs">sendMessage</code> / <code className="font-mono-tabular text-xs">getMe</code> / <code className="font-mono-tabular text-xs">getChat</code> status notifications only) and administrator-configured HTTPS webhook endpoints.</li>
                </ul>
              </>
            }
            id={
              <>
                <p>
                  Untuk menjalankan tindakan yang diminta oleh administrator, ClipMedia mengirimkan data terkait hanya ke layanan yang dikonfigurasi dan diotorisasi pada ruang kerja:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Google LLC (YouTube Data API v3):</strong> Berkas video, judul, deskripsi, tag, pengaturan privasi, dan token OAuth untuk publikasi ke YouTube Shorts. Penggunaan informasi yang diterima dari Google API oleh ClipMedia mematuhi{' '}
                    <a
                      href="https://developers.google.com/terms/api-services-user-data-policy"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Google API Services User Data Policy
                    </a>
                    , termasuk ketentuan Limited Use.
                  </li>
                  <li><strong>TikTok Inc. (TikTok Open API):</strong> Berkas video, takarir, pengaturan privasi, dan token OAuth untuk publikasi ke akun TikTok yang terhubung.</li>
                  <li><strong>Meta Platforms, Inc. (Facebook &amp; Instagram Graph API):</strong> Media video, takarir, pengidentifikasi Halaman/IG, dan token OAuth untuk publikasi Facebook Reels dan Instagram Reels.</li>
                  <li><strong>Penyedia Infrastruktur:</strong> Supabase (autentikasi dan penyimpanan database PostgreSQL) serta Cloudflare R2 (penyimpanan objek media kompatibel S3, apabila dikonfigurasi).</li>
                  <li><strong>Target Notifikasi Opsional:</strong> Telegram Bot API (hanya notifikasi status keluar <code className="font-mono-tabular text-xs">sendMessage</code> / <code className="font-mono-tabular text-xs">getMe</code> / <code className="font-mono-tabular text-xs">getChat</code>) serta endpoint webhook HTTPS yang dikonfigurasi administrator.</li>
                </ul>
              </>
            }
          />

          <BilingualSection
            number="5"
            headingEn="Data Security Safeguards"
            headingId="Pengamanan Data"
            langMode={langMode}
            en={
              <>
                <p>
                  ClipMedia implements technical safeguards designed to protect stored credentials and workspace records:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>OAuth client secrets, platform access/refresh tokens, and Telegram bot tokens are encrypted at rest on the server using AES-256-GCM before storage and are never returned in plaintext to browser clients.</li>
                  <li>Workspace API keys are stored as SHA-256 hashes (the full key is displayed only once upon creation).</li>
                  <li>OAuth authorization flows use single-use <code className="font-mono-tabular text-xs">state</code> tokens and PKCE (<code className="font-mono-tabular text-xs">S256</code>) where supported by the provider, and outbound webhooks are signed with HMAC-SHA256 (<code className="font-mono-tabular text-xs">X-ClipMedia-Signature</code>).</li>
                  <li>Database access is restricted via Supabase Row-Level Security (RLS) policies and server-side authorization checks.</li>
                </ul>
                <p>
                  No internet transmission or electronic storage system is completely immune from risk; administrators should protect their hosting environment variables, encryption keys, and account credentials accordingly.
                </p>
              </>
            }
            id={
              <>
                <p>
                  ClipMedia menerapkan langkah pengamanan teknis untuk melindungi kredensial dan data ruang kerja yang tersimpan:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li>Client secret OAuth, token akses/refresh platform, dan token bot Telegram dienkripsi di server menggunakan AES-256-GCM sebelum disimpan dan tidak pernah dikirim dalam bentuk teks biasa ke browser.</li>
                  <li>API key ruang kerja disimpan dalam bentuk hash SHA-256 (kunci lengkap hanya ditampilkan satu kali saat dibuat).</li>
                  <li>Alur otorisasi OAuth menggunakan token <code className="font-mono-tabular text-xs">state</code> sekali pakai dan PKCE (<code className="font-mono-tabular text-xs">S256</code>) jika didukung penyedia, serta webhook keluar ditandatangani dengan HMAC-SHA256 (<code className="font-mono-tabular text-xs">X-ClipMedia-Signature</code>).</li>
                  <li>Akses database dibatasi melalui kebijakan Row-Level Security (RLS) Supabase dan validasi otorisasi sisi server.</li>
                </ul>
                <p>
                  Tidak ada transmisi internet atau sistem penyimpanan elektronik yang sepenuhnya bebas risiko; administrator diharapkan menjaga keamanan variabel environment hosting, kunci enkripsi, dan kredensial akunnya.
                </p>
              </>
            }
          />

          <BilingualSection
            number="6"
            headingEn="Data Retention, Revocation & Deletion Instructions"
            headingId="Retensi Data, Pencabutan Izin & Instruksi Penghapusan"
            langMode={langMode}
            en={
              <>
                <p>
                  Data is retained only for as long as needed to support active connected accounts, scheduled jobs, media storage lifecycle rules, and audit logs within the workspace. You may delete or revoke your data at any time:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Inside ClipMedia:</strong> Disconnect social media accounts (which removes stored account records and encrypted OAuth tokens), delete uploaded media assets or posts, revoke and permanently delete API keys, or remove Telegram and webhook configurations directly from the dashboard.</li>
                  <li><strong>Revoking Access at Google / YouTube:</strong> Visit your{' '}
                    <a
                      href="https://myaccount.google.com/permissions"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Google Account Third-Party Access Settings
                    </a>{' '}
                    to revoke ClipMedia&apos;s access at any time.
                  </li>
                  <li><strong>Revoking Access at TikTok:</strong> Open TikTok Settings &amp; Privacy → Security and Permissions → Manage App Permissions to revoke access.</li>
                  <li><strong>Revoking Access at Facebook / Instagram (Meta):</strong> Open Facebook Settings → Security and Login → Business Integrations (or Instagram Apps and Websites) to remove ClipMedia and request removal of platform access tokens.</li>
                </ul>
              </>
            }
            id={
              <>
                <p>
                  Data disimpan hanya selama diperlukan untuk mendukung akun yang terhubung, antrean publikasi terjadwal, siklus penyimpanan media, dan catatan audit ruang kerja. Anda dapat menghapus data atau mencabut akses kapan saja:
                </p>
                <ul className="list-disc pl-5 space-y-1.5">
                  <li><strong>Di Dalam ClipMedia:</strong> Putuskan akun media sosial (menghapus data akun dan token OAuth terenkripsi yang tersimpan), hapus aset media atau postingan, cabut dan hapus permanen API key, atau bersihkan konfigurasi Telegram dan webhook langsung melalui dasbor.</li>
                  <li><strong>Mencabut Akses di Google / YouTube:</strong> Kunjungi{' '}
                    <a
                      href="https://myaccount.google.com/permissions"
                      target="_blank"
                      rel="noreferrer"
                      className="text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Pengaturan Akses Pihak Ketiga Akun Google
                    </a>{' '}
                    untuk mencabut akses ClipMedia kapan saja.
                  </li>
                  <li><strong>Mencabut Akses di TikTok:</strong> Buka Pengaturan &amp; Privasi TikTok → Keamanan dan Izin → Kelola Izin Aplikasi untuk mencabut akses.</li>
                  <li><strong>Mencabut Akses di Facebook / Instagram (Meta):</strong> Buka Pengaturan Facebook → Keamanan dan Login → Integrasi Bisnis (atau Aplikasi dan Situs Web Instagram) untuk menghapus akses ClipMedia.</li>
                </ul>
              </>
            }
          />

          <BilingualSection
            number="7"
            headingEn="Policy Updates & Contact"
            headingId="Pembaruan Kebijakan & Kontak"
            langMode={langMode}
            en={
              <p>
                We may update this Privacy Policy to reflect changes in ClipMedia&apos;s features, database schema, or third-party platform API requirements. For questions, access inquiries, or data deletion requests concerning this deployment, please contact the workspace owner or administrator operating this ClipMedia instance.
              </p>
            }
            id={
              <p>
                Kami dapat memperbarui Kebijakan Privasi ini untuk mencerminkan perubahan fitur ClipMedia, struktur data, atau persyaratan API platform pihak ketiga. Untuk pertanyaan, permintaan akses, atau permintaan penghapusan data pada instans ini, silakan hubungi pemilik ruang kerja atau administrator yang mengoperasikan deployment ClipMedia ini.
              </p>
            }
          />
        </>
      )}
    </PublicLegalLayout>
  );
}
