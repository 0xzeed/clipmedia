import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeTrustedProductionUrl } from './config.ts';

export const IS_SERVERLESS = Boolean(
  process.env.VERCEL ||
    process.env.VERCEL_ENV ||
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
    process.env.NOW_REGION
);

function resolveWritableDataDir(): string {
  const envOverride = process.env.CLIPMEDIA_DATA_DIR?.trim();
  const preferred = envOverride
    ? path.resolve(envOverride)
    : IS_SERVERLESS
      ? path.resolve(os.tmpdir(), '.clipflow-data')
      : path.resolve(process.cwd(), '.clipflow-data');
  try {
    if (!fs.existsSync(preferred)) {
      fs.mkdirSync(preferred, { recursive: true });
    }
    return preferred;
  } catch {
    const fallback = path.resolve(os.tmpdir(), '.clipflow-data');
    if (!fs.existsSync(fallback)) {
      fs.mkdirSync(fallback, { recursive: true });
    }
    return fallback;
  }
}

export const DATA_DIR = resolveWritableDataDir();
const DB_PATH = path.resolve(DATA_DIR, 'clipflow.sqlite');

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Normalizes any ISO-8601 / PostgreSQL timestamptz string (e.g. +00:00 or +07:00)
 * into canonical UTC ISO-8601 (YYYY-MM-DDTHH:mm:ss.sssZ) so SQLite comparisons are
 * always strictly chronological and immune to timezone string-ordering drift.
 */
export function normalizeUtcIso(val: unknown): string | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val !== 'string') return null;
  const ms = new Date(val).getTime();
  if (!Number.isFinite(ms)) return val;
  return new Date(ms).toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}

