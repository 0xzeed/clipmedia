import { db, newId, nowIso } from './db.ts';
import { decryptSecret, signWebhookPayload } from './crypto.ts';
import { validateExternalUrl } from './ssrf.ts';
import { scheduleBackgroundSync } from './sync.ts';

export type WebhookEventType =
  | 'publishing.completed'
  | 'publishing.failed'
  | 'publishing.partially_completed'
  | 'account.disconnected'
  | 'scheduled.created';

interface WebhookEndpointRow {
  id: string;
  workspace_id: string;
  name: string;
  url: string;
  secret_encrypted: string;
  events_json: string;
  is_enabled: number;
}

export async function dispatchWebhookEvent(
  workspaceId: string,
  eventType: WebhookEventType,
  data: Record<string, unknown>
): Promise<void> {
  const endpoints = db
    .prepare(
      `SELECT id, workspace_id, name, url, secret_encrypted, events_json, is_enabled
       FROM webhook_endpoints
       WHERE workspace_id = ? AND is_enabled = 1`
    )
    .all(workspaceId) as unknown as WebhookEndpointRow[];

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
  endpoint: WebhookEndpointRow,
  eventType: string,
  body: string
): Promise<{ success: boolean; statusCode: number | null; responseBody: string }> {
  const deliveryId = newId();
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
  db.prepare(
    `INSERT INTO webhook_deliveries (
      id, workspace_id, webhook_endpoint_id, event_type, payload_json,
      response_status, response_body, success, attempt_count, delivered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(
    deliveryId,
    endpoint.workspace_id,
    endpoint.id,
    eventType,
    body,
    statusCode,
    responseBody,
    success ? 1 : 0,
    ts
  );

  if (success) {
    db.prepare(`UPDATE webhook_endpoints SET last_delivered_at = ?, updated_at = ? WHERE id = ?`).run(
      ts,
      ts,
      endpoint.id
    );
  }
  scheduleBackgroundSync(endpoint.workspace_id);

  return { success, statusCode, responseBody };
}
