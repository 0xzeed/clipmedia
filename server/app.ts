import express from 'express';
import compression from 'compression';
import { initDatabase } from './db.ts';
import { hydrateFromSupabase } from './sync.ts';
import { createAppRouter } from './routes/app.ts';
import { createV1Router } from './routes/v1.ts';
import { normalizeEgressRouteLabel, runWithEgressRoute } from './egressMonitor.ts';

let dbInitialized = false;
let readyPromise: Promise<void> | null = null;
let lastHydratedAt = 0;

export function ensureLocalDatabaseInitialized(): void {
  if (!dbInitialized) {
    initDatabase();
    dbInitialized = true;
  }
}

export function ensureBackendReady(forceHydrate = false): Promise<void> {
  ensureLocalDatabaseInitialized();

  if (forceHydrate) {
    readyPromise = null;
  }

  if (!readyPromise) {
    readyPromise = (async () => {
      const hydrateRes = await hydrateFromSupabase().catch((err) => ({
        hydrated: false,
        workspacesLoaded: 0,
        message: err instanceof Error ? err.message : 'Gagal hidrasi awal Supabase.',
      }));
      if (hydrateRes.hydrated) {
        lastHydratedAt = Date.now();
        if (hydrateRes.workspacesLoaded > 0 && process.env.NODE_ENV !== 'production') {
          console.log(`[ClipMedia] ${hydrateRes.message}`);
        }
      } else {
        // Do not cache failed hydration attempts — retry on the next authenticated request
        readyPromise = null;
      }
    })();
  }
  return readyPromise;
}

export function getLastHydratedAt(): number {
  return lastHydratedAt;
}

export function createClipMediaExpressApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);

  // Enable gzip/deflate compression for JSON API responses (>= 1 KB); skip binary streams/uploads.
  app.use(
    '/api',
    compression({
      threshold: 1024,
      filter: (req, res) => {
        if (
          req.path.startsWith('/media/preview/') ||
          req.path.startsWith('/media/thumbnail/') ||
          req.path.startsWith('/media/local-upload/') ||
          req.path.startsWith('/media/local-thumbnail-upload/')
        ) {
          return false;
        }
        return compression.filter(req, res);
      },
    })
  );

  // Initialize local SQLite schema only — NEVER query protected Supabase profiles before authentication.
  // Tag all /api responses with X-ClipMedia-Source so the client can distinguish backend vs proxy/hosting errors.
  app.use('/api', (req, res, next) => {
    res.setHeader('X-ClipMedia-Source', 'backend');
    const routeLabel = normalizeEgressRouteLabel(req.method, req.originalUrl || req.path);
    runWithEgressRoute(routeLabel, () => {
      try {
        ensureLocalDatabaseInitialized();
        next();
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Gagal menginisialisasi penyimpanan lokal backend.',
          errorCode: 'BACKEND_INIT_ERROR',
          errorCategory: 'database',
          errorSource: 'backend',
        });
      }
    });
  });

  // Public unauthenticated health check endpoint (no secrets, no DB profile queries)
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      ok: true,
      service: 'clipmedia',
      status: 'healthy',
      source: 'backend',
      timestamp: new Date().toISOString(),
    });
  });

  // Skip JSON body parser for raw binary local upload routes
  app.use((req, res, next) => {
    if (
      req.path.startsWith('/api/media/local-upload/') ||
      req.path.startsWith('/api/media/local-thumbnail-upload/')
    ) {
      next();
      return;
    }
    express.json({ limit: '2mb' })(req, res, next);
  });

  // Mount Muse Agent versioned REST API
  app.use('/api/v1', createV1Router());

  // Mount authenticated workspace & OAuth callback routes
  app.use('/api', createAppRouter());

  // Ensure unmatched /api/* routes return structured JSON instead of Express default HTML
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: `Endpoint API tidak ditemukan: ${req.method} ${req.originalUrl}`,
      errorCode: 'API_NOT_FOUND',
      errorCategory: 'config',
      errorSource: 'backend',
      endpoint: req.originalUrl,
    });
  });

  // Structured JSON error handler for /api/* (never leak raw HTML or stack traces)
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!req.path.startsWith('/api')) {
      next(err);
      return;
    }
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    const message = err instanceof Error ? err.message : 'Kesalahan internal server ClipMedia.';
    res.status(status >= 400 && status < 600 ? status : 500).json({
      error: message,
      errorCode: status === 400 ? 'INVALID_REQUEST_BODY' : 'BACKEND_INTERNAL_ERROR',
      errorCategory: status === 403 ? 'auth' : 'database',
      errorSource: 'backend',
      endpoint: req.originalUrl,
    });
  });

  return app;
}