export function initDatabase(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      owner_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS integration_configs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      platform TEXT NOT NULL CHECK (platform IN ('youtube', 'tiktok', 'facebook', 'instagram')),
      client_id_encrypted TEXT,
      client_secret_encrypted TEXT,
      client_id_masked TEXT,
      client_secret_masked TEXT,
      is_enabled INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Not Configured',
      scopes_json TEXT NOT NULL DEFAULT '[]',
      config_metadata_json TEXT NOT NULL DEFAULT '{}',
      last_tested_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, platform),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS social_accounts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      platform TEXT NOT NULL CHECK (platform IN ('youtube', 'tiktok', 'facebook', 'instagram')),
      platform_account_id TEXT NOT NULL,
      username TEXT,
      display_name TEXT NOT NULL,
      profile_picture_url TEXT,
      connection_status TEXT NOT NULL DEFAULT 'Connected',
      is_default INTEGER NOT NULL DEFAULT 0,
      token_expires_at TEXT,
      last_synced_at TEXT,
      last_error TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, platform, platform_account_id),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS oauth_credentials (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      social_account_id TEXT NOT NULL UNIQUE,
      access_token_encrypted TEXT NOT NULL,
      refresh_token_encrypted TEXT,
      token_type TEXT NOT NULL DEFAULT 'Bearer',
      scope TEXT,
      expires_at TEXT,
      refresh_expires_at TEXT,
      rotated_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (social_account_id) REFERENCES social_accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      reconnect_account_id TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS account_groups (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, name),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_agents (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      agent_type TEXT NOT NULL DEFAULT 'muse_ai',
      avatar_icon TEXT NOT NULL DEFAULT 'bot',
      is_enabled INTEGER NOT NULL DEFAULT 1,
      allowed_group_ids_json TEXT NOT NULL DEFAULT '[]',
      allowed_account_ids_json TEXT NOT NULL DEFAULT '[]',
      permissions_json TEXT NOT NULL DEFAULT '["media:write","publish:write","accounts:read","jobs:read","history:read"]',
      approval_required INTEGER NOT NULL DEFAULT 1,
      last_activity_at TEXT,
      last_heartbeat_at TEXT,
      telegram_routing_metadata_json TEXT NOT NULL DEFAULT '{}',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, slug),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_ai_agents_ws ON ai_agents (workspace_id, archived_at, is_enabled);

    CREATE TABLE IF NOT EXISTS account_group_members (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      social_account_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (group_id, social_account_id),
      FOREIGN KEY (group_id) REFERENCES account_groups(id) ON DELETE CASCADE,
      FOREIGN KEY (social_account_id) REFERENCES social_accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS media_assets (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      storage_provider TEXT NOT NULL DEFAULT 'r2',
      object_key TEXT NOT NULL UNIQUE,
      original_filename TEXT NOT NULL,
      title TEXT,
      caption TEXT NOT NULL DEFAULT '',
      hashtags TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      thumbnail_object_key TEXT,
      mime_type TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      sha256_hash TEXT NOT NULL,
      duration_seconds REAL,
      width INTEGER,
      height INTEGER,
      source_type TEXT NOT NULL DEFAULT 'manual',
      source_url TEXT,
      agent_id TEXT,
      api_key_id TEXT,
      retention_hours INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      protect_from_auto_delete INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending_upload',
      storage_status TEXT NOT NULL DEFAULT 'pending_upload',
      storage_verified_at TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_media_ws_hash ON media_assets (workspace_id, sha256_hash);
    CREATE INDEX IF NOT EXISTS idx_media_ws_status ON media_assets (workspace_id, deleted_at, storage_status, created_at DESC);

    CREATE TABLE IF NOT EXISTS media_audit_logs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      media_asset_id TEXT,
      actor_id TEXT,
      actor_type TEXT NOT NULL DEFAULT 'super_admin',
      action TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'success',
      summary TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_media_audit_ws_created ON media_audit_logs (workspace_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      media_asset_id TEXT NOT NULL,
      title TEXT NOT NULL,
      universal_caption TEXT NOT NULL DEFAULT '',
      hashtags TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '',
      instructions_json TEXT NOT NULL DEFAULT '{}',
      source_type TEXT NOT NULL DEFAULT 'manual',
      agent_id TEXT,
      api_key_id TEXT,
      schedule_mode TEXT NOT NULL DEFAULT 'now',
      scheduled_at TEXT,
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, idempotency_key),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (media_asset_id) REFERENCES media_assets(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS post_targets (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      social_account_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      custom_caption TEXT,
      custom_title TEXT,
      privacy_status TEXT NOT NULL DEFAULT 'public',
      platform_options_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE (post_id, social_account_id),
      FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
      FOREIGN KEY (social_account_id) REFERENCES social_accounts(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS publish_jobs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      post_id TEXT NOT NULL,
      post_target_id TEXT NOT NULL,
      media_asset_id TEXT NOT NULL,
      social_account_id TEXT NOT NULL,
      agent_id TEXT,
      platform TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Queued',
      processing_stage TEXT NOT NULL DEFAULT 'Queued',
      progress_pct INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT NOT NULL UNIQUE,
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      scheduled_for TEXT NOT NULL,
      next_retry_at TEXT,
      external_container_id TEXT,
      external_container_status TEXT,
      processing_started_at TEXT,
      last_checked_at TEXT,
      next_check_at TEXT,
      processing_attempts INTEGER NOT NULL DEFAULT 0,
      publish_submitted_at TEXT,
      locked_at TEXT,
      locked_by TEXT,
      worker_lock_expires_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      duration_ms INTEGER,
      platform_post_id TEXT,
      published_url TEXT,
      error_code TEXT,
      error_message TEXT,
      provider_metadata_json TEXT NOT NULL DEFAULT '{}',
      telegram_notified_events_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
      FOREIGN KEY (post_target_id) REFERENCES post_targets(id) ON DELETE CASCADE,
      FOREIGN KEY (media_asset_id) REFERENCES media_assets(id) ON DELETE RESTRICT,
      FOREIGN KEY (social_account_id) REFERENCES social_accounts(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_queue ON publish_jobs (workspace_id, status, scheduled_for, next_retry_at);

    CREATE TABLE IF NOT EXISTS queue_worker_runs (
      id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL,
      trigger_source TEXT NOT NULL DEFAULT 'cron',
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'running',
      claimed_count INTEGER NOT NULL DEFAULT 0,
      published_count INTEGER NOT NULL DEFAULT 0,
      processing_count INTEGER NOT NULL DEFAULT 0,
      retried_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      recovered_count INTEGER NOT NULL DEFAULT 0,
      cleaned_media_count INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_queue_worker_runs_started ON queue_worker_runs (started_at DESC);

    CREATE TABLE IF NOT EXISTS publish_attempts (
      id TEXT PRIMARY KEY,
      publish_job_id TEXT NOT NULL,
      attempt_number INTEGER NOT NULL,
      status TEXT NOT NULL,
      http_status INTEGER,
      error_code TEXT,
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      FOREIGN KEY (publish_job_id) REFERENCES publish_jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS publish_logs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      publish_job_id TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'info',
      message TEXT NOT NULL,
      context_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (publish_job_id) REFERENCES publish_jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      agent_id TEXT,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      permissions_json TEXT NOT NULL DEFAULT '[]',
      allowed_group_ids_json TEXT NOT NULL DEFAULT '[]',
      rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS api_activity_logs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      api_key_id TEXT,
      api_key_name TEXT,
      api_key_prefix TEXT,
      agent_id TEXT,
      agent_name TEXT,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      ip_address TEXT,
      duration_ms INTEGER,
      error_message TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      secret_encrypted TEXT NOT NULL,
      secret_masked TEXT NOT NULL,
      events_json TEXT NOT NULL DEFAULT '[]',
      is_enabled INTEGER NOT NULL DEFAULT 1,
      last_delivered_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      webhook_endpoint_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      response_status INTEGER,
      response_body TEXT,
      success INTEGER NOT NULL DEFAULT 0,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      delivered_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (webhook_endpoint_id) REFERENCES webhook_endpoints(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS caption_templates (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      caption_body TEXT NOT NULL DEFAULT '',
      hashtags TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'all',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      workspace_id TEXT PRIMARY KEY,
      app_name TEXT NOT NULL DEFAULT 'ClipMedia',
      production_url TEXT,
      timezone TEXT NOT NULL DEFAULT 'Asia/Jakarta',
      default_publish_interval_minutes INTEGER NOT NULL DEFAULT 30,
      default_account_group_id TEXT,
      default_max_retries INTEGER NOT NULL DEFAULT 3,
      retry_backoff_seconds INTEGER NOT NULL DEFAULT 60,
      default_retention_hours INTEGER NOT NULL DEFAULT 168,
      failed_retention_hours INTEGER NOT NULL DEFAULT 168,
      media_retention_mode TEXT NOT NULL DEFAULT 'indefinite',
      media_retention_days INTEGER,
      auto_cleanup_enabled INTEGER NOT NULL DEFAULT 1,
      theme_mode TEXT NOT NULL DEFAULT 'dark',
      public_registration_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS telegram_configs (
      workspace_id TEXT PRIMARY KEY,
      bot_token_encrypted TEXT,
      bot_token_masked TEXT,
      chat_id TEXT,
      bot_username TEXT,
      bot_name TEXT,
      chat_title TEXT,
      is_enabled INTEGER NOT NULL DEFAULT 0,
      connection_status TEXT NOT NULL DEFAULT 'Not Configured',
      notifications_json TEXT NOT NULL DEFAULT '{"video_received":true,"publishing_scheduled":true,"publishing_started":true,"publishing_successful":true,"publishing_failed":true,"published_post_links":true,"batch_summary":true}',
      last_tested_at TEXT,
      last_notified_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS telegram_notification_logs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      chat_id TEXT,
      message_preview TEXT NOT NULL,
      status TEXT NOT NULL,
      telegram_message_id TEXT,
      http_status INTEGER,
      error_message TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_telegram_logs_ws_created ON telegram_notification_logs (workspace_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS telegram_router_configs (
      workspace_id TEXT PRIMARY KEY,
      is_enabled INTEGER NOT NULL DEFAULT 0,
      webhook_secret_encrypted TEXT,
      webhook_secret_masked TEXT,
      webhook_secret_hash TEXT,
      webhook_url TEXT,
      webhook_registered INTEGER NOT NULL DEFAULT 0,
      webhook_registered_at TEXT,
      allowed_chat_ids_json TEXT NOT NULL DEFAULT '[]',
      allowed_user_ids_json TEXT NOT NULL DEFAULT '[]',
      default_agent_id TEXT,
      context_message_limit INTEGER NOT NULL DEFAULT 12,
      approval_ttl_minutes INTEGER NOT NULL DEFAULT 60,
      task_lease_seconds INTEGER NOT NULL DEFAULT 300,
      max_task_attempts INTEGER NOT NULL DEFAULT 3,
      last_update_id INTEGER,
      last_update_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS telegram_update_dedup (
      workspace_id TEXT NOT NULL,
      update_id INTEGER NOT NULL,
      chat_id TEXT,
      telegram_user_id TEXT,
      update_type TEXT NOT NULL DEFAULT 'message',
      processed_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, update_id),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS telegram_conversation_sessions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      telegram_chat_id TEXT NOT NULL,
      telegram_user_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      summary TEXT NOT NULL DEFAULT '',
      message_count INTEGER NOT NULL DEFAULT 0,
      last_message_at TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (agent_id) REFERENCES ai_agents(id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_tg_conv_session_active
      ON telegram_conversation_sessions (workspace_id, telegram_chat_id, telegram_user_id, agent_id)
      WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_tg_conv_sessions_agent
      ON telegram_conversation_sessions (workspace_id, agent_id, status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS telegram_chat_states (
      workspace_id TEXT NOT NULL,
      telegram_chat_id TEXT NOT NULL,
      telegram_user_id TEXT NOT NULL,
      active_agent_id TEXT,
      active_session_id TEXT,
      pending_action TEXT,
      last_menu_message_id INTEGER,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, telegram_chat_id, telegram_user_id),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS telegram_conversation_messages (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      telegram_chat_id TEXT,
      telegram_message_id INTEGER,
      reply_to_message_id INTEGER,
      task_id TEXT,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES telegram_conversation_sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (agent_id) REFERENCES ai_agents(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tg_conv_msgs_session
      ON telegram_conversation_messages (session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tg_conv_msgs_reply_lookup
      ON telegram_conversation_messages (workspace_id, telegram_chat_id, telegram_message_id);

    CREATE TABLE IF NOT EXISTS agent_tasks (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      session_id TEXT,
      source TEXT NOT NULL DEFAULT 'telegram',
      task_type TEXT NOT NULL DEFAULT 'chat',
      telegram_chat_id TEXT,
      telegram_user_id TEXT,
      telegram_message_id INTEGER,
      telegram_progress_message_id INTEGER,
      instruction TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      context_snapshot_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      priority INTEGER NOT NULL DEFAULT 50,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      claimed_by TEXT,
      claimed_at TEXT,
      lease_expires_at TEXT,
      lease_token TEXT,
      lease_version INTEGER NOT NULL DEFAULT 0,
      progress_pct INTEGER NOT NULL DEFAULT 0,
      progress_message TEXT,
      result_text TEXT,
      result_payload_json TEXT NOT NULL DEFAULT '{}',
      error_code TEXT,
      error_message TEXT,
      idempotency_key TEXT,
      started_at TEXT,
      completed_at TEXT,
      cancelled_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (agent_id) REFERENCES ai_agents(id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_tasks_idempotency
      ON agent_tasks (workspace_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_agent_tasks_claim_queue
      ON agent_tasks (workspace_id, agent_id, status, priority DESC, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_agent_tasks_session
      ON agent_tasks (session_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS telegram_publishing_approvals (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      task_id TEXT,
      media_asset_id TEXT NOT NULL,
      telegram_chat_id TEXT NOT NULL,
      telegram_user_id TEXT,
      telegram_message_id INTEGER,
      caption TEXT NOT NULL DEFAULT '',
      hashtags TEXT NOT NULL DEFAULT '',
      account_ids_json TEXT NOT NULL DEFAULT '[]',
      schedule_mode TEXT NOT NULL DEFAULT 'now',
      scheduled_at TEXT,
      privacy_status TEXT NOT NULL DEFAULT 'public',
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at TEXT NOT NULL,
      decided_by_telegram_user_id TEXT,
      decided_at TEXT,
      post_id TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (agent_id) REFERENCES ai_agents(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tg_approvals_ws_status
      ON telegram_publishing_approvals (workspace_id, status, expires_at);

    CREATE TABLE IF NOT EXISTS telegram_attachment_cache (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      telegram_file_id TEXT NOT NULL,
      telegram_file_unique_id TEXT,
      telegram_file_path TEXT,
      storage_provider TEXT NOT NULL DEFAULT 'r2',
      object_key TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      file_size_bytes INTEGER NOT NULL,
      sha256_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, telegram_file_id),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tg_attachment_cache_expiry
      ON telegram_attachment_cache (expires_at);

    CREATE TABLE IF NOT EXISTS telegram_outbound_outbox (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      agent_id TEXT,
      task_id TEXT,
      chat_id TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT 'sendMessage',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      next_retry_at TEXT NOT NULL,
      telegram_message_id INTEGER,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_tg_outbound_outbox_due
      ON telegram_outbound_outbox (status, next_retry_at);
  `);

  const appSettingsCols = db.prepare(`PRAGMA table_info(app_settings)`).all() as Array<{ name: string }>;
  if (!appSettingsCols.some((col) => col.name === 'production_url')) {
    db.exec(`ALTER TABLE app_settings ADD COLUMN production_url TEXT;`);
  }
  if (!appSettingsCols.some((col) => col.name === 'media_retention_mode')) {
    db.exec(`ALTER TABLE app_settings ADD COLUMN media_retention_mode TEXT NOT NULL DEFAULT 'indefinite';`);
  }
  if (!appSettingsCols.some((col) => col.name === 'media_retention_days')) {
    db.exec(`ALTER TABLE app_settings ADD COLUMN media_retention_days INTEGER;`);
  }

  const mediaCols = db.prepare(`PRAGMA table_info(media_assets)`).all() as Array<{ name: string }>;
  const ensureMediaCol = (name: string, def: string) => {
    if (!mediaCols.some((col) => col.name === name)) {
      db.exec(`ALTER TABLE media_assets ADD COLUMN ${name} ${def};`);
    }
  };
  ensureMediaCol('title', 'TEXT');
  ensureMediaCol('caption', `TEXT NOT NULL DEFAULT ''`);
  ensureMediaCol('hashtags', `TEXT NOT NULL DEFAULT ''`);
  ensureMediaCol('tags', `TEXT NOT NULL DEFAULT ''`);
  ensureMediaCol('thumbnail_object_key', 'TEXT');
  ensureMediaCol('protect_from_auto_delete', 'INTEGER NOT NULL DEFAULT 0');
  ensureMediaCol('storage_status', `TEXT NOT NULL DEFAULT 'available'`);
  ensureMediaCol('storage_verified_at', 'TEXT');
  ensureMediaCol('metadata_json', `TEXT NOT NULL DEFAULT '{}'`);

  db.exec(`
    UPDATE media_assets
    SET storage_status = CASE
      WHEN deleted_at IS NOT NULL OR status = 'deleted' THEN 'deleted'
      WHEN status = 'pending_upload' THEN 'pending_upload'
      ELSE 'available'
    END
    WHERE storage_status IS NULL OR storage_status = '';
  `);

  const postsCols = db.prepare(`PRAGMA table_info(posts)`).all() as Array<{ name: string }>;
  if (!postsCols.some((col) => col.name === 'tags')) {
    db.exec(`ALTER TABLE posts ADD COLUMN tags TEXT NOT NULL DEFAULT '';`);
  }
  if (!postsCols.some((col) => col.name === 'instructions_json')) {
    db.exec(`ALTER TABLE posts ADD COLUMN instructions_json TEXT NOT NULL DEFAULT '{}';`);
  }

  const profileCols = db.prepare(`PRAGMA table_info(profiles)`).all() as Array<{ name: string }>;
  if (!profileCols.some((col) => col.name === 'is_super_admin')) {
    db.exec(`ALTER TABLE profiles ADD COLUMN is_super_admin INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!profileCols.some((col) => col.name === 'archived_at')) {
    db.exec(`ALTER TABLE profiles ADD COLUMN archived_at TEXT;`);
  }

  const workspaceCols = db.prepare(`PRAGMA table_info(workspaces)`).all() as Array<{ name: string }>;
  if (!workspaceCols.some((col) => col.name === 'is_primary')) {
    db.exec(`ALTER TABLE workspaces ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0;`);
  }
  if (!workspaceCols.some((col) => col.name === 'archived_at')) {
    db.exec(`ALTER TABLE workspaces ADD COLUMN archived_at TEXT;`);
  }

  const activityLogCols = db.prepare(`PRAGMA table_info(api_activity_logs)`).all() as Array<{ name: string }>;
  if (!activityLogCols.some((col) => col.name === 'api_key_name')) {
    db.exec(`ALTER TABLE api_activity_logs ADD COLUMN api_key_name TEXT;`);
  }
  if (!activityLogCols.some((col) => col.name === 'api_key_prefix')) {
    db.exec(`ALTER TABLE api_activity_logs ADD COLUMN api_key_prefix TEXT;`);
  }

  const jobCols = db.prepare(`PRAGMA table_info(publish_jobs)`).all() as Array<{ name: string }>;
  const ensureJobCol = (name: string, def: string) => {
    if (!jobCols.some((col) => col.name === name)) {
      db.exec(`ALTER TABLE publish_jobs ADD COLUMN ${name} ${def};`);
    }
  };
  ensureJobCol('processing_stage', `TEXT NOT NULL DEFAULT 'Queued'`);
  ensureJobCol('external_container_id', 'TEXT');
  ensureJobCol('external_container_status', 'TEXT');
  ensureJobCol('processing_started_at', 'TEXT');
  ensureJobCol('last_checked_at', 'TEXT');
  ensureJobCol('next_check_at', 'TEXT');
  ensureJobCol('processing_attempts', 'INTEGER NOT NULL DEFAULT 0');
  ensureJobCol('publish_submitted_at', 'TEXT');
  ensureJobCol('worker_lock_expires_at', 'TEXT');
  ensureJobCol('provider_metadata_json', `TEXT NOT NULL DEFAULT '{}'`);
  ensureJobCol('telegram_notified_events_json', `TEXT NOT NULL DEFAULT '[]'`);
  ensureJobCol('agent_id', 'TEXT');

  const ensureCol = (table: string, colName: string, def: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === colName)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${colName} ${def};`);
    }
  };
  ensureCol('social_accounts', 'archived_at', 'TEXT');
  ensureCol('account_groups', 'archived_at', 'TEXT');
  ensureCol('api_keys', 'agent_id', 'TEXT');
  ensureCol('api_activity_logs', 'agent_id', 'TEXT');
  ensureCol('api_activity_logs', 'agent_name', 'TEXT');
  ensureCol('media_assets', 'agent_id', 'TEXT');
  ensureCol('media_assets', 'api_key_id', 'TEXT');
  ensureCol('posts', 'agent_id', 'TEXT');
  ensureCol('posts', 'api_key_id', 'TEXT');
  ensureCol('agent_tasks', 'lease_token', 'TEXT');
  ensureCol('agent_tasks', 'lease_version', 'INTEGER NOT NULL DEFAULT 0');

  // Phase 4: Content Production & Publishing Control Center (additive mirror of Migration 010)
  db.exec(`
    CREATE TABLE IF NOT EXISTS content_projects (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      agent_id TEXT,
      default_account_group_id TEXT,
      default_account_ids_json TEXT NOT NULL DEFAULT '[]',
      default_hashtags TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      is_auto_project INTEGER NOT NULL DEFAULT 0,
      auto_project_key TEXT,
      workspace_type TEXT NOT NULL DEFAULT 'generic',
      production_metadata_json TEXT NOT NULL DEFAULT '{}',
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, slug),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS content_batches (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT,
      agent_id TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      default_account_group_id TEXT,
      target_account_ids_json TEXT NOT NULL DEFAULT '[]',
      schedule_mode TEXT NOT NULL DEFAULT 'draft',
      schedule_start_at TEXT,
      interval_minutes INTEGER NOT NULL DEFAULT 30,
      approval_snapshot_json TEXT NOT NULL DEFAULT '{}',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS content_items (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      project_id TEXT,
      batch_id TEXT,
      agent_id TEXT,
      source_task_id TEXT,
      current_media_asset_id TEXT,
      current_version_number INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      hashtags TEXT NOT NULL DEFAULT '',
      platform_captions_json TEXT NOT NULL DEFAULT '{}',
      target_account_ids_json TEXT NOT NULL DEFAULT '[]',
      privacy_status TEXT NOT NULL DEFAULT 'public',
      pipeline_stage TEXT NOT NULL DEFAULT 'idea',
      review_status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by TEXT,
      reviewed_at TEXT,
      review_notes TEXT,
      latest_approval_id TEXT,
      latest_post_id TEXT,
      scheduled_at TEXT,
      production_metadata_json TEXT NOT NULL DEFAULT '{}',
      telegram_card_chat_id TEXT,
      telegram_card_message_id INTEGER,
      idempotency_key TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS media_versions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      content_item_id TEXT NOT NULL,
      media_asset_id TEXT NOT NULL,
      version_number INTEGER NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 0,
      change_summary TEXT NOT NULL DEFAULT '',
      source_task_id TEXT,
      revision_id TEXT,
      created_by_type TEXT NOT NULL DEFAULT 'agent',
      created_by_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE (content_item_id, version_number),
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS content_revisions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      content_item_id TEXT NOT NULL,
      agent_id TEXT,
      source_version_number INTEGER NOT NULL DEFAULT 1,
      target_version_number INTEGER,
      source_media_asset_id TEXT,
      result_media_asset_id TEXT,
      task_id TEXT,
      instructions TEXT NOT NULL,
      references_json TEXT NOT NULL DEFAULT '[]',
      requested_by_type TEXT NOT NULL DEFAULT 'super_admin',
      requested_by_id TEXT,
      status TEXT NOT NULL DEFAULT 'requested',
      resolution_notes TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
    );
  `);

  // Phase 4 additive columns on existing tables
  ensureCol('ai_agents', 'is_paused', 'INTEGER NOT NULL DEFAULT 0');
  ensureCol('ai_agents', 'paused_at', 'TEXT');
  ensureCol('ai_agents', 'pause_reason', 'TEXT');
  ensureCol('ai_agents', 'capabilities_json', `TEXT NOT NULL DEFAULT '{"revision":false,"batch":false,"usage_metrics":false}'`);

  ensureCol('media_assets', 'content_item_id', 'TEXT');
  ensureCol('media_assets', 'project_id', 'TEXT');
  ensureCol('media_assets', 'batch_id', 'TEXT');
  ensureCol('media_assets', 'version_number', 'INTEGER');
  ensureCol('media_assets', 'is_current_version', 'INTEGER NOT NULL DEFAULT 1');

  ensureCol('agent_tasks', 'project_id', 'TEXT');
  ensureCol('agent_tasks', 'content_item_id', 'TEXT');
  ensureCol('agent_tasks', 'batch_id', 'TEXT');
  ensureCol('agent_tasks', 'revision_id', 'TEXT');
  ensureCol('agent_tasks', 'usage_metrics_json', `TEXT NOT NULL DEFAULT '{}'`);

  ensureCol('telegram_chat_states', 'pending_input_type', 'TEXT');
  ensureCol('telegram_chat_states', 'pending_input_payload_json', `TEXT NOT NULL DEFAULT '{}'`);
  ensureCol('telegram_chat_states', 'pending_input_expires_at', 'TEXT');

  ensureCol('telegram_publishing_approvals', 'content_item_id', 'TEXT');
  ensureCol('telegram_publishing_approvals', 'batch_id', 'TEXT');
  ensureCol('telegram_publishing_approvals', 'media_version_number', 'INTEGER');

  ensureCol('posts', 'project_id', 'TEXT');
  ensureCol('posts', 'content_item_id', 'TEXT');
  ensureCol('posts', 'batch_id', 'TEXT');
  ensureCol('posts', 'media_version_number', 'INTEGER');

  ensureCol('app_settings', 'phase4_flags_json', `TEXT NOT NULL DEFAULT '{}'`);

  ensureCol('telegram_outbound_outbox', 'message_type', `TEXT NOT NULL DEFAULT 'text'`);
  ensureCol('telegram_outbound_outbox', 'media_url', 'TEXT');
  ensureCol('telegram_outbound_outbox', 'reply_markup_json', `TEXT NOT NULL DEFAULT '{}'`);
  ensureCol('telegram_outbound_outbox', 'parse_mode', `TEXT NOT NULL DEFAULT 'HTML'`);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_jobs_ig_processing
      ON publish_jobs (platform, status, next_check_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_worker_lock
      ON publish_jobs (locked_at, worker_lock_expires_at);
    CREATE INDEX IF NOT EXISTS idx_media_ws_agent
      ON media_assets (workspace_id, agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_posts_ws_agent
      ON posts (workspace_id, agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_ws_agent
      ON publish_jobs (workspace_id, agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_api_keys_agent
      ON api_keys (workspace_id, agent_id);
    CREATE INDEX IF NOT EXISTS idx_content_projects_ws_agent
      ON content_projects (workspace_id, agent_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_content_batches_ws_status
      ON content_batches (workspace_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_content_items_ws_stage
      ON content_items (workspace_id, pipeline_stage, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_content_items_ws_project_batch
      ON content_items (workspace_id, project_id, batch_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_media_versions_item
      ON media_versions (workspace_id, content_item_id, version_number DESC);
    CREATE INDEX IF NOT EXISTS idx_content_revisions_item
      ON content_revisions (workspace_id, content_item_id, created_at DESC);
  `);
}

export function getTrustedProductionUrl(workspaceId?: string): string | null {
  if (workspaceId) {
    const row = db
      .prepare(`SELECT production_url FROM app_settings WHERE workspace_id = ?`)
      .get(workspaceId) as { production_url: string | null } | undefined;
    if (row?.production_url) {
      try {
        return normalizeTrustedProductionUrl(row.production_url);
      } catch {
        return null;
      }
    }
  } else {
    const row = db
      .prepare(`SELECT production_url FROM app_settings WHERE production_url IS NOT NULL LIMIT 1`)
      .get() as { production_url: string | null } | undefined;
    if (row?.production_url) {
      try {
        return normalizeTrustedProductionUrl(row.production_url);
      } catch {
        return null;
      }
    }
  }

  const envUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (envUrl) {
    try {
      return normalizeTrustedProductionUrl(envUrl);
    } catch {
      return null;
    }
  }

  return null;
}

export const PLATFORMS = ['youtube', 'tiktok', 'facebook', 'instagram'] as const;
export type PlatformType = (typeof PLATFORMS)[number];

export function ensureDefaultIntegrationRows(workspaceId: string): void {
  const ts = nowIso();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO integration_configs (
      id, workspace_id, platform, is_enabled, status, scopes_json, config_metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, 0, 'Not Configured', ?, '{}', ?, ?)
  `);

  const defaultScopes: Record<PlatformType, string[]> = {
    youtube: [
      'https://www.googleapis.com/auth/youtube.upload',
      'https://www.googleapis.com/auth/youtube.readonly',
    ],
    tiktok: ['user.info.basic', 'video.publish', 'video.upload'],
    facebook: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
    instagram: ['instagram_basic', 'instagram_content_publish', 'pages_show_list'],
  };

  for (const platform of PLATFORMS) {
    stmt.run(newId(), workspaceId, platform, JSON.stringify(defaultScopes[platform]), ts, ts);
  }
}
