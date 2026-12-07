import type { IncomingMessage, ServerResponse } from 'node:http';
import dotenv from 'dotenv';
import { createClipMediaExpressApp, ensureLocalDatabaseInitialized } from '../server/app.ts';

dotenv.config();

const app = createClipMediaExpressApp();

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  ensureLocalDatabaseInitialized();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    res.once('finish', done);
    res.once('close', done);
    res.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    (app as unknown as (req: IncomingMessage, res: ServerResponse, next?: (err?: unknown) => void) => void)(
      req,
      res,
      (err?: unknown) => {
        if (err) {
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        done();
      }
    );
  });
}
