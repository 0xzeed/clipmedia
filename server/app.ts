import express from 'express';
import { initDatabase } from './db.ts';
import { hydrateFromSupabase } from './sync.ts';
import { createAppRouter } from './routes/app.ts';
import { createV1Router } from './routes/v1.ts';

let readyPromise: Promise<void> | null = null;

export function ensureBackendReady(): Promise<void> {
  if (!readyPromise) {
    readyPromise = (async () => {
      initDatabase();
      const hydrateRes = await hydrateFromSupabase().catch((err) => ({
        hydrated: false,
        workspacesLoaded: 0,
        message: err instanceof Error ? err.message : 'Gagal hidrasi awal Supabase.',
      }));
      if (hydrateRes.hydrated && hydrateRes.workspacesLoaded > 0) {
        console.log(`[ClipMedia] ${hydrateRes.message}`);
      }
    })();
  }
  return readyPromise;
}

export function createClipMediaExpressApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);

  // Ensure DB schema & cold-start Supabase hydration complete before handling API routes
  app.use('/api', (_req, res, next) => {
    ensureBackendReady()
      .then(() => next())
      .catch((err) => {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Gagal menginisialisasi backend.',
        });
      });
  });

  // Skip JSON body parser for raw binary local upload route
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/media/local-upload/')) {
      next();
      return;
    }
    express.json({ limit: '2mb' })(req, res, next);
  });

  // Mount Muse Agent versioned REST API
  app.use('/api/v1', createV1Router());

  // Mount authenticated workspace & OAuth callback routes
  app.use('/api', createAppRouter());

  return app;
}
