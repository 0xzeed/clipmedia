import crypto from 'node:crypto';
import type { Request } from 'express';

const EPHEMERAL_ENCRYPTION_KEY = crypto.randomBytes(32);
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32);

export interface InfraStatus {
  supabaseConfigured: boolean;
  r2Configured: boolean;
  encryptionKeyConfigured: boolean;
  cronSecretConfigured: boolean;
  missingMandatoryVars: string[];
}

export function getSupabaseUrlEnv(): string {
  return (
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    process.env.SUPABASE_URL?.trim() ||
    ''
  );
}

export function getSupabaseAnonKeyEnv(): string {
  return (
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim() ||
    ''
  );
}

export function getSupabaseSecretKeyEnv(): string {
  return (
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.SUPABASE_SECRET_KEY?.trim() ||
    ''
  );
}

export function getInfraStatus(): InfraStatus {
  const supabaseUrl = getSupabaseUrlEnv();
  const supabaseAnonKey = getSupabaseAnonKeyEnv();
  const supabaseSecretKey = getSupabaseSecretKeyEnv();

  const supabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey && supabaseSecretKey);
  const r2Configured = Boolean(
    process.env.R2_ACCOUNT_ID?.trim() &&
      process.env.R2_ACCESS_KEY_ID?.trim() &&
      process.env.R2_SECRET_ACCESS_KEY?.trim() &&
      process.env.R2_BUCKET_NAME?.trim()
  );
  const encryptionKeyConfigured = Boolean(process.env.TOKEN_ENCRYPTION_KEY?.trim());
  const cronSecretConfigured = Boolean(process.env.CRON_SECRET?.trim());

  const missingMandatoryVars: string[] = [];
  if (!supabaseUrl) missingMandatoryVars.push('NEXT_PUBLIC_SUPABASE_URL');
  if (!supabaseAnonKey) missingMandatoryVars.push('NEXT_PUBLIC_SUPABASE_ANON_KEY');
  if (!supabaseSecretKey) missingMandatoryVars.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!process.env.R2_ACCOUNT_ID?.trim()) missingMandatoryVars.push('R2_ACCOUNT_ID');
  if (!process.env.R2_ACCESS_KEY_ID?.trim()) missingMandatoryVars.push('R2_ACCESS_KEY_ID');
  if (!process.env.R2_SECRET_ACCESS_KEY?.trim()) missingMandatoryVars.push('R2_SECRET_ACCESS_KEY');
  if (!process.env.R2_BUCKET_NAME?.trim()) missingMandatoryVars.push('R2_BUCKET_NAME');
  if (!encryptionKeyConfigured) missingMandatoryVars.push('TOKEN_ENCRYPTION_KEY');
  if (!cronSecretConfigured) missingMandatoryVars.push('CRON_SECRET');

  return {
    supabaseConfigured,
    r2Configured,
    encryptionKeyConfigured,
    cronSecretConfigured,
    missingMandatoryVars,
  };
}

export function getEncryptionKeyBytes(): Buffer {
  const raw = process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!raw) {
    return EPHEMERAL_ENCRYPTION_KEY;
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

export interface EncryptionKeyCheckResult {
  configured: boolean;
  isHex64: boolean;
  decodedByteLength: number;
  aes256GcmRoundTripOk: boolean;
  usingEphemeralFallback: boolean;
  message: string;
}

export function verifyTokenEncryptionKey(): EncryptionKeyCheckResult {
  const raw = process.env.TOKEN_ENCRYPTION_KEY?.trim() || '';
  const configured = Boolean(raw);
  const isHex64 = /^[0-9a-fA-F]{64}$/.test(raw);
  const keyBytes = getEncryptionKeyBytes();
  let roundTripOk = false;

  try {
    const iv = crypto.randomBytes(12);
    const probe = 'clipmedia-aes-256-gcm-verify';
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBytes, iv);
    const enc = Buffer.concat([cipher.update(probe, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBytes, iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    roundTripOk = dec === probe && keyBytes.byteLength === 32;
  } catch {
    roundTripOk = false;
  }

  let message = '';
  if (!configured) {
    message = 'TOKEN_ENCRYPTION_KEY belum diatur (memakai kunci ephemeral sementara; kredensial tidak persisten antar restart).';
  } else if (!isHex64) {
    message = `TOKEN_ENCRYPTION_KEY terpasang (${raw.length} karakter), namun bukan 64 karakter hex. Nilai di-hash SHA-256 ke 32 byte untuk AES-256-GCM; disarankan memakai 64 karakter hex.`;
  } else if (!roundTripOk) {
    message = 'Verifikasi enkripsi AES-256-GCM gagal.';
  } else {
    message = 'TOKEN_ENCRYPTION_KEY valid sebagai 64 karakter hex (32 byte) dan lulus uji AES-256-GCM.';
  }

  return {
    configured,
    isHex64,
    decodedByteLength: keyBytes.byteLength,
    aes256GcmRoundTripOk: roundTripOk,
    usingEphemeralFallback: !configured,
    message,
  };
}

export function getSessionSecret(): Buffer {
  const raw = process.env.SESSION_SECRET?.trim() || process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!raw) {
    return EPHEMERAL_SESSION_SECRET;
  }
  return crypto.createHash('sha256').update(`session:${raw}`).digest();
}

export function getPreviewOrigin(req?: Request): string {
  if (req) {
    const forwardedHost = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim();
    const forwardedProto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim();
    if (forwardedHost) {
      return `${forwardedProto || req.protocol || 'https'}://${forwardedHost}`.replace(/\/+$/, '');
    }
    const host = req.get('host')?.trim();
    if (host) {
      return `${req.protocol || 'http'}://${host}`.replace(/\/+$/, '');
    }
  }
  const previewEnv = process.env.APP_URL?.trim();
  if (previewEnv) {
    return previewEnv.replace(/\/+$/, '');
  }
  return 'http://localhost:3000';
}

export function normalizeTrustedProductionUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL Produksi tidak valid. Gunakan format lengkap seperti https://clipmedia.domainanda.com');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('URL Produksi harus menggunakan protokol HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL Produksi tidak boleh mengandung kredensial.');
  }
  if (parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
    throw new Error('URL Produksi hanya boleh berisi origin domain utama tanpa path atau parameter.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    host.includes(':')
  ) {
    throw new Error('URL Produksi harus berupa domain publik HTTPS yang valid (bukan localhost atau alamat IP).');
  }

  return parsed.origin;
}

export function getAppBaseUrl(req?: Request): string {
  return getPreviewOrigin(req);
}

