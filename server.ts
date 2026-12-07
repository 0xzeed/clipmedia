import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import { createClipMediaExpressApp, ensureLocalDatabaseInitialized } from './server/app.ts';
import { processPendingQueue } from './server/queue.ts';

dotenv.config();

async function startServer() {
  // Initialize local SQLite schema only — never query protected Supabase profiles before authentication.
  ensureLocalDatabaseInitialized();

  const app = createClipMediaExpressApp();
  const PORT = 3000;

  // Serve static verification files from public/ directly without auth, SPA rewrites, or redirects
  const publicDir = path.resolve(process.cwd(), 'public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir, { redirect: false }));
  }

  if (process.env.NODE_ENV !== 'production') {
    app.use((req, res, next) => {
      if ((req.method === 'GET' || req.method === 'HEAD') && req.path.toLowerCase().endsWith('.txt')) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      next();
    });
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir, { redirect: false }));
    app.get('*', (req, res) => {
      if (req.path.toLowerCase().endsWith('.txt')) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  // Non-overlapping background scheduler tick for Muse & scheduled jobs
  let tickRunning = false;
  setInterval(() => {
    if (tickRunning) return;
    tickRunning = true;
    processPendingQueue('scheduler-tick', 5)
      .catch(() => undefined)
      .finally(() => {
        tickRunning = false;
      });
  }, 30_000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ClipMedia server berjalan di http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Gagal menjalankan server ClipMedia:', err);
  process.exit(1);
});
