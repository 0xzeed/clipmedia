import crypto from 'node:crypto';
import { db, newId, nowIso } from './db.ts';
import { decryptSecret, encryptSecret, maskSecret, signWebhookPayload } from './crypto.ts';
import { validateExternalUrl } from './ssrf.ts';
import { classifyPostgrestError, getSupabasePublicConfig } from './supabase.ts';
import {
  deleteRemoteRecordStrict,
  requireSupabaseAdminIfConfigured,
  SupabasePersistenceError,
  upsertRemoteRecordStrict,
} from './sync.ts';

export type WebhookEventType =
  | 'publishing.completed'
  | 'publishing.failed'
  | 'publishing.partially_completed'
  | 'account.disconnected'
  | 'scheduled.created';

export interface WebhookEndpointRow {
  id: string;
  workspace_id: string;
  name: string;
  url: string;
  secret_encrypted: string;
  secret_masked: string;
  events_json: string;
  is_enabled: number;
  last_delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WebhookPublicEndpoint {
  id: string;
  name: string;
  url: string;
  secret_masked: string;
  events_json: string;
  is_enabled: number;
  last_delivered_at: string | null;
  created_at: string;
}

export interface WebhookPublicDelivery {
  id: string;
  webhook_endpoint_id: string;
  event_type: string;
  response_status: number | null;
  success: number;
  response_body: string | null;
  attempt_count: number;
  delivered_at: string;
  endpoint_name: string;
}

function mapRemoteEndpointToLocal(raw: Record<string, unknown>): WebhookEndpointRow {
  const ts = nowIso();
  const events = Array.isArray(raw.events) ? raw.events : [];
  return {
    id: String(raw.id),
    workspace_id: String(raw.workspace_id),
    name: String(raw.name || ''),
    url: String(raw.url || ''),
    secret_encrypted: String(raw.secret_encrypted || ''),
    secret_masked: String(raw.secret_masked || ''),
    events_json: JSON.stringify(events),
    is_enabled: raw.is_enabled === false ? 0 : 1,
    last_delivered_at: (raw.last_delivered_at as string) ?? null,
    created_at: String(raw.created_at || ts),
    updated_at: String(raw.updated_at || ts),
  };
}

function toRemoteEndpointPayload(row: WebhookEndpointRow): Record<string, unknown> {
  let events: string[] = [];
  try {
    events = JSON.parse(row.events_json) as string[];
  } catch {
    events = [];
  }
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    name: row.name,
    url: row.url,
    secret_encrypted: row.secret_encrypted,
    secret_masked: row.secret_masked,
    events,
    is_enabled: Boolean(row.is_enabled),
    last_delivered_at: row.last_delivered_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function upsertLocalEndpoint(row: WebhookEndpointRow): void {
  db.prepare(
    `INSERT OR REPLACE INTO webhook_endpoints (
      id, workspace_id, name, url, secret_encrypted, secret_masked, events_json,
      is_enabled, last_delivered_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.workspace_id,
    row.name,
    row.url,
    row.secret_encrypted,
    row.secret_masked,
    row.events_json,
    row.is_enabled,
    row.last_delivered_at,
    row.created_at,
    row.updated_at
  );
}

function upsertLocalDelivery(entry: {
  id: string;
  workspace_id: string;
  webhook_endpoint_id: string;
  event_type: string;
  payload_json: string;
  response_status: number | null;
  response_body: string;
  success: number;
  attempt_count: number;
  delivered_at: string;
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO webhook_deliveries (
      id, workspace_id, webhook_endpoint_id, event_type, payload_json,
      response_status, response_body, success, attempt_count, delivered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entry.id,
    entry.workspace_id,
    entry.webhook_endpoint_id,
    entry.event_type,
    entry.payload_json,
    entry.response_status,
    entry.response_body,
    entry.success,
    entry.attempt_count,
    entry.delivered_at
  );
}

export async function listWebhooks(workspaceId: string): Promise<{
  endpoints: WebhookPublicEndpoint[];
  deliveries: WebhookPublicDelivery[];
}> {
  const admin = requireSupabaseAdminIfConfigured();
  if (admin) {
    const [epRes, delRes] = await Promise.all([
      admin
        .from('webhook_endpoints')
        .select('*')
        .eq('workspace_id', workspaceId)
        .order('created_at', { ascending: false }),
      admin
        .from('webhook_deliveries')
        .select('*')
        .eq('workspace_id', workspaceId)
        .order('delivered_at', { ascending: false })
        .limit(40),
    ]);

    if (epRes.error) {
      const pub = getSupabasePublicConfig();
      const classified = classifyPostgrestError(
        epRes.error,
        pub.projectHost,
        'membaca daftar webhook dari tabel public.webhook_endpoints'
      );
      throw new SupabasePersistenceError({
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        errorCategory: classified.errorCategory,
        message: classified.error,
      });
    }
    if (delRes.error) {
      const pub = getSupabasePublicConfig();
      const classified = classifyPostgrestError(
        delRes.error,
        pub.projectHost,
        'membaca riwayat pengiriman webhook dari tabel public.webhook_deliveries'
      );
      throw new SupabasePersistenceError({
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        errorCategory: classified.errorCategory,
        message: classified.error,
      });
    }

    const remoteEndpoints = ((epRes.data || []) as Array<Record<string, unknown>>).map(
      mapRemoteEndpointToLocal
    );
    const endpointMap = new Map<string, WebhookEndpointRow>();
    for (const ep of remoteEndpoints) {
      endpointMap.set(ep.id, ep);
      upsertLocalEndpoint(ep);
    }

    // Evict deleted endpoints from local mirror for this workspace
    const localIds = (
      db.prepare(`SELECT id FROM webhook_endpoints WHERE workspace_id = ?`).all(workspaceId) as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    for (const lid of localIds) {
      if (!endpointMap.has(lid)) {
        db.prepare(`DELETE FROM webhook_endpoints WHERE id = ? AND workspace_id = ?`).run(lid, workspaceId);
      }
    }

    const remoteDeliveries = (delRes.data || []) as Array<Record<string, unknown>>;
    const deliveries: WebhookPublicDelivery[] = [];
    for (const d of remoteDeliveries) {
      const epId = String(d.webhook_endpoint_id);
      const ep = endpointMap.get(epId);
      const payloadJson =
        typeof d.payload === 'string' ? d.payload : JSON.stringify(d.payload || {});
      const localDelivery = {
        id: String(d.id),
        workspace_id: String(d.workspace_id),
        webhook_endpoint_id: epId,
        event_type: String(d.event_type || ''),
        payload_json: payloadJson,
        response_status:
          d.response_status !== null && d.response_status !== undefined
            ? Number(d.response_status)
            : null,
        response_body: String(d.response_body || ''),
        success: d.success ? 1 : 0,
        attempt_count: Number(d.attempt_count ?? 1),
        delivered_at: String(d.delivered_at),
      };
      upsertLocalDelivery(localDelivery);

      deliveries.push({
        id: localDelivery.id,
        webhook_endpoint_id: epId,
        event_type: localDelivery.event_type,
        response_status: localDelivery.response_status,
        success: localDelivery.success,
        response_body: localDelivery.response_body || null,
        attempt_count: localDelivery.attempt_count,
        delivered_at: localDelivery.delivered_at,
        endpoint_name: ep?.name || 'Webhook Dihapus',
      });
    }

    return {
      endpoints: remoteEndpoints.map((ep) => ({
        id: ep.id,
        name: ep.name,
        url: ep.url,
        secret_masked: ep.secret_masked,
        events_json: ep.events_json,
        is_enabled: ep.is_enabled,
        last_delivered_at: ep.last_delivered_at,
        created_at: ep.created_at,
      })),
      deliveries,
    };
  }

  const endpoints = db
    .prepare(
      `SELECT id, name, url, secret_masked, events_json, is_enabled, last_delivered_at, created_at
       FROM webhook_endpoints WHERE workspace_id = ? ORDER BY created_at DESC`
    )
    .all(workspaceId) as unknown as WebhookPublicEndpoint[];

  const deliveries = db
    .prepare(
      `SELECT d.id, d.webhook_endpoint_id, d.event_type, d.response_status, d.success,
              d.response_body, d.attempt_count, d.delivered_at, e.name AS endpoint_name
       FROM webhook_deliveries d
       JOIN webhook_endpoints e ON e.id = d.webhook_endpoint_id
       WHERE d.workspace_id = ?
       ORDER BY d.delivered_at DESC LIMIT 40`
    )
    .all(workspaceId) as unknown as WebhookPublicDelivery[];

  return { endpoints, deliveries };
}

export async function createWebhookEndpoint(
  workspaceId: string,
  input: { name: string; url: string; events: string[]; isEnabled?: boolean }
): Promise<{ id: string; secretOnce: string }> {
  await validateExternalUrl(input.url, false);

  const rawSecret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
  const id = newId();
  const ts = nowIso();

  const row: WebhookEndpointRow = {
    id,
    workspace_id: workspaceId,
    name: input.name.trim(),
    url: input.url.trim(),
    secret_encrypted: encryptSecret(rawSecret),
    secret_masked: maskSecret(rawSecret),
    events_json: JSON.stringify(input.events),
    is_enabled: input.isEnabled === false ? 0 : 1,
    last_delivered_at: null,
    created_at: ts,
    updated_at: ts,
  };

  await upsertRemoteRecordStrict(
    'webhook_endpoints',
    [toRemoteEndpointPayload(row)],
    'id',
    'menyimpan endpoint webhook ke tabel public.webhook_endpoints'
  );
  upsertLocalEndpoint(row);

  return { id, secretOnce: rawSecret };
}

async function fetchSingleWebhookEndpoint(
  workspaceId: string,
  id: string
): Promise<WebhookEndpointRow | null> {
  const admin = requireSupabaseAdminIfConfigured();
  if (admin) {
    const { data, error } = await admin
      .from('webhook_endpoints')
      .select('*')
      .eq('id', id)
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (error) {
      const pub = getSupabasePublicConfig();
      const classified = classifyPostgrestError(
        error,
        pub.projectHost,
        'membaca endpoint webhook dari tabel public.webhook_endpoints'
      );
      throw new SupabasePersistenceError({
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        errorCategory: classified.errorCategory,
        message: classified.error,
      });
    }
    if (!data) return null;
    const mapped = mapRemoteEndpointToLocal(data as Record<string, unknown>);
    upsertLocalEndpoint(mapped);
    return mapped;
  }

  const row = db
    .prepare(`SELECT * FROM webhook_endpoints WHERE id = ? AND workspace_id = ?`)
    .get(id, workspaceId) as WebhookEndpointRow | undefined;
  return row ?? null;
}

export async function updateWebhookEndpoint(
  workspaceId: string,
  id: string,
  input: {
    name?: string;
    url?: string;
    events?: string[];
    isEnabled?: boolean;
    rotateSecret?: boolean;
  }
): Promise<{ endpoint: WebhookPublicEndpoint; secretOnce?: string }> {
  const existing = await fetchSingleWebhookEndpoint(workspaceId, id);
  if (!existing) {
    throw new SupabasePersistenceError({
      httpStatus: 404,
      errorCode: 'WEBHOOK_NOT_FOUND',
      errorCategory: 'database',
      message: 'Endpoint webhook tidak ditemukan.',
    });
  }

  const nextUrl = input.url !== undefined ? input.url.trim() : existing.url;
  if (input.url !== undefined) {
    await validateExternalUrl(nextUrl, false);
  }

  let secretOnce: string | undefined;
  let secretEncrypted = existing.secret_encrypted;
  let secretMasked = existing.secret_masked;
  if (input.rotateSecret) {
    secretOnce = `whsec_${crypto.randomBytes(24).toString('hex')}`;
    secretEncrypted = encryptSecret(secretOnce);
    secretMasked = maskSecret(secretOnce);
  }

  const ts = nowIso();
  const nextRow: WebhookEndpointRow = {
    ...existing,
    name: input.name !== undefined ? input.name.trim() : existing.name,
    url: nextUrl,
    secret_encrypted: secretEncrypted,
    secret_masked: secretMasked,
    events_json:
      input.events !== undefined ? JSON.stringify(input.events) : existing.events_json,
    is_enabled:
      input.isEnabled !== undefined ? (input.isEnabled ? 1 : 0) : existing.is_enabled,
    updated_at: ts,
  };

  await upsertRemoteRecordStrict(
    'webhook_endpoints',
    [toRemoteEndpointPayload(nextRow)],
    'id',
    'memperbarui endpoint webhook di tabel public.webhook_endpoints'
  );
  upsertLocalEndpoint(nextRow);

  return {
    endpoint: {
      id: nextRow.id,
      name: nextRow.name,
      url: nextRow.url,
      secret_masked: nextRow.secret_masked,
      events_json: nextRow.events_json,
      is_enabled: nextRow.is_enabled,
      last_delivered_at: nextRow.last_delivered_at,
      created_at: nextRow.created_at,
    },
    ...(secretOnce ? { secretOnce } : {}),
  };
}

export async function deleteWebhookEndpoint(workspaceId: string, id: string): Promise<void> {
  await deleteRemoteRecordStrict(
    'webhook_endpoints',
    'id',
    id,
    { column: 'workspace_id', value: workspaceId },
    'menghapus endpoint webhook dari tabel public.webhook_endpoints'
  );
  db.prepare(`DELETE FROM webhook_endpoints WHERE id = ? AND workspace_id = ?`).run(id, workspaceId);
}

export async function testWebhookEndpoint(
  workspaceId: string,
  id: string
): Promise<{ success: boolean; statusCode: number | null; responseBody: string }> {
  const ep = await fetchSingleWebhookEndpoint(workspaceId, id);
  if (!ep) {
    throw new SupabasePersistenceError({
      httpStatus: 404,
      errorCode: 'WEBHOOK_NOT_FOUND',
      errorCategory: 'database',
      message: 'Endpoint webhook tidak ditemukan.',
    });
  }

  const body = JSON.stringify({
    id: newId(),
    event: 'webhook.test',
    created_at: nowIso(),
    workspace_id: ep.workspace_id,
    data: { message: 'Uji koneksi webhook dari ClipMedia' },
  });

  return deliverSingleWebhook(ep, 'webhook.test', body, { strictPersistence: true });
}

export async function retryWebhookDelivery(
  workspaceId: string,
  deliveryId: string
): Promise<{ success: boolean; statusCode: number | null; responseBody: string; attemptCount: number }> {
  let delivery:
    | {
        id: string;
        workspace_id: string;
        webhook_endpoint_id: string;
        event_type: string;
        payload_json: string;
        attempt_count: number;
      }
    | undefined;

  const admin = requireSupabaseAdminIfConfigured();
  if (admin) {
    const { data, error } = await admin
      .from('webhook_deliveries')
      .select('*')
      .eq('id', deliveryId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (error) {
      const pub = getSupabasePublicConfig();
      const classified = classifyPostgrestError(
        error,
        pub.projectHost,
        'membaca riwayat pengiriman webhook dari tabel public.webhook_deliveries'
      );
      throw new SupabasePersistenceError({
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        errorCategory: classified.errorCategory,
        message: classified.error,
      });
    }

    if (data) {
      const d = data as Record<string, unknown>;
      delivery = {
        id: String(d.id),
        workspace_id: String(d.workspace_id),
        webhook_endpoint_id: String(d.webhook_endpoint_id),
        event_type: String(d.event_type),
        payload_json: typeof d.payload === 'string' ? d.payload : JSON.stringify(d.payload || {}),
        attempt_count: Number(d.attempt_count ?? 1),
      };
    }
  } else {
    delivery = db
      .prepare(
        `SELECT id, workspace_id, webhook_endpoint_id, event_type, payload_json, attempt_count
         FROM webhook_deliveries WHERE id = ? AND workspace_id = ?`
      )
      .get(deliveryId, workspaceId) as typeof delivery;
  }

  if (!delivery) {
    throw new SupabasePersistenceError({
      httpStatus: 404,
      errorCode: 'WEBHOOK_DELIVERY_NOT_FOUND',
      errorCategory: 'database',
      message: 'Riwayat pengiriman webhook tidak ditemukan.',
    });
  }

  const endpoint = await fetchSingleWebhookEndpoint(workspaceId, delivery.webhook_endpoint_id);
  if (!endpoint) {
    throw new SupabasePersistenceError({
      httpStatus: 404,
      errorCode: 'WEBHOOK_NOT_FOUND',
      errorCategory: 'database',
      message: 'Endpoint webhook tujuan sudah dihapus.',
    });
  }

  const nextAttempt = (delivery.attempt_count || 1) + 1;
  const result = await deliverSingleWebhook(endpoint, delivery.event_type, delivery.payload_json, {
    existingDeliveryId: delivery.id,
    attemptCount: nextAttempt,
    strictPersistence: true,
  });

  return { ...result, attemptCount: nextAttempt };
}

export async function dispatchWebhookEvent(
  workspaceId: string,
  eventType: WebhookEventType,
  data: Record<string, unknown>
): Promise<void> {
  let endpoints: WebhookEndpointRow[] = [];
  const admin = requireSupabaseAdminIfConfigured();
  if (admin) {
    const { data: remoteEps, error } = await admin
      .from('webhook_endpoints')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('is_enabled', true);

    if (!error && remoteEps) {
      endpoints = (remoteEps as Array<Record<string, unknown>>).map(mapRemoteEndpointToLocal);
      for (const ep of endpoints) {
        upsertLocalEndpoint(ep);
      }
    } else {
      endpoints = db
        .prepare(
          `SELECT * FROM webhook_endpoints WHERE workspace_id = ? AND is_enabled = 1`
        )
        .all(workspaceId) as unknown as WebhookEndpointRow[];
    }
  } else {
    endpoints = db
      .prepare(`SELECT * FROM webhook_endpoints WHERE workspace_id = ? AND is_enabled = 1`)
      .all(workspaceId) as unknown as WebhookEndpointRow[];
  }

  if (!endpoints.length) return;

  const payloadObj = {
    id: newId(),
    event: eventType,
    created_at: nowIso(),
    workspace_id: workspaceId,
    data,
  };
  const body = JSON.stringify(payloadObj);

  for (const endpoint of endpoints) {
    let subscribed: string[] = [];
    try {
      subscribed = JSON.parse(endpoint.events_json) as string[];
    } catch {
      subscribed = [];
    }
    if (!subscribed.includes(eventType)) continue;

    await deliverSingleWebhook(endpoint, eventType, body);
  }
}

export async function deliverSingleWebhook(
  endpoint: Pick<
    WebhookEndpointRow,
    'id' | 'workspace_id' | 'name' | 'url' | 'secret_encrypted' | 'events_json' | 'is_enabled'
  >,
  eventType: string,
  body: string,
  options?: {
    existingDeliveryId?: string;
    attemptCount?: number;
    strictPersistence?: boolean;
  }
): Promise<{ success: boolean; statusCode: number | null; responseBody: string }> {
  const deliveryId = options?.existingDeliveryId || newId();
  const attemptCount = options?.attemptCount ?? 1;
  const strict = Boolean(options?.strictPersistence);

  let statusCode: number | null = null;
  let responseBody = '';
  let success = false;

  try {
    const validatedUrl = await validateExternalUrl(endpoint.url, false);
    const secret = decryptSecret(endpoint.secret_encrypted);
    const signature = signWebhookPayload(secret, body);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const resp = await fetch(validatedUrl.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ClipMedia-Event': eventType,
          'X-ClipMedia-Delivery': deliveryId,
          'X-ClipMedia-Signature': signature,
          'X-ClipFlow-Event': eventType,
          'X-ClipFlow-Delivery': deliveryId,
          'X-ClipFlow-Signature': signature,
          'User-Agent': 'ClipMedia-Webhook/1.0',
        },
        body,
        redirect: 'error',
        signal: controller.signal,
      });
      statusCode = resp.status;
      responseBody = (await resp.text()).slice(0, 1000);
      success = resp.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    responseBody = err instanceof Error ? err.message : 'Gagal mengirim webhook.';
    success = false;
  }

  const ts = nowIso();
  let parsedPayload: Record<string, unknown> = {};
  try {
    parsedPayload = JSON.parse(body) as Record<string, unknown>;
  } catch {
    parsedPayload = { raw: body };
  }

  const remoteDeliveryRow = {
    id: deliveryId,
    workspace_id: endpoint.workspace_id,
    webhook_endpoint_id: endpoint.id,
    event_type: eventType,
    payload: parsedPayload,
    response_status: statusCode,
    response_body: responseBody,
    success,
    attempt_count: attemptCount,
    delivered_at: ts,
  };

  if (strict) {
    await upsertRemoteRecordStrict(
      'webhook_deliveries',
      [remoteDeliveryRow],
      'id',
      'menyimpan riwayat pengiriman webhook ke tabel public.webhook_deliveries'
    );
  } else {
    try {
      await upsertRemoteRecordStrict('webhook_deliveries', [remoteDeliveryRow], 'id');
    } catch {
      // Non-blocking during background event dispatch
    }
  }

  upsertLocalDelivery({
    id: deliveryId,
    workspace_id: endpoint.workspace_id,
    webhook_endpoint_id: endpoint.id,
    event_type: eventType,
    payload_json: body,
    response_status: statusCode,
    response_body: responseBody,
    success: success ? 1 : 0,
    attempt_count: attemptCount,
    delivered_at: ts,
  });

  if (success) {
    const admin = requireSupabaseAdminIfConfigured();
    if (admin) {
      const upd = await admin
        .from('webhook_endpoints')
        .update({ last_delivered_at: ts, updated_at: ts })
        .eq('id', endpoint.id)
        .eq('workspace_id', endpoint.workspace_id);
      if (upd.error && strict) {
        const pub = getSupabasePublicConfig();
        const classified = classifyPostgrestError(
          upd.error,
          pub.projectHost,
          'memperbarui last_delivered_at pada tabel public.webhook_endpoints'
        );
        throw new SupabasePersistenceError({
          httpStatus: classified.httpStatus,
          errorCode: classified.errorCode,
          errorCategory: classified.errorCategory,
          message: classified.error,
        });
      }
    }
    db.prepare(`UPDATE webhook_endpoints SET last_delivered_at = ?, updated_at = ? WHERE id = ?`).run(
      ts,
      ts,
      endpoint.id
    );
  }

  return { success, statusCode, responseBody };
}
