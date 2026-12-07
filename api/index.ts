import dotenv from 'dotenv';
import { createClipMediaExpressApp, ensureBackendReady } from '../server/app.ts';

dotenv.config();

const app = createClipMediaExpressApp();

export default async function handler(req: unknown, res: unknown): Promise<void> {
  await ensureBackendReady();
  (app as unknown as (req: unknown, res: unknown) => void)(req, res);
}
