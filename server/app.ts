import express from 'express';
import { initDatabase } from './db.ts';
import { hydrateFromSupabase } from './sync.ts';
import { createAppRouter } from './routes/app.ts';
import { createV1Router } from './routes/v1.ts';

let dbInitialized = false;
let readyPromise: Promise<void> | null = null;
let lastHydratedAt = 0;

export function ensureBackendReady(forceHydrate = false): Promise<void> {
  if (!dbInitialized) {
    initDatabase();
    dbInitialized = true;
  }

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
        if (hydrateRes.workspacesLoaded > 0) {
          console.log(`[ClipMedia] ${hydrateRes.message}`);
        }
      } else {
        // Do not cache failed hydration attempts — retry on the next request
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
