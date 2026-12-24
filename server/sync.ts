import { db, IS_SERVERLESS, normalizeUtcIso } from './db.ts';
import { getInfraStatus } from './config.ts';
import {
  classifyPostgrestError,
  createSupabaseAdminClient,
  getSupabasePublicConfig,
  sanitizeSupabaseErrorMessage,
} from './supabase.ts';
import { invalidateTtlPrefix, runWithTtlDedup, shouldRunThrottledWrite } from './httpUtils.ts';
import {
  acquireSharedThrottleSlot,
  sharedCacheDelete,
  sharedCacheGetJson,
  sharedCacheSetJson,
} from './sharedCache.ts';

const lastChangeMarkers = new Map<string, string>();

export class SupabasePersistenceError extends Error {
  httpStatus: number;
  errorCode: string;
  errorCategory: string;

  constructor(params: {
    httpStatus: number;
    errorCode: string;
    errorCategory: string;
    message: string;
  }) {
    super(params.message);
    this.name = 'SupabasePersistenceError';
    this.httpStatus = params.httpStatus;
    this.errorCode = params.errorCode;
    this.errorCategory = params.errorCategory;
  }
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface SyncParityTable {
  table: string;
  localCount: number;
  remoteCount: number | null;
  inSync: boolean;
  error?: string;
}

export interface SupabaseSyncResult {
  configured: boolean;
  ok: boolean;
  syncedCounts: Record<string, number>;
  errors: string[];
  message: string;
}

export interface SyncParityReport {
  configured: boolean;
  ok: boolean;
  inSync: boolean;
  tables: SyncParityTable[];
  message: string;
}


export async function syncWorkspaceToSupabase(workspaceId?: string): Promise<SupabaseSyncResult> {
  const admin = createSupabaseAdminClient();
  if (!admin) {
    return {
      configured: false,
      ok: false,
      syncedCounts: {},
      errors: ['Supabase client tidak tersedia.'],
      message: 'Variabel Supabase belum dikonfigurasi.',
    };
  }

  const syncedCounts: Record<string, number> = {};
  const errors: string[] = [];

  const upsertBatch = async (
    table: string,
    rows: Record<string, unknown>[],
    onConflict = 'id'
  ): Promise<void> => {
    if (!rows.length) {
      syncedCounts[table] = 0;
      return;
    }
    const { error } = await admin.from(table).upsert(rows, { onConflict });
    if (error) {
      errors.push(`${table}: ${sanitizeSupabaseErrorMessage(error.message)}`);
      syncedCounts[table] = 0;
    } else {
      syncedCounts[table] = rows.length;
    }
  };

  try {
    const wsFilter = workspaceId ? `WHERE workspace_id = ?` : '';
    const wsArgs = workspaceId ? [workspaceId] : [];

    // 1. Workspaces (compatible with both pre- and post-single-owner migration schemas)
    const workspaces = (
      workspaceId
        ? db.prepare(`SELECT * FROM workspaces WHERE id = ?`).all(workspaceId)
        : db.prepare(`SELECT * FROM workspaces`).all()
    ) as Array<Record<string, unknown>>;
    if (!workspaces.length) {
      syncedCounts.workspaces = 0;
    } else {
      const mappedWorkspaces = workspaces.map((w) => ({
        id: w.id,
        name: w.name,
        slug: w.slug,
        owner_id: w.owner_id,
        is_primary: Boolean(w.is_primary),
        archived_at: w.archived_at ?? null,
        created_at: w.created_at,
        updated_at: w.updated_at,
      }));
      const { error: wsErr } = await admin.from('workspaces').upsert(mappedWorkspaces, { onConflict: 'id' });
      if (wsErr && ((wsErr as { code?: string }).code === 'PGRST204' || /column.*workspaces/i.test(wsErr.message || ''))) {
        const legacyWorkspaces = workspaces.map((w) => ({
          id: w.id,
          name: w.name,
          slug: w.slug,
          owner_id: w.owner_id,
          created_at: w.created_at,
          updated_at: w.updated_at,
        }));
        await upsertBatch('workspaces', legacyWorkspaces, 'id');
      } else if (wsErr) {
        errors.push(`workspaces: ${sanitizeSupabaseErrorMessage(wsErr.message)}`);
        syncedCounts.workspaces = 0;
      } else {
        syncedCounts.workspaces = mappedWorkspaces.length;
      }
    }

    // 2. Profiles (NEVER auto-create auth.users during sync; only sync profiles backed by existing auth.users)
    const profiles = db
      .prepare(`SELECT * FROM profiles ${wsFilter}`)
      .all(...wsArgs) as Array<{
      id: string;
      workspace_id: string | null;
      full_name: string;
      email: string;
      password_hash: string;
      role: string;
      is_super_admin?: number;
      archived_at?: string | null;
      created_at: string;
      updated_at: string;
    }>;

    const mappedProfiles: Record<string, unknown>[] = [];
    for (const p of profiles) {
      const existingAuth = await admin.auth.admin.getUserById(p.id).catch(() => null);
      if (!existingAuth || existingAuth.error || !existingAuth.data?.user) {
        continue;
      }
      mappedProfiles.push({
        id: p.id,
        workspace_id: p.workspace_id,
        full_name: p.full_name,
        email: p.email,
        password_hash: p.password_hash,
        role: p.role,
        is_super_admin: Boolean(p.is_super_admin || p.role === 'super_admin'),
        archived_at: p.archived_at ?? null,
        created_at: p.created_at,
        updated_at: p.updated_at,
      });
    }
    if (!mappedProfiles.length) {
      syncedCounts.profiles = 0;
    } else {
      const { error: profErr } = await admin.from('profiles').upsert(mappedProfiles, { onConflict: 'id' });
      if (
        profErr &&
        ((profErr as { code?: string }).code === 'PGRST204' ||
          /column.*profiles|profiles_role_check/i.test(profErr.message || ''))
      ) {
        // Fallback for pre-migration Supabase schema where role check only allows ('admin', 'operator')
        const legacyProfiles = mappedProfiles.map((mp) => ({
          id: mp.id,
          workspace_id: mp.workspace_id,
          full_name: mp.full_name,
          email: mp.email,
          password_hash: mp.password_hash,
          role: mp.role === 'super_admin' ? 'admin' : mp.role === 'disabled' ? 'operator' : mp.role,
          created_at: mp.created_at,
          updated_at: mp.updated_at,
        }));
        await upsertBatch('profiles', legacyProfiles, 'id');
      } else if (profErr) {
        errors.push(`profiles: ${sanitizeSupabaseErrorMessage(profErr.message)}`);
        syncedCounts.profiles = 0;
      } else {
        syncedCounts.profiles = mappedProfiles.length;
      }
    }

    const toEpochMs = (iso: unknown): number => {
      if (typeof iso !== 'string' || !iso) return 0;
      const ms = new Date(iso).getTime();
      return Number.isFinite(ms) ? ms : 0;
    };

    const isCheckViolation = (err: unknown): boolean => {
      if (!err || typeof err !== 'object') return false;
      const code = (err as { code?: string }).code;
      const msg = String((err as { message?: string }).message || '');
      return code === '23514' || /violates check constraint/i.test(msg);
    };

    const legacyIntegrationStatus = (status: string): string => {
      if (status === 'Refreshing Token') return 'Connected';
      if (status === 'Reconnection Required') return 'Token Expired';
      if (status === 'Insufficient Permissions') return 'Approval Required';
      return status;
    };

    const legacyAccountStatus = (status: string): string => {
      if (status === 'Refreshing Token') return 'Connected';
      if (status === 'Reconnection Required') return 'Token Expired';
      if (status === 'Insufficient Permissions') return 'Approval Required';
      return status;
    };

    // 3. Integration configs — SAFE merge (conflict target: workspace_id,platform; never overwrite valid remote creds with empty local defaults)
    const intRows = db
      .prepare(`SELECT * FROM integration_configs ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!intRows.length) {
      syncedCounts.integration_configs = 0;
    } else {
      let remoteIntQuery = admin.from('integration_configs').select('id,workspace_id,platform,client_id_encrypted,client_secret_encrypted,updated_at');
      if (workspaceId) remoteIntQuery = remoteIntQuery.eq('workspace_id', workspaceId);
      const { data: remoteInts } = await remoteIntQuery;
      const remoteIntMap = new Map<string, Record<string, unknown>>();
      for (const ri of (remoteInts || []) as Array<Record<string, unknown>>) {
        remoteIntMap.set(`${ri.workspace_id}:${ri.platform}`, ri);
      }

      const safeIntPayloads: Record<string, unknown>[] = [];
      for (const r of intRows) {
        const key = `${r.workspace_id}:${r.platform}`;
        const remote = remoteIntMap.get(key);
        const localHasCreds = Boolean(r.client_id_encrypted && r.client_secret_encrypted);
        const remoteHasCreds = Boolean(remote?.client_id_encrypted && remote?.client_secret_encrypted);

        // NEVER overwrite configured remote integration credentials with an empty local default row
        if (remoteHasCreds && !localHasCreds) {
          continue;
        }
        // Skip pushing stale local row when remote is strictly newer
        if (remote && toEpochMs(remote.updated_at) > toEpochMs(r.updated_at)) {
          continue;
        }

        const resolvedId = remote?.id ? String(remote.id) : String(r.id);
        const metaObj = safeJsonParse<Record<string, unknown>>(r.config_metadata_json as string, {});
        safeIntPayloads.push({
          id: resolvedId,
          workspace_id: r.workspace_id,
          platform: r.platform,
          client_id_encrypted: r.client_id_encrypted ?? null,
          client_secret_encrypted: r.client_secret_encrypted ?? null,
          client_id_masked: r.client_id_masked ?? null,
          client_secret_masked: r.client_secret_masked ?? null,
          is_enabled: Boolean(r.is_enabled),
          status: r.status,
          scopes: safeJsonParse<string[]>(r.scopes_json as string, []),
          config_metadata: { ...metaObj, auth_status: r.status },
          last_tested_at: r.last_tested_at ?? null,
          last_error: r.last_error ?? null,
          created_at: r.created_at,
          updated_at: r.updated_at,
        });
      }

      if (!safeIntPayloads.length) {
        syncedCounts.integration_configs = 0;
      } else {
        const { error: intErr } = await admin
          .from('integration_configs')
          .upsert(safeIntPayloads, { onConflict: 'workspace_id,platform' });
        if (intErr && isCheckViolation(intErr)) {
          const fallbackPayloads = safeIntPayloads.map((p) => ({
            ...p,
            status: legacyIntegrationStatus(String(p.status || 'Not Configured')),
          }));
          await upsertBatch('integration_configs', fallbackPayloads, 'workspace_id,platform');
        } else if (intErr) {
          errors.push(`integration_configs: ${sanitizeSupabaseErrorMessage(intErr.message)}`);
          syncedCounts.integration_configs = 0;
        } else {
          syncedCounts.integration_configs = safeIntPayloads.length;
        }
      }
    }

    // 4. Social accounts — SAFE merge (conflict target: workspace_id,platform,platform_account_id; preserve remote IDs & newer states)
    const accRows = db
      .prepare(`SELECT * FROM social_accounts ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    const localToRemoteAccountId = new Map<string, string>();
    if (!accRows.length) {
      syncedCounts.social_accounts = 0;
    } else {
      let remoteAccQuery = admin
        .from('social_accounts')
        .select('id,workspace_id,platform,platform_account_id,updated_at');
      if (workspaceId) remoteAccQuery = remoteAccQuery.eq('workspace_id', workspaceId);
      const { data: remoteAccs } = await remoteAccQuery;
      const remoteAccMap = new Map<string, Record<string, unknown>>();
      for (const ra of (remoteAccs || []) as Array<Record<string, unknown>>) {
        remoteAccMap.set(`${ra.workspace_id}:${ra.platform}:${ra.platform_account_id}`, ra);
      }

      const safeAccPayloads: Record<string, unknown>[] = [];
      for (const r of accRows) {
        const key = `${r.workspace_id}:${r.platform}:${r.platform_account_id}`;
        const remote = remoteAccMap.get(key);
        const resolvedId = remote?.id ? String(remote.id) : String(r.id);
        localToRemoteAccountId.set(String(r.id), resolvedId);

        if (remote && toEpochMs(remote.updated_at) > toEpochMs(r.updated_at)) {
          continue;
        }

        const metaObj = safeJsonParse<Record<string, unknown>>(r.metadata_json as string, {});
        safeAccPayloads.push({
          id: resolvedId,
          workspace_id: r.workspace_id,
          platform: r.platform,
          platform_account_id: r.platform_account_id,
          username: r.username ?? null,
          display_name: r.display_name,
          profile_picture_url: r.profile_picture_url ?? null,
          connection_status: r.connection_status,
          is_default: Boolean(r.is_default),
          token_expires_at: r.token_expires_at ?? null,
          last_synced_at: r.last_synced_at ?? null,
          last_error: r.last_error ?? null,
          archived_at: (r.archived_at as string) ?? null,
          metadata: { ...metaObj, auth_status: r.connection_status },
          created_at: r.created_at,
          updated_at: r.updated_at,
        });
      }

      if (!safeAccPayloads.length) {
        syncedCounts.social_accounts = 0;
      } else {
        const { error: accErr } = await admin
          .from('social_accounts')
          .upsert(safeAccPayloads, { onConflict: 'workspace_id,platform,platform_account_id' });
        if (
          accErr &&
          (isCheckViolation(accErr) ||
            (accErr as { code?: string }).code === 'PGRST204' ||
            /archived_at|column.*social_accounts/i.test(accErr.message || ''))
        ) {
          const fallbackPayloads = safeAccPayloads.map(({ archived_at: _arch, ...p }) => ({
            ...p,
            connection_status: legacyAccountStatus(String(p.connection_status || 'Connected')),
          }));
          await upsertBatch('social_accounts', fallbackPayloads, 'workspace_id,platform,platform_account_id');
        } else if (accErr) {
          errors.push(`social_accounts: ${sanitizeSupabaseErrorMessage(accErr.message)}`);
          syncedCounts.social_accounts = 0;
        } else {
          syncedCounts.social_accounts = safeAccPayloads.length;
        }
      }
    }

    // 5. OAuth credentials & states — SAFE merge (conflict target: social_account_id; NEVER overwrite newer rotated tokens or discard valid refresh tokens)
    const oauthCreds = db
      .prepare(`SELECT * FROM oauth_credentials ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!oauthCreds.length) {
      syncedCounts.oauth_credentials = 0;
    } else {
      let remoteCredQuery = admin
        .from('oauth_credentials')
        .select('id,social_account_id,refresh_token_encrypted,rotated_at,updated_at');
      if (workspaceId) remoteCredQuery = remoteCredQuery.eq('workspace_id', workspaceId);
      const { data: remoteCreds } = await remoteCredQuery;
      const remoteCredMap = new Map<string, Record<string, unknown>>();
      for (const rc of (remoteCreds || []) as Array<Record<string, unknown>>) {
        remoteCredMap.set(String(rc.social_account_id), rc);
      }

      const safeCredPayloads: Record<string, unknown>[] = [];
      for (const c of oauthCreds) {
        const resolvedAccountId =
          localToRemoteAccountId.get(String(c.social_account_id)) || String(c.social_account_id);
        const remote = remoteCredMap.get(resolvedAccountId);
        if (remote) {
          const remoteRecency = Math.max(toEpochMs(remote.rotated_at), toEpochMs(remote.updated_at));
          const localRecency = Math.max(toEpochMs(c.rotated_at), toEpochMs(c.updated_at));
          // NEVER overwrite a newer rotated credential in Supabase with a stale local SQLite copy
          if (remoteRecency > localRecency) {
            continue;
          }
        }

        safeCredPayloads.push({
          ...c,
          id: remote?.id ? String(remote.id) : c.id,
          social_account_id: resolvedAccountId,
          // NEVER wipe a valid remote encrypted refresh token with null
          refresh_token_encrypted:
            c.refresh_token_encrypted ?? (remote?.refresh_token_encrypted as string | null) ?? null,
        });
      }

      await upsertBatch('oauth_credentials', safeCredPayloads, 'social_account_id');
    }

    const oauthStates = db
      .prepare(`SELECT * FROM oauth_states ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    await upsertBatch('oauth_states', oauthStates, 'state');

    // 6. Account groups & members
    const groups = db
      .prepare(`SELECT * FROM account_groups ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!groups.length) {
      syncedCounts.account_groups = 0;
    } else {
      const mappedGroups = groups.map((g) => ({
        id: g.id,
        workspace_id: g.workspace_id,
        name: g.name,
        description: g.description ?? null,
        is_default: Boolean(g.is_default),
        archived_at: g.archived_at ?? null,
        created_at: g.created_at,
        updated_at: g.updated_at,
      }));
      const { error: grpErr } = await admin.from('account_groups').upsert(mappedGroups, { onConflict: 'id' });
      if (grpErr && ((grpErr as { code?: string }).code === 'PGRST204' || /archived_at|column.*account_groups/i.test(grpErr.message || ''))) {
        await upsertBatch(
          'account_groups',
          groups.map((g) => ({
            id: g.id,
            workspace_id: g.workspace_id,
            name: g.name,
            description: g.description ?? null,
            is_default: Boolean(g.is_default),
            created_at: g.created_at,
            updated_at: g.updated_at,
          })),
          'id'
        );
      } else if (grpErr) {
        errors.push(`account_groups: ${sanitizeSupabaseErrorMessage(grpErr.message)}`);
        syncedCounts.account_groups = 0;
      } else {
        syncedCounts.account_groups = mappedGroups.length;
      }
    }

    const groupMembers = workspaceId
      ? (db
          .prepare(
            `SELECT m.* FROM account_group_members m
             JOIN account_groups g ON g.id = m.group_id
             WHERE g.workspace_id = ?`
          )
          .all(workspaceId) as Array<Record<string, unknown>>)
      : (db.prepare(`SELECT * FROM account_group_members`).all() as Array<Record<string, unknown>>);
    await upsertBatch('account_group_members', groupMembers, 'id');

    // 6B. AI Agents (optional until Migration 007 is applied)
    const agentsRows = db
      .prepare(`SELECT * FROM ai_agents ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (agentsRows.length > 0) {
      const mappedAgents = agentsRows.map((ag) => ({
        id: ag.id,
        workspace_id: ag.workspace_id,
        name: ag.name,
        slug: ag.slug,
        description: (ag.description as string) || '',
        agent_type: (ag.agent_type as string) || 'muse_ai',
        avatar_icon: (ag.avatar_icon as string) || 'bot',
        is_enabled: Boolean(ag.is_enabled),
        allowed_group_ids: safeJsonParse<string[]>(ag.allowed_group_ids_json as string, []),
        allowed_account_ids: safeJsonParse<string[]>(ag.allowed_account_ids_json as string, []),
        permissions: safeJsonParse<string[]>(ag.permissions_json as string, []),
        approval_required: ag.approval_required !== 0,
        last_activity_at: ag.last_activity_at ?? null,
        last_heartbeat_at: ag.last_heartbeat_at ?? null,
        telegram_routing_metadata: safeJsonParse<Record<string, unknown>>(ag.telegram_routing_metadata_json as string, {}),
        metadata: safeJsonParse<Record<string, unknown>>(ag.metadata_json as string, {}),
        archived_at: ag.archived_at ?? null,
        created_at: ag.created_at,
        updated_at: ag.updated_at,
      }));
      const { error: agErr } = await admin.from('ai_agents').upsert(mappedAgents, { onConflict: 'id' });
      if (!agErr) {
        syncedCounts.ai_agents = mappedAgents.length;
      } else if (!((agErr as { code?: string }).code === '42P01' || (agErr as { code?: string }).code === 'PGRST205')) {
        errors.push(`ai_agents: ${sanitizeSupabaseErrorMessage(agErr.message)}`);
      }
    }

    // 7. App settings (needs account_groups synced first because of default_account_group_id FK)
    const appSettings = db
      .prepare(`SELECT * FROM app_settings ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!appSettings.length) {
      syncedCounts.app_settings = 0;
    } else {
      const mappedSettings = appSettings.map((s) => ({
        workspace_id: s.workspace_id,
        app_name: s.app_name,
        production_url: s.production_url ?? null,
        timezone: s.timezone,
        default_publish_interval_minutes: s.default_publish_interval_minutes,
        default_account_group_id: s.default_account_group_id ?? null,
        default_max_retries: s.default_max_retries,
        retry_backoff_seconds: s.retry_backoff_seconds,
        default_retention_hours: s.default_retention_hours,
        failed_retention_hours: s.failed_retention_hours,
        media_retention_mode: (s.media_retention_mode as string) || 'indefinite',
        media_retention_days:
          s.media_retention_days !== null && s.media_retention_days !== undefined
            ? Number(s.media_retention_days)
            : null,
        auto_cleanup_enabled: Boolean(s.auto_cleanup_enabled),
        theme_mode: s.theme_mode,
        public_registration_enabled: Boolean(s.public_registration_enabled),
        updated_at: s.updated_at,
      }));
      const { error: settingsErr } = await admin
        .from('app_settings')
        .upsert(mappedSettings, { onConflict: 'workspace_id' });
      if (
        settingsErr &&
        ((settingsErr as { code?: string }).code === 'PGRST204' ||
          /media_retention_|column.*app_settings/i.test(settingsErr.message || ''))
      ) {
        const legacySettings = appSettings.map((s) => ({
          workspace_id: s.workspace_id,
          app_name: s.app_name,
          production_url: s.production_url ?? null,
          timezone: s.timezone,
          default_publish_interval_minutes: s.default_publish_interval_minutes,
          default_account_group_id: s.default_account_group_id ?? null,
          default_max_retries: s.default_max_retries,
          retry_backoff_seconds: s.retry_backoff_seconds,
          default_retention_hours: s.default_retention_hours,
          failed_retention_hours: s.failed_retention_hours,
          auto_cleanup_enabled: Boolean(s.auto_cleanup_enabled),
          theme_mode: s.theme_mode,
          public_registration_enabled: Boolean(s.public_registration_enabled),
          updated_at: s.updated_at,
        }));
        await upsertBatch('app_settings', legacySettings, 'workspace_id');
      } else if (settingsErr) {
        errors.push(`app_settings: ${sanitizeSupabaseErrorMessage(settingsErr.message)}`);
        syncedCounts.app_settings = 0;
      } else {
        syncedCounts.app_settings = mappedSettings.length;
      }
    }

    // 8. Media assets, posts, post_targets, publish_jobs, attempts, logs
    // Guard: NEVER let stale local SQLite overwrite deleted or newer authoritative Supabase media rows!
    const mediaAssets = db
      .prepare(`SELECT * FROM media_assets ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!mediaAssets.length) {
      syncedCounts.media_assets = 0;
    } else {
      const remoteMediaMap = new Map<
        string,
        { status: string; storage_status: string | null; deleted_at: string | null; updated_at: string | null }
      >();
      try {
        let rmQ = admin.from('media_assets').select('id,status,storage_status,deleted_at,updated_at');
        if (workspaceId) rmQ = rmQ.eq('workspace_id', workspaceId);
        const { data: rmRows, error: rmErr } = await rmQ;
        if (!rmErr && Array.isArray(rmRows)) {
          for (const r of rmRows as Array<Record<string, unknown>>) {
            remoteMediaMap.set(String(r.id), {
              status: String(r.status || 'ready'),
              storage_status: (r.storage_status as string) ?? null,
              deleted_at: normalizeUtcIso(r.deleted_at),
              updated_at: normalizeUtcIso(r.updated_at),
            });
          }
        } else if (rmErr && ((rmErr as { code?: string }).code === 'PGRST204' || /column.*media_assets/i.test(rmErr.message || ''))) {
          let rmLegacyQ = admin.from('media_assets').select('id,status,deleted_at,updated_at');
          if (workspaceId) rmLegacyQ = rmLegacyQ.eq('workspace_id', workspaceId);
          const { data: rmLegacyRows } = await rmLegacyQ;
          for (const r of (rmLegacyRows || []) as Array<Record<string, unknown>>) {
            remoteMediaMap.set(String(r.id), {
              status: String(r.status || 'ready'),
              storage_status: r.deleted_at || r.status === 'deleted' ? 'deleted' : 'available',
              deleted_at: normalizeUtcIso(r.deleted_at),
              updated_at: normalizeUtcIso(r.updated_at),
            });
          }
        }
      } catch {
        // Best-effort guard read
      }

      const staleIdsToPullDown: string[] = [];
      const mediaToPush = mediaAssets.filter((m) => {
        const id = String(m.id);
        const remote = remoteMediaMap.get(id);
        if (!remote) return true;

        const remoteIsDeleted =
          Boolean(remote.deleted_at) || remote.status === 'deleted' || remote.storage_status === 'deleted';
        const localIsDeleted =
          Boolean(m.deleted_at) || String(m.status || '') === 'deleted' || String(m.storage_status || '') === 'deleted';

        // Never resurrect an authoritatively deleted Supabase media asset from stale local SQLite
        if (remoteIsDeleted && !localIsDeleted) {
          staleIdsToPullDown.push(id);
          return false;
        }
        // Never overwrite a strictly newer Supabase record with older local SQLite state
        const remoteMs = toEpochMs(remote.updated_at);
        const localMs = toEpochMs(m.updated_at);
        if (remoteMs > localMs && !localIsDeleted) {
          staleIdsToPullDown.push(id);
          return false;
        }
        return true;
      });

      // Heal stale local SQLite rows immediately from Supabase
      if (staleIdsToPullDown.length > 0) {
        try {
          const { data: freshRows } = await admin
            .from('media_assets')
            .select('*')
            .in('id', staleIdsToPullDown);
          if (Array.isArray(freshRows) && freshRows.length > 0) {
            db.exec('PRAGMA foreign_keys = OFF;');
            try {
              for (const fr of freshRows as Array<Record<string, unknown>>) {
                hydrateSingleMediaAssetRowLocally(fr);
              }
            } finally {
              db.exec('PRAGMA foreign_keys = ON;');
            }
          }
        } catch {
          // Non-fatal heal
        }
      }

      if (!mediaToPush.length) {
        syncedCounts.media_assets = 0;
      } else {
        const fullMediaPayloads = mediaToPush.map((m) => mapLocalMediaAssetToRemote(m, false));
        const { error: mediaErr } = await admin
          .from('media_assets')
          .upsert(fullMediaPayloads, { onConflict: 'id' });
        if (
          mediaErr &&
          ((mediaErr as { code?: string }).code === 'PGRST204' ||
            /column.*media_assets/i.test(mediaErr.message || ''))
        ) {
          const legacyMediaPayloads = mediaToPush.map((m) => mapLocalMediaAssetToRemote(m, true));
          await upsertBatch('media_assets', legacyMediaPayloads, 'id');
        } else if (mediaErr) {
          errors.push(`media_assets: ${sanitizeSupabaseErrorMessage(mediaErr.message)}`);
          syncedCounts.media_assets = 0;
        } else {
          syncedCounts.media_assets = fullMediaPayloads.length;
        }
      }
    }

    const postsRaw = db
      .prepare(`SELECT * FROM posts ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!postsRaw.length) {
      syncedCounts.posts = 0;
    } else {
      const mappedPosts = postsRaw.map((p) => ({
        id: p.id,
        workspace_id: p.workspace_id,
        media_asset_id: p.media_asset_id,
        title: p.title,
        universal_caption: p.universal_caption,
        hashtags: p.hashtags,
        tags: (p.tags as string) || '',
        instructions: safeJsonParse<Record<string, unknown>>(p.instructions_json as string, {}),
        source_type: p.source_type,
        agent_id: (p.agent_id as string) ?? null,
        api_key_id: (p.api_key_id as string) ?? null,
        schedule_mode: p.schedule_mode,
        scheduled_at: p.scheduled_at ?? null,
        idempotency_key: p.idempotency_key ?? null,
        created_at: p.created_at,
        updated_at: p.updated_at,
      }));
      const { error: postsErr } = await admin.from('posts').upsert(mappedPosts, { onConflict: 'id' });
      if (postsErr && ((postsErr as { code?: string }).code === 'PGRST204' || /column.*posts/i.test(postsErr.message || ''))) {
        const legacyPosts = postsRaw.map((p) => ({
          id: p.id,
          workspace_id: p.workspace_id,
          media_asset_id: p.media_asset_id,
          title: p.title,
          universal_caption: p.universal_caption,
          hashtags: p.hashtags,
          source_type: p.source_type === 'ai_agent' ? 'muse_agent' : p.source_type,
          schedule_mode: p.schedule_mode,
          scheduled_at: p.scheduled_at ?? null,
          idempotency_key: p.idempotency_key ?? null,
          created_at: p.created_at,
          updated_at: p.updated_at,
        }));
        await upsertBatch('posts', legacyPosts, 'id');
      } else if (postsErr) {
        errors.push(`posts: ${sanitizeSupabaseErrorMessage(postsErr.message)}`);
        syncedCounts.posts = 0;
      } else {
        syncedCounts.posts = mappedPosts.length;
      }
    }

    const postTargets = workspaceId
      ? (db
          .prepare(
            `SELECT pt.* FROM post_targets pt
             JOIN posts p ON p.id = pt.post_id
             WHERE p.workspace_id = ?`
          )
          .all(workspaceId) as Array<Record<string, unknown>>)
      : (db.prepare(`SELECT * FROM post_targets`).all() as Array<Record<string, unknown>>);
    await upsertBatch(
      'post_targets',
      postTargets.map((pt) => ({
        id: pt.id,
        post_id: pt.post_id,
        social_account_id: pt.social_account_id,
        platform: pt.platform,
        custom_caption: pt.custom_caption ?? null,
        custom_title: pt.custom_title ?? null,
        privacy_status: pt.privacy_status,
        platform_options: safeJsonParse<Record<string, unknown>>(pt.platform_options_json as string, {}),
        created_at: pt.created_at,
      })),
      'id'
    );

    const jobs = db
      .prepare(`SELECT * FROM publish_jobs ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!jobs.length) {
      syncedCounts.publish_jobs = 0;
    } else {
      let remoteJobsQuery = admin.from('publish_jobs').select('id,updated_at');
      if (workspaceId) remoteJobsQuery = remoteJobsQuery.eq('workspace_id', workspaceId);
      const { data: remoteJobs } = await remoteJobsQuery;
      const remoteJobMap = new Map<string, number>();
      for (const rj of (remoteJobs || []) as Array<Record<string, unknown>>) {
        remoteJobMap.set(String(rj.id), toEpochMs(rj.updated_at));
      }

      const freshJobs = jobs.filter((j) => {
        const remoteMs = remoteJobMap.get(String(j.id)) || 0;
        const localMs = toEpochMs(j.updated_at);
        return localMs >= remoteMs;
      });

      if (!freshJobs.length) {
        syncedCounts.publish_jobs = 0;
      } else {
        const fullJobPayloads = freshJobs.map((j) => mapLocalPublishJobToRemote(j, false));
        const { error: jobErr } = await admin
          .from('publish_jobs')
          .upsert(fullJobPayloads, { onConflict: 'id' });
        if (
          jobErr &&
          ((jobErr as { code?: string }).code === 'PGRST204' ||
            isCheckViolation(jobErr) ||
            /column.*publish_jobs|publish_jobs_status_check/i.test(jobErr.message || ''))
        ) {
          const legacyJobPayloads = freshJobs.map((j) => mapLocalPublishJobToRemote(j, true));
          await upsertBatch('publish_jobs', legacyJobPayloads, 'id');
        } else if (jobErr) {
          errors.push(`publish_jobs: ${sanitizeSupabaseErrorMessage(jobErr.message)}`);
          syncedCounts.publish_jobs = 0;
        } else {
          syncedCounts.publish_jobs = fullJobPayloads.length;
        }
      }
    }

    const attempts = workspaceId
      ? (db
          .prepare(
            `SELECT pa.* FROM publish_attempts pa
             JOIN publish_jobs pj ON pj.id = pa.publish_job_id
             WHERE pj.workspace_id = ?`
          )
          .all(workspaceId) as Array<Record<string, unknown>>)
      : (db.prepare(`SELECT * FROM publish_attempts`).all() as Array<Record<string, unknown>>);
    await upsertBatch('publish_attempts', attempts, 'id');

    const logs = db
      .prepare(`SELECT * FROM publish_logs ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    await upsertBatch(
      'publish_logs',
      logs.map((l) => ({
        id: l.id,
        workspace_id: l.workspace_id,
        publish_job_id: l.publish_job_id,
        level: l.level,
        message: l.message,
        context: safeJsonParse<Record<string, unknown>>(l.context_json as string, {}),
        created_at: l.created_at,
      })),
      'id'
    );

    // 9. API keys & activity logs
    const apiKeys = db
      .prepare(`SELECT * FROM api_keys ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!apiKeys.length) {
      syncedCounts.api_keys = 0;
    } else {
      const fullKeys = apiKeys.map((k) => ({
        id: k.id,
        workspace_id: k.workspace_id,
        agent_id: (k.agent_id as string) ?? null,
        name: k.name,
        key_prefix: k.key_prefix,
        key_hash: k.key_hash,
        permissions: safeJsonParse<string[]>(k.permissions_json as string, []),
        allowed_group_ids: safeJsonParse<string[]>(k.allowed_group_ids_json as string, []),
        rate_limit_per_min: k.rate_limit_per_min,
        expires_at: k.expires_at ?? null,
        last_used_at: k.last_used_at ?? null,
        revoked_at: k.revoked_at ?? null,
        created_at: k.created_at,
      }));
      const { error: akErr } = await admin.from('api_keys').upsert(fullKeys, { onConflict: 'id' });
      if (akErr && ((akErr as { code?: string }).code === 'PGRST204' || /agent_id|column.*api_keys/i.test(akErr.message || ''))) {
        await upsertBatch(
          'api_keys',
          fullKeys.map(({ agent_id: _a, ...rest }) => rest),
          'id'
        );
      } else if (akErr) {
        errors.push(`api_keys: ${sanitizeSupabaseErrorMessage(akErr.message)}`);
        syncedCounts.api_keys = 0;
      } else {
        syncedCounts.api_keys = fullKeys.length;
      }
    }

    const activityLogs = db
      .prepare(`SELECT * FROM api_activity_logs ${wsFilter} ORDER BY created_at DESC LIMIT 500`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    if (!activityLogs.length) {
      syncedCounts.api_activity_logs = 0;
    } else {
      const { error: logErr } = await admin
        .from('api_activity_logs')
        .upsert(activityLogs, { onConflict: 'id' });
      if (
        logErr &&
        ((logErr as { code?: string }).code === 'PGRST204' ||
          /api_key_name|api_key_prefix|agent_id|agent_name|column.*api_activity_logs/i.test(logErr.message || ''))
      ) {
        const legacyLogs = activityLogs.map((l) => ({
          id: l.id,
          workspace_id: l.workspace_id,
          api_key_id: l.api_key_id ?? null,
          method: l.method,
          path: l.path,
          status_code: l.status_code,
          ip_address: l.ip_address ?? null,
          duration_ms: l.duration_ms ?? null,
          error_message: l.error_message ?? null,
          created_at: l.created_at,
        }));
        await upsertBatch('api_activity_logs', legacyLogs, 'id');
      } else if (logErr) {
        errors.push(`api_activity_logs: ${sanitizeSupabaseErrorMessage(logErr.message)}`);
        syncedCounts.api_activity_logs = 0;
      } else {
        syncedCounts.api_activity_logs = activityLogs.length;
      }
    }

    // 10. Webhooks & deliveries
    const webhooks = db
      .prepare(`SELECT * FROM webhook_endpoints ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    await upsertBatch(
      'webhook_endpoints',
      webhooks.map((w) => ({
        id: w.id,
        workspace_id: w.workspace_id,
        name: w.name,
        url: w.url,
        secret_encrypted: w.secret_encrypted,
        secret_masked: w.secret_masked,
        events: safeJsonParse<string[]>(w.events_json as string, []),
        is_enabled: Boolean(w.is_enabled),
        last_delivered_at: w.last_delivered_at ?? null,
        created_at: w.created_at,
        updated_at: w.updated_at,
      })),
      'id'
    );

    const deliveries = db
      .prepare(`SELECT * FROM webhook_deliveries ${wsFilter} ORDER BY delivered_at DESC LIMIT 500`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    await upsertBatch(
      'webhook_deliveries',
      deliveries.map((d) => ({
        id: d.id,
        workspace_id: d.workspace_id,
        webhook_endpoint_id: d.webhook_endpoint_id,
        event_type: d.event_type,
        payload: safeJsonParse<Record<string, unknown>>(d.payload_json as string, {}),
        response_status: d.response_status ?? null,
        response_body: d.response_body ?? null,
        success: Boolean(d.success),
        attempt_count: d.attempt_count,
        delivered_at: d.delivered_at,
      })),
      'id'
    );

    // 11. Caption templates
    const templates = db
      .prepare(`SELECT * FROM caption_templates ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    await upsertBatch('caption_templates', templates, 'id');

    // 12. Telegram outgoing notification configs & logs (strictly synced)
    const tgConfigs = db
      .prepare(`SELECT * FROM telegram_configs ${wsFilter}`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    await upsertBatch(
      'telegram_configs',
      tgConfigs.map((c) => ({
        workspace_id: c.workspace_id,
        bot_token_encrypted: c.bot_token_encrypted ?? null,
        bot_token_masked: c.bot_token_masked ?? null,
        chat_id: c.chat_id ?? null,
        bot_username: c.bot_username ?? null,
        bot_name: c.bot_name ?? null,
        chat_title: c.chat_title ?? null,
        is_enabled: Boolean(c.is_enabled),
        connection_status: c.connection_status,
        notifications: safeJsonParse<Record<string, boolean>>(c.notifications_json as string, {}),
        last_tested_at: c.last_tested_at ?? null,
        last_notified_at: c.last_notified_at ?? null,
        last_error: c.last_error ?? null,
        created_at: c.created_at,
        updated_at: c.updated_at,
      })),
      'workspace_id'
    );

    const tgLogs = db
      .prepare(`SELECT * FROM telegram_notification_logs ${wsFilter} ORDER BY created_at DESC LIMIT 300`)
      .all(...wsArgs) as Array<Record<string, unknown>>;
    await upsertBatch('telegram_notification_logs', tgLogs, 'id');

    return {
      configured: true,
      ok: errors.length === 0,
      syncedCounts,
      errors,
      message:
        errors.length === 0
          ? 'Sinkronisasi ke Supabase PostgreSQL berhasil untuk seluruh tabel aktif.'
          : `Sinkronisasi selesai dengan ${errors.length} peringatan: ${errors.slice(0, 3).join('; ')}`,
    };
  } catch (err) {
    const msg = sanitizeSupabaseErrorMessage(
      err instanceof Error ? err.message : 'Gagal menyinkronkan data ke Supabase.'
    );
    return {
      configured: true,
      ok: false,
      syncedCounts,
      errors: [...errors, msg],
      message: msg,
    };
  }
}

export async function deleteRemoteRecord(
  table: string,
  matchColumn: string,
  matchValue: string
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    await admin.from(table).delete().eq(matchColumn, matchValue);
  } catch {
    // Non-blocking remote delete mirror
  }
}

let pendingSyncTimer: NodeJS.Timeout | null = null;
const pendingWorkspaces = new Set<string>();

export async function flushPendingSync(explicitWorkspaceId?: string): Promise<void> {
  if (explicitWorkspaceId) {
    pendingWorkspaces.add(explicitWorkspaceId);
  }
  if (pendingSyncTimer) {
    clearTimeout(pendingSyncTimer);
    pendingSyncTimer = null;
  }
  const targets = Array.from(pendingWorkspaces);
  pendingWorkspaces.clear();
  if (targets.length === 0) {
    await syncWorkspaceToSupabase().catch(() => undefined);
    return;
  }
  await Promise.all(targets.map((wsId) => syncWorkspaceToSupabase(wsId).catch(() => undefined)));
}

export function scheduleBackgroundSync(workspaceId?: string): void {
  if (workspaceId) pendingWorkspaces.add(workspaceId);
  if (pendingSyncTimer) return;
  pendingSyncTimer = setTimeout(() => {
    pendingSyncTimer = null;
    const targets = Array.from(pendingWorkspaces);
    pendingWorkspaces.clear();
    if (targets.length === 0) {
      void syncWorkspaceToSupabase();
    } else {
      for (const wsId of targets) {
        void syncWorkspaceToSupabase(wsId);
      }
    }
  }, 150);
}

/**
 * Ensures writes are persisted to Supabase before response completion on serverless runtimes
 * (e.g. Vercel where timers freeze after response), while keeping non-blocking debounced sync on persistent hosts.
 */
export async function syncAfterWrite(workspaceId?: string): Promise<void> {
  if (IS_SERVERLESS) {
    await flushPendingSync(workspaceId).catch(() => undefined);
  } else {
    scheduleBackgroundSync(workspaceId);
  }
}

export async function deleteRemoteRecordSafe(
  table: string,
  matchColumn: string,
  matchValue: string
): Promise<void> {
  if (IS_SERVERLESS) {
    await deleteRemoteRecord(table, matchColumn, matchValue);
  } else {
    void deleteRemoteRecord(table, matchColumn, matchValue);
  }
}

export function requireSupabaseAdminIfConfigured() {
  if (!getInfraStatus().supabaseConfigured) {
    return null;
  }
  const admin = createSupabaseAdminClient();
  if (!admin) {
    throw new SupabasePersistenceError({
      httpStatus: 503,
      errorCode: 'SUPABASE_CONFIG_ERROR',
      errorCategory: 'config',
      message: 'Konfigurasi SUPABASE_SERVICE_ROLE_KEY tidak valid atau belum siap untuk menyimpan data ke Supabase.',
    });
  }
  return admin;
}

export async function upsertRemoteRecordStrict(
  table: string,
  rows: Record<string, unknown>[],
  onConflict = 'id',
  contextLabel?: string
): Promise<void> {
  const admin = requireSupabaseAdminIfConfigured();
  if (!admin || rows.length === 0) return;
  const { error } = await admin.from(table).upsert(rows, { onConflict });
  if (error) {
    const pub = getSupabasePublicConfig();
    const classified = classifyPostgrestError(
      error,
      pub.projectHost,
      contextLabel || `menyimpan data ke tabel public.${table}`
    );
    throw new SupabasePersistenceError({
      httpStatus: classified.httpStatus,
      errorCode: classified.errorCode,
      errorCategory: classified.errorCategory,
      message: classified.error,
    });
  }
}

export async function deleteRemoteRecordStrict(
  table: string,
  matchColumn: string,
  matchValue: string,
  extraMatch?: { column: string; value: string },
  contextLabel?: string
): Promise<void> {
  const admin = requireSupabaseAdminIfConfigured();
  if (!admin) return;
  let query = admin.from(table).delete().eq(matchColumn, matchValue);
  if (extraMatch) {
    query = query.eq(extraMatch.column, extraMatch.value);
  }
  const { error } = await query;
  if (error) {
    const pub = getSupabasePublicConfig();
    const classified = classifyPostgrestError(
      error,
      pub.projectHost,
      contextLabel || `menghapus data dari tabel public.${table}`
    );
    throw new SupabasePersistenceError({
      httpStatus: classified.httpStatus,
      errorCode: classified.errorCode,
      errorCategory: classified.errorCategory,
      message: classified.error,
    });
  }
}

export async function syncAfterWriteStrict(workspaceId?: string): Promise<void> {
  const admin = requireSupabaseAdminIfConfigured();
  if (!admin) return;
  const result = await syncWorkspaceToSupabase(workspaceId);
  if (!result.ok) {
    throw new SupabasePersistenceError({
      httpStatus: 500,
      errorCode: 'SUPABASE_SYNC_ERROR',
      errorCategory: 'database',
      message: result.message || result.errors.join('; ') || 'Gagal menyinkronkan perubahan ke Supabase.',
    });
  }
}

export interface RemoteOAuthStateRow {
  state: string;
  workspace_id: string;
  platform: string;
  code_verifier: string;
  redirect_uri: string;
  reconnect_account_id: string | null;
  expires_at: string;
  created_at: string;
}

export async function persistOAuthStateRemote(row: RemoteOAuthStateRow): Promise<void> {
  const admin = requireSupabaseAdminIfConfigured();
  if (!admin) return;
  const { error } = await admin.from('oauth_states').upsert([row], { onConflict: 'state' });
  if (error) {
    const pub = getSupabasePublicConfig();
    const classified = classifyPostgrestError(
      error,
      pub.projectHost,
      'menyimpan state OAuth ke tabel public.oauth_states'
    );
    throw new SupabasePersistenceError({
      httpStatus: classified.httpStatus,
      errorCode: classified.errorCode,
      errorCategory: classified.errorCategory,
      message: classified.error,
    });
  }
}

export async function consumeOAuthStateRemote(
  state: string,
  platform: string
): Promise<RemoteOAuthStateRow | null> {
  const admin = createSupabaseAdminClient();
  if (!admin) return null;
  try {
    const { data, error } = await admin
      .from('oauth_states')
      .select('*')
      .eq('state', state)
      .eq('platform', platform)
      .maybeSingle();
    if (error || !data) return null;
    // Single-use deletion on remote store as well
    await admin.from('oauth_states').delete().eq('state', state);
    return data as RemoteOAuthStateRow;
  } catch {
    return null;
  }
}

export async function loadOAuthStateRemote(
  state: string,
  platform?: string
): Promise<RemoteOAuthStateRow | null> {
  const admin = createSupabaseAdminClient();
  if (!admin) return null;
  try {
    let query = admin.from('oauth_states').select('*').eq('state', state);
    if (platform) {
      query = query.eq('platform', platform);
    }
    const { data, error } = await query.maybeSingle();
    if (error || !data) return null;
    return data as RemoteOAuthStateRow;
  } catch {
    return null;
  }
}

export async function deleteOAuthStateRemote(state: string): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    await admin.from('oauth_states').delete().eq('state', state);
  } catch {
    // Non-fatal remote cleanup
  }
}

export async function hydrateFromSupabase(): Promise<{
  hydrated: boolean;
  workspacesLoaded: number;
  message: string;
}> {
  const admin = createSupabaseAdminClient();
  if (!admin) {
    return { hydrated: false, workspacesLoaded: 0, message: 'Supabase belum dikonfigurasi.' };
  }

  try {
    const { data: remoteWorkspaces, error: wsErr } = await admin.from('workspaces').select('*');
    if (wsErr) {
      return {
        hydrated: false,
        workspacesLoaded: 0,
        message: `Gagal membaca workspaces Supabase: ${sanitizeSupabaseErrorMessage(wsErr.message)}`,
      };
    }

    const localWsCount = (db.prepare(`SELECT COUNT(*) AS cnt FROM workspaces`).get() as { cnt: number }).cnt;
    if ((!remoteWorkspaces || remoteWorkspaces.length === 0) && localWsCount > 0) {
      await syncWorkspaceToSupabase();
      return {
        hydrated: true,
        workspacesLoaded: 0,
        message: 'Data lokal berhasil disinkronkan ke Supabase.',
      };
    }

    if (!remoteWorkspaces || remoteWorkspaces.length === 0) {
      return { hydrated: true, workspacesLoaded: 0, message: 'Belum ada workspace di Supabase.' };
    }

    const pull = async (table: string, limit?: number, orderCol = 'created_at'): Promise<Record<string, unknown>[]> => {
      let q = admin.from(table).select('*');
      if (limit) {
        q = q.order(orderCol, { ascending: false }).limit(limit);
      }
      const { data } = await q;
      return (data || []) as Record<string, unknown>[];
    };

    const pullOptional = async (table: string, limit?: number, orderCol = 'created_at'): Promise<Record<string, unknown>[]> => {
      try {
        let q = admin.from(table).select('*');
        if (limit) {
          q = q.order(orderCol, { ascending: false }).limit(limit);
        }
        const { data, error } = await q;
        if (error) return [];
        return (data || []) as Record<string, unknown>[];
      } catch {
        return [];
      }
    };

    const [
      profiles,
      integrationConfigs,
      socialAccounts,
      oauthCreds,
      accountGroups,
      groupMembers,
      appSettings,
      mediaAssets,
      posts,
      postTargets,
      publishJobs,
      publishAttempts,
      publishLogs,
      apiKeys,
      apiActivityLogs,
      webhookEndpoints,
      webhookDeliveries,
      captionTemplates,
      telegramConfigs,
      telegramLogs,
      queueWorkerRuns,
      aiAgents,
    ] = await Promise.all([
      pull('profiles'),
      pull('integration_configs'),
      pull('social_accounts'),
      pull('oauth_credentials'),
      pull('account_groups'),
      pull('account_group_members'),
      pull('app_settings'),
      pull('media_assets', 150, 'created_at'),
      pull('posts', 150, 'created_at'),
      pull('post_targets', 300, 'created_at'),
      pull('publish_jobs', 200, 'updated_at'),
      pull('publish_attempts', 50, 'created_at'),
      pull('publish_logs', 50, 'created_at'),
      pull('api_keys'),
      pull('api_activity_logs', 40, 'created_at'),
      pull('webhook_endpoints'),
      pull('webhook_deliveries', 25, 'created_at'),
      pull('caption_templates'),
      pullOptional('telegram_configs'),
      pullOptional('telegram_notification_logs', 25, 'created_at'),
      pullOptional('queue_worker_runs', 15, 'started_at'),
      pullOptional('ai_agents'),
    ]);

    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      const fallbackTs = new Date().toISOString();
      for (const w of remoteWorkspaces as Record<string, unknown>[]) {
        db.prepare(
          `INSERT OR REPLACE INTO workspaces (id, name, slug, owner_id, is_primary, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(w.id),
          String(w.name || 'ClipMedia Studio'),
          String(w.slug || `ws-${String(w.id).slice(0, 8)}`),
          String(w.owner_id || ''),
          w.is_primary ? 1 : 0,
          (w.archived_at as string) ?? null,
          String(w.created_at || fallbackTs),
          String(w.updated_at || fallbackTs)
        );
      }

      for (const p of profiles) {
        db.prepare(
          `INSERT OR REPLACE INTO profiles (id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(p.id),
          String(p.workspace_id || ''),
          String(p.full_name || p.email || 'Super Admin'),
          String(p.email || ''),
          String(p.password_hash || ''),
          String(p.role || 'admin'),
          p.is_super_admin || p.role === 'super_admin' ? 1 : 0,
          (p.archived_at as string) ?? null,
          String(p.created_at || fallbackTs),
          String(p.updated_at || fallbackTs)
        );
      }

      for (const c of integrationConfigs) {
        db.prepare(`DELETE FROM integration_configs WHERE workspace_id = ? AND platform = ? AND id != ?`).run(
          c.workspace_id as string,
          c.platform as string,
          c.id as string
        );
        db.prepare(
          `INSERT OR REPLACE INTO integration_configs (
            id, workspace_id, platform, client_id_encrypted, client_secret_encrypted,
            client_id_masked, client_secret_masked, is_enabled, status, scopes_json,
            config_metadata_json, last_tested_at, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          c.id as string,
          c.workspace_id as string,
          c.platform as string,
          (c.client_id_encrypted as string) ?? null,
          (c.client_secret_encrypted as string) ?? null,
          (c.client_id_masked as string) ?? null,
          (c.client_secret_masked as string) ?? null,
          c.is_enabled ? 1 : 0,
          c.status as string,
          JSON.stringify(c.scopes || []),
          JSON.stringify(c.config_metadata || {}),
          (c.last_tested_at as string) ?? null,
          (c.last_error as string) ?? null,
          c.created_at as string,
          c.updated_at as string
        );
      }

      const hydratedAccountIds = new Set<string>();
      for (const a of socialAccounts) {
        hydratedAccountIds.add(String(a.id));
        db.prepare(
          `DELETE FROM social_accounts WHERE workspace_id = ? AND platform = ? AND platform_account_id = ? AND id != ?`
        ).run(a.workspace_id as string, a.platform as string, a.platform_account_id as string, a.id as string);
        db.prepare(
          `INSERT OR REPLACE INTO social_accounts (
            id, workspace_id, platform, platform_account_id, username, display_name,
            profile_picture_url, connection_status, is_default, token_expires_at,
            last_synced_at, last_error, archived_at, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          a.id as string,
          a.workspace_id as string,
          a.platform as string,
          a.platform_account_id as string,
          (a.username as string) ?? null,
          a.display_name as string,
          (a.profile_picture_url as string) ?? null,
          a.connection_status as string,
          a.is_default ? 1 : 0,
          (a.token_expires_at as string) ?? null,
          (a.last_synced_at as string) ?? null,
          (a.last_error as string) ?? null,
          (a.archived_at as string) ?? null,
          JSON.stringify(a.metadata || {}),
          a.created_at as string,
          a.updated_at as string
        );
      }

      for (const oc of oauthCreds) {
        db.prepare(`DELETE FROM oauth_credentials WHERE social_account_id = ? AND id != ?`).run(
          oc.social_account_id as string,
          oc.id as string
        );
        db.prepare(
          `INSERT OR REPLACE INTO oauth_credentials (
            id, workspace_id, social_account_id, access_token_encrypted, refresh_token_encrypted,
            token_type, scope, expires_at, refresh_expires_at, rotated_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          oc.id as string,
          oc.workspace_id as string,
          oc.social_account_id as string,
          oc.access_token_encrypted as string,
          (oc.refresh_token_encrypted as string) ?? null,
          (oc.token_type as string) || 'Bearer',
          (oc.scope as string) ?? null,
          (oc.expires_at as string) ?? null,
          (oc.refresh_expires_at as string) ?? null,
          (oc.rotated_at as string) ?? null,
          oc.created_at as string,
          oc.updated_at as string
        );
      }

      for (const g of accountGroups) {
        db.prepare(
          `INSERT OR REPLACE INTO account_groups (id, workspace_id, name, description, is_default, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          g.id as string,
          g.workspace_id as string,
          g.name as string,
          (g.description as string) ?? null,
          g.is_default ? 1 : 0,
          (g.archived_at as string) ?? null,
          g.created_at as string,
          g.updated_at as string
        );
      }

      for (const m of groupMembers) {
        db.prepare(
          `INSERT OR REPLACE INTO account_group_members (id, group_id, social_account_id, created_at)
           VALUES (?, ?, ?, ?)`
        ).run(m.id as string, m.group_id as string, m.social_account_id as string, m.created_at as string);
      }

      for (const ag of aiAgents) {
        hydrateAiAgentRowLocally(ag, fallbackTs);
      }

      for (const s of appSettings) {
        db.prepare(
          `INSERT OR REPLACE INTO app_settings (
            workspace_id, app_name, production_url, timezone, default_publish_interval_minutes,
            default_account_group_id, default_max_retries, retry_backoff_seconds,
            default_retention_hours, failed_retention_hours, media_retention_mode, media_retention_days,
            auto_cleanup_enabled, theme_mode, public_registration_enabled, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          s.workspace_id as string,
          (s.app_name as string) || 'ClipMedia',
          (s.production_url as string) ?? null,
          (s.timezone as string) || 'Asia/Jakarta',
          Number(s.default_publish_interval_minutes ?? 30),
          (s.default_account_group_id as string) ?? null,
          Number(s.default_max_retries ?? 3),
          Number(s.retry_backoff_seconds ?? 60),
          Number(s.default_retention_hours ?? 168),
          Number(s.failed_retention_hours ?? 168),
          (s.media_retention_mode as string) || 'indefinite',
          s.media_retention_days !== null && s.media_retention_days !== undefined
            ? Number(s.media_retention_days)
            : null,
          s.auto_cleanup_enabled === false ? 0 : 1,
          (s.theme_mode as string) || 'dark',
          0,
          s.updated_at as string
        );
      }

      for (const m of mediaAssets) {
        hydrateSingleMediaAssetRowLocally(m);
      }

      for (const p of posts) {
        hydratePostRowLocally(p, fallbackTs);
      }

      for (const pt of postTargets) {
        hydratePostTargetRowLocally(pt, fallbackTs);
      }

      for (const pj of publishJobs) {
        hydratePublishJobRowLocally(pj, fallbackTs);
      }

      for (const wr of queueWorkerRuns) {
        db.prepare(
          `INSERT OR REPLACE INTO queue_worker_runs (
            id, worker_id, trigger_source, started_at, finished_at, duration_ms, status,
            claimed_count, published_count, processing_count, retried_count, failed_count,
            recovered_count, cleaned_media_count, error_message, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(wr.id),
          String(wr.worker_id || 'worker'),
          String(wr.trigger_source || 'cron'),
          normalizeUtcIso(wr.started_at) || fallbackTs,
          normalizeUtcIso(wr.finished_at),
          wr.duration_ms !== null && wr.duration_ms !== undefined ? Number(wr.duration_ms) : null,
          String(wr.status || 'completed'),
          Number(wr.claimed_count ?? 0),
          Number(wr.published_count ?? 0),
          Number(wr.processing_count ?? 0),
          Number(wr.retried_count ?? 0),
          Number(wr.failed_count ?? 0),
          Number(wr.recovered_count ?? 0),
          Number(wr.cleaned_media_count ?? 0),
          (wr.error_message as string) ?? null,
          typeof wr.metadata === 'string' ? wr.metadata : JSON.stringify(wr.metadata || {}),
          normalizeUtcIso(wr.created_at) || fallbackTs
        );
      }

      for (const pa of publishAttempts) {
        db.prepare(
          `INSERT OR REPLACE INTO publish_attempts (
            id, publish_job_id, attempt_number, status, http_status, error_code, error_message, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          pa.id as string,
          pa.publish_job_id as string,
          Number(pa.attempt_number),
          pa.status as string,
          pa.http_status !== null && pa.http_status !== undefined ? Number(pa.http_status) : null,
          (pa.error_code as string) ?? null,
          (pa.error_message as string) ?? null,
          pa.started_at as string,
          (pa.finished_at as string) ?? null
        );
      }

      for (const pl of publishLogs) {
        db.prepare(
          `INSERT OR REPLACE INTO publish_logs (id, workspace_id, publish_job_id, level, message, context_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          pl.id as string,
          pl.workspace_id as string,
          pl.publish_job_id as string,
          pl.level as string,
          pl.message as string,
          JSON.stringify(pl.context || {}),
          pl.created_at as string
        );
      }

      for (const ak of apiKeys) {
        db.prepare(
          `INSERT OR REPLACE INTO api_keys (
            id, workspace_id, agent_id, name, key_prefix, key_hash, permissions_json,
            allowed_group_ids_json, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          ak.id as string,
          ak.workspace_id as string,
          (ak.agent_id as string) ?? null,
          ak.name as string,
          ak.key_prefix as string,
          ak.key_hash as string,
          JSON.stringify(ak.permissions || []),
          JSON.stringify(ak.allowed_group_ids || []),
          Number(ak.rate_limit_per_min ?? 60),
          (ak.expires_at as string) ?? null,
          (ak.last_used_at as string) ?? null,
          (ak.revoked_at as string) ?? null,
          ak.created_at as string
        );
      }

      for (const al of apiActivityLogs) {
        db.prepare(
          `INSERT OR REPLACE INTO api_activity_logs (
            id, workspace_id, api_key_id, api_key_name, api_key_prefix, agent_id, agent_name, method, path, status_code, ip_address, duration_ms, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          al.id as string,
          al.workspace_id as string,
          (al.api_key_id as string) ?? null,
          (al.api_key_name as string) ?? null,
          (al.api_key_prefix as string) ?? null,
          (al.agent_id as string) ?? null,
          (al.agent_name as string) ?? null,
          al.method as string,
          al.path as string,
          Number(al.status_code),
          (al.ip_address as string) ?? null,
          al.duration_ms !== null && al.duration_ms !== undefined ? Number(al.duration_ms) : null,
          (al.error_message as string) ?? null,
          al.created_at as string
        );
      }

      for (const wh of webhookEndpoints) {
        db.prepare(
          `INSERT OR REPLACE INTO webhook_endpoints (
            id, workspace_id, name, url, secret_encrypted, secret_masked, events_json,
            is_enabled, last_delivered_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          wh.id as string,
          wh.workspace_id as string,
          wh.name as string,
          wh.url as string,
          wh.secret_encrypted as string,
          (wh.secret_masked as string) || '',
          JSON.stringify(wh.events || []),
          wh.is_enabled === false ? 0 : 1,
          (wh.last_delivered_at as string) ?? null,
          wh.created_at as string,
          wh.updated_at as string
        );
      }

      for (const wd of webhookDeliveries) {
        db.prepare(
          `INSERT OR REPLACE INTO webhook_deliveries (
            id, workspace_id, webhook_endpoint_id, event_type, payload_json,
            response_status, response_body, success, attempt_count, delivered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          wd.id as string,
          wd.workspace_id as string,
          wd.webhook_endpoint_id as string,
          wd.event_type as string,
          JSON.stringify(wd.payload || {}),
          wd.response_status !== null && wd.response_status !== undefined ? Number(wd.response_status) : null,
          (wd.response_body as string) ?? null,
          wd.success ? 1 : 0,
          Number(wd.attempt_count ?? 1),
          wd.delivered_at as string
        );
      }

      for (const ct of captionTemplates) {
        db.prepare(
          `INSERT OR REPLACE INTO caption_templates (
            id, workspace_id, name, caption_body, hashtags, platform, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          ct.id as string,
          ct.workspace_id as string,
          ct.name as string,
          (ct.caption_body as string) || '',
          (ct.hashtags as string) || '',
          (ct.platform as string) || 'all',
          ct.created_at as string,
          ct.updated_at as string
        );
      }

      for (const tc of telegramConfigs) {
        db.prepare(
          `INSERT OR REPLACE INTO telegram_configs (
            workspace_id, bot_token_encrypted, bot_token_masked, chat_id,
            bot_username, bot_name, chat_title, is_enabled, connection_status,
            notifications_json, last_tested_at, last_notified_at, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          tc.workspace_id as string,
          (tc.bot_token_encrypted as string) ?? null,
          (tc.bot_token_masked as string) ?? null,
          (tc.chat_id as string) ?? null,
          (tc.bot_username as string) ?? null,
          (tc.bot_name as string) ?? null,
          (tc.chat_title as string) ?? null,
          tc.is_enabled ? 1 : 0,
          (tc.connection_status as string) || 'Not Configured',
          JSON.stringify(tc.notifications || {}),
          (tc.last_tested_at as string) ?? null,
          (tc.last_notified_at as string) ?? null,
          (tc.last_error as string) ?? null,
          tc.created_at as string,
          tc.updated_at as string
        );
      }

      for (const tl of telegramLogs) {
        db.prepare(
          `INSERT OR REPLACE INTO telegram_notification_logs (
            id, workspace_id, event_type, chat_id, message_preview, status,
            telegram_message_id, http_status, error_message, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          tl.id as string,
          tl.workspace_id as string,
          tl.event_type as string,
          (tl.chat_id as string) ?? null,
          (tl.message_preview as string) || '',
          (tl.status as string) || 'success',
          (tl.telegram_message_id as string) ?? null,
          tl.http_status !== null && tl.http_status !== undefined ? Number(tl.http_status) : null,
          (tl.error_message as string) ?? null,
          tl.created_at as string
        );
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    return {
      hydrated: true,
      workspacesLoaded: remoteWorkspaces.length,
      message: `${remoteWorkspaces.length} workspace berhasil dimuat dari Supabase PostgreSQL.`,
    };
  } catch (err) {
    return {
      hydrated: false,
      workspacesLoaded: 0,
      message: sanitizeSupabaseErrorMessage(
        err instanceof Error ? err.message : 'Gagal memuat data dari Supabase.'
      ),
    };
  }
}

const PARITY_TABLES = [
  'workspaces',
  'profiles',
  'integration_configs',
  'social_accounts',
  'account_groups',
  'media_assets',
  'posts',
  'publish_jobs',
  'api_keys',
  'webhook_endpoints',
  'webhook_deliveries',
  'caption_templates',
  'app_settings',
  'telegram_configs',
  'telegram_notification_logs',
] as const;

export async function checkSupabaseSyncParity(workspaceId: string): Promise<SyncParityReport> {
  const admin = createSupabaseAdminClient();
  if (!admin) {
    return {
      configured: false,
      ok: false,
      inSync: false,
      tables: [],
      message: 'Supabase belum dikonfigurasi.',
    };
  }

  const tables: SyncParityTable[] = [];
  for (const table of PARITY_TABLES) {
    const col = table === 'workspaces' ? 'id' : 'workspace_id';
    const localCount = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`).get(workspaceId) as { cnt: number }
    ).cnt;

    try {
      const { count: remoteCount, error } = await admin
        .from(table)
        .select('*', { count: 'exact', head: true })
        .eq(col, workspaceId);

      if (error) {
        tables.push({
          table,
          localCount,
          remoteCount: null,
          inSync: false,
          error: sanitizeSupabaseErrorMessage(error.message),
        });
      } else {
        const rCount = remoteCount ?? 0;
        tables.push({
          table,
          localCount,
          remoteCount: rCount,
          inSync: localCount === rCount,
        });
      }
    } catch (err) {
      tables.push({
        table,
        localCount,
        remoteCount: null,
        inSync: false,
        error: sanitizeSupabaseErrorMessage(err instanceof Error ? err.message : 'Koneksi gagal'),
      });
    }
  }

  const allOk = tables.every((t) => !t.error);
  const inSync = allOk && tables.every((t) => t.inSync);
  const mismatchCount = tables.filter((t) => !t.inSync).length;

  return {
    configured: true,
    ok: allOk,
    inSync,
    tables,
    message: !allOk
      ? 'Sebagian tabel Supabase gagal diperiksa.'
      : inSync
      ? `Seluruh ${tables.length} tabel inti sinkron antara SQLite lokal dan Supabase PostgreSQL.`
      : `${mismatchCount} tabel memiliki perbedaan jumlah baris antara lokal dan Supabase. Klik Sinkronkan ke Supabase.`,
  };
}

/**
 * Caches an already-verified Supabase Super Admin profile & active workspace into the
 * local SQLite mirror. Strictly local cache — NEVER creates or modifies Supabase records.
 */
export function cacheVerifiedSuperAdminLocally(
  workspace: {
    id: string;
    name: string;
    slug: string;
    owner_id: string;
    is_primary: boolean;
    archived_at: string | null;
    created_at: string;
    updated_at: string;
  },
  profile: {
    id: string;
    workspace_id: string;
    full_name: string;
    email: string;
    role: string;
    is_super_admin: boolean;
    archived_at: string | null;
    created_at: string;
    updated_at: string;
  }
): void {
  const now = new Date().toISOString();
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.prepare(
      `INSERT OR REPLACE INTO workspaces (id, name, slug, owner_id, is_primary, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      workspace.id,
      workspace.name || 'ClipMedia Studio',
      workspace.slug || `ws-${workspace.id.slice(0, 8)}`,
      workspace.owner_id || profile.id,
      workspace.is_primary ? 1 : 0,
      workspace.archived_at ?? null,
      workspace.created_at || now,
      workspace.updated_at || now
    );

    db.prepare(
      `INSERT OR REPLACE INTO profiles (id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?)`
    ).run(
      profile.id,
      profile.workspace_id,
      profile.full_name || profile.email || 'Super Admin',
      profile.email,
      profile.role || 'super_admin',
      profile.is_super_admin || profile.role === 'super_admin' ? 1 : 0,
      profile.archived_at ?? null,
      profile.created_at || now,
      profile.updated_at || now
    );
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

/**
 * Lightweight, strictly read-only pull of workspaces, profiles, and app_settings from Supabase
 * into the local SQLite mirror. Called ONLY after session/token verification — NEVER before
 * authentication and NEVER creates users, profiles, or workspaces.
 */
export async function syncProfilesAndWorkspacesFromSupabase(): Promise<{
  checked: boolean;
  ok: boolean;
  error?: string;
  profileCount: number;
  workspaceCount: number;
}> {
  const admin = createSupabaseAdminClient();
  if (!admin) {
    return {
      checked: false,
      ok: false,
      error: 'SUPABASE_SERVICE_ROLE_KEY tidak tersedia atau format tidak valid.',
      profileCount: 0,
      workspaceCount: 0,
    };
  }
  try {
    const [wsRes, profRes, setRes] = await Promise.all([
      admin.from('workspaces').select('*'),
      admin.from('profiles').select('*'),
      admin.from('app_settings').select('*'),
    ]);
    if (wsRes.error || profRes.error) {
      const msg = sanitizeSupabaseErrorMessage(
        wsRes.error?.message || profRes.error?.message || 'Gagal membaca tabel Supabase.'
      );
      return { checked: true, ok: false, error: msg, profileCount: 0, workspaceCount: 0 };
    }
    const workspaces = (wsRes.data || []) as Record<string, unknown>[];
    const profiles = (profRes.data || []) as Record<string, unknown>[];
    const appSettings = (setRes.data || []) as Record<string, unknown>[];
    const fallbackTs = new Date().toISOString();

    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      for (const w of workspaces) {
        db.prepare(
          `INSERT OR REPLACE INTO workspaces (id, name, slug, owner_id, is_primary, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(w.id),
          String(w.name || 'ClipMedia Studio'),
          String(w.slug || `ws-${String(w.id).slice(0, 8)}`),
          String(w.owner_id || ''),
          w.is_primary ? 1 : 0,
          (w.archived_at as string) ?? null,
          String(w.created_at || fallbackTs),
          String(w.updated_at || fallbackTs)
        );
      }

      for (const p of profiles) {
        db.prepare(
          `INSERT OR REPLACE INTO profiles (id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(p.id),
          String(p.workspace_id || ''),
          String(p.full_name || p.email || 'Super Admin'),
          String(p.email || ''),
          String(p.password_hash || ''),
          String(p.role || 'admin'),
          p.is_super_admin || p.role === 'super_admin' ? 1 : 0,
          (p.archived_at as string) ?? null,
          String(p.created_at || fallbackTs),
          String(p.updated_at || fallbackTs)
        );
      }

      for (const s of appSettings) {
        db.prepare(
          `INSERT OR REPLACE INTO app_settings (
            workspace_id, app_name, production_url, timezone, default_publish_interval_minutes,
            default_account_group_id, default_max_retries, retry_backoff_seconds,
            default_retention_hours, failed_retention_hours, auto_cleanup_enabled,
            theme_mode, public_registration_enabled, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(s.workspace_id),
          String(s.app_name || 'ClipMedia'),
          (s.production_url as string) ?? null,
          String(s.timezone || 'Asia/Jakarta'),
          Number(s.default_publish_interval_minutes ?? 30),
          (s.default_account_group_id as string) ?? null,
          Number(s.default_max_retries ?? 3),
          Number(s.retry_backoff_seconds ?? 60),
          Number(s.default_retention_hours ?? 168),
          Number(s.failed_retention_hours ?? 168),
          s.auto_cleanup_enabled === false ? 0 : 1,
          String(s.theme_mode || 'dark'),
          0,
          String(s.updated_at || fallbackTs)
        );
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    return {
      checked: true,
      ok: true,
      profileCount: profiles.length,
      workspaceCount: workspaces.length,
    };
  } catch (err) {
    return {
      checked: true,
      ok: false,
      error: sanitizeSupabaseErrorMessage(
        err instanceof Error ? err.message : 'Gagal menyinkronkan profil dari Supabase.'
      ),
      profileCount: 0,
      workspaceCount: 0,
    };
  }
}

/**
 * Hydrates a single API key (and full workspace state if needed) from Supabase on cache miss
 * so Muse REST API requests work immediately across Vercel serverless instances.
 */
export async function hydrateApiKeyFromSupabase(keyHash: string): Promise<boolean> {
  const result = await verifyApiKeyFromSupabase(keyHash);
  return result.checked && result.found;
}

/**
 * Verifies an API key's authoritative state directly against Supabase (when configured)
 * so revoked or permanently deleted keys are immediately rejected even across warm
 * serverless instances or cached local SQLite mirrors.
 */
const API_KEY_VERIFY_TTL_MS = 5 * 60_000;
const API_KEY_REMOTE_TOUCH_INTERVAL_MS = 15 * 60_000;

export function invalidateApiKeyCache(keyHash?: string): void {
  if (keyHash) {
    invalidateTtlPrefix(`api_key_verify:${keyHash}`);
    void sharedCacheDelete([`api_key:${keyHash}`]);
  } else {
    invalidateTtlPrefix('api_key_verify:');
  }
}

export function invalidateWorkspaceBaselineCache(workspaceId: string): void {
  invalidateTtlPrefix(`ws_baseline:${workspaceId}`);
  invalidateTtlPrefix(`api_key_runtime:${workspaceId}`);
  invalidateTtlPrefix(`refresh_tg_router:${workspaceId}`);
  lastChangeMarkers.delete(`jobs_marker:${workspaceId}`);
  lastChangeMarkers.delete(`tasks_marker:${workspaceId}:all`);
  void sharedCacheDelete([`ws_baseline:${workspaceId}`, `tg_router:${workspaceId}`]);
}

export async function verifyApiKeyFromSupabase(keyHash: string): Promise<{
  checked: boolean;
  found: boolean;
}> {
  const admin = createSupabaseAdminClient();
  if (!admin) {
    return { checked: false, found: false };
  }

  return runWithTtlDedup(`api_key_verify:${keyHash}`, API_KEY_VERIFY_TTL_MS, async () => {
    try {
      const sharedKey = `api_key:${keyHash}`;
      const cachedKey = await sharedCacheGetJson<Record<string, unknown>>(sharedKey);
      if (cachedKey && cachedKey.id && cachedKey.workspace_id) {
        const cachedWsId = String(cachedKey.workspace_id);
        if (!db.prepare(`SELECT id FROM workspaces WHERE id = ?`).get(cachedWsId)) {
          await ensureApiKeyRuntimeHydrated(cachedWsId);
        }
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
          db.prepare(
            `INSERT OR REPLACE INTO api_keys (
              id, workspace_id, agent_id, name, key_prefix, key_hash, permissions_json,
              allowed_group_ids_json, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            cachedKey.id as string,
            cachedWsId,
            (cachedKey.agent_id as string) ?? null,
            cachedKey.name as string,
            cachedKey.key_prefix as string,
            cachedKey.key_hash as string,
            JSON.stringify(cachedKey.permissions || []),
            JSON.stringify(cachedKey.allowed_group_ids || []),
            Number(cachedKey.rate_limit_per_min ?? 60),
            (cachedKey.expires_at as string) ?? null,
            (cachedKey.last_used_at as string) ?? null,
            (cachedKey.revoked_at as string) ?? null,
            cachedKey.created_at as string
          );
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
        return { checked: true, found: true };
      }

      const { data, error } = await admin
        .from('api_keys')
        .select(
          'id,workspace_id,agent_id,name,key_prefix,key_hash,permissions,allowed_group_ids,rate_limit_per_min,expires_at,last_used_at,revoked_at,created_at'
        )
        .eq('key_hash', keyHash)
        .maybeSingle();

      if (error) {
        // Fallback if agent_id column is missing in legacy schema
        if (/agent_id/i.test(error.message || '')) {
          const legacyRes = await admin
            .from('api_keys')
            .select(
              'id,workspace_id,name,key_prefix,key_hash,permissions,allowed_group_ids,rate_limit_per_min,expires_at,last_used_at,revoked_at,created_at'
            )
            .eq('key_hash', keyHash)
            .maybeSingle();
          if (legacyRes.error) return { checked: false, found: false };
          if (!legacyRes.data) {
            db.prepare(`DELETE FROM api_keys WHERE key_hash = ?`).run(keyHash);
            return { checked: true, found: false };
          }
          const akLegacy = legacyRes.data as Record<string, unknown>;
          const wsIdLegacy = String(akLegacy.workspace_id);
          if (!db.prepare(`SELECT id FROM workspaces WHERE id = ?`).get(wsIdLegacy)) {
            await ensureApiKeyRuntimeHydrated(wsIdLegacy);
          }
          db.exec('PRAGMA foreign_keys = OFF;');
          try {
            db.prepare(
              `INSERT OR REPLACE INTO api_keys (
                id, workspace_id, agent_id, name, key_prefix, key_hash, permissions_json,
                allowed_group_ids_json, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at
              ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              akLegacy.id as string,
              wsIdLegacy,
              akLegacy.name as string,
              akLegacy.key_prefix as string,
              akLegacy.key_hash as string,
              JSON.stringify(akLegacy.permissions || []),
              JSON.stringify(akLegacy.allowed_group_ids || []),
              Number(akLegacy.rate_limit_per_min ?? 60),
              (akLegacy.expires_at as string) ?? null,
              (akLegacy.last_used_at as string) ?? null,
              (akLegacy.revoked_at as string) ?? null,
              akLegacy.created_at as string
            );
          } finally {
            db.exec('PRAGMA foreign_keys = ON;');
          }
          void sharedCacheSetJson(sharedKey, akLegacy, Math.floor(API_KEY_VERIFY_TTL_MS / 1000));
          return { checked: true, found: true };
        }
        // Do not silently delete local state on transient network/DB errors
        return { checked: false, found: false };
      }

      if (!data) {
        // Key does not exist in Supabase (e.g. permanently deleted) -> evict stale local cache immediately
        db.prepare(`DELETE FROM api_keys WHERE key_hash = ?`).run(keyHash);
        void sharedCacheDelete([sharedKey]);
        return { checked: true, found: false };
      }

      const ak = data as Record<string, unknown>;
      const wsId = String(ak.workspace_id);
      const wsExists = db.prepare(`SELECT id FROM workspaces WHERE id = ?`).get(wsId);
      if (!wsExists) {
        await ensureApiKeyRuntimeHydrated(wsId);
      }

      db.exec('PRAGMA foreign_keys = OFF;');
      try {
        db.prepare(
          `INSERT OR REPLACE INTO api_keys (
            id, workspace_id, agent_id, name, key_prefix, key_hash, permissions_json,
            allowed_group_ids_json, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          ak.id as string,
          ak.workspace_id as string,
          (ak.agent_id as string) ?? null,
          ak.name as string,
          ak.key_prefix as string,
          ak.key_hash as string,
          JSON.stringify(ak.permissions || []),
          JSON.stringify(ak.allowed_group_ids || []),
          Number(ak.rate_limit_per_min ?? 60),
          (ak.expires_at as string) ?? null,
          (ak.last_used_at as string) ?? null,
          (ak.revoked_at as string) ?? null,
          ak.created_at as string
        );
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
      void sharedCacheSetJson(sharedKey, ak, Math.floor(API_KEY_VERIFY_TTL_MS / 1000));
      return { checked: true, found: true };
    } catch {
      return { checked: false, found: false };
    }
  });
}

export async function touchApiKeyLastUsedInSupabase(keyId: string, timestampIso: string): Promise<void> {
  const allowed = await acquireSharedThrottleSlot(
    `api_key_touch:${keyId}`,
    Math.floor(API_KEY_REMOTE_TOUCH_INTERVAL_MS / 1000)
  );
  if (!allowed) {
    return;
  }
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    await admin.from('api_keys').update({ last_used_at: timestampIso }).eq('id', keyId);
  } catch {
    // Non-blocking usage timestamp mirror
  }
}

export async function recordApiActivityLogInSupabase(entry: {
  id: string;
  workspace_id: string;
  api_key_id: string | null;
  api_key_name: string | null;
  api_key_prefix: string | null;
  agent_id?: string | null;
  agent_name?: string | null;
  method: string;
  path: string;
  status_code: number;
  ip_address: string | null;
  duration_ms: number;
  error_message: string | null;
  created_at: string;
}): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    const { error } = await admin.from('api_activity_logs').insert(entry);
    if (
      error &&
      ((error as { code?: string }).code === 'PGRST204' ||
        /api_key_name|api_key_prefix|agent_id|agent_name/i.test(error.message || ''))
    ) {
      await admin.from('api_activity_logs').insert({
        id: entry.id,
        workspace_id: entry.workspace_id,
        api_key_id: entry.api_key_id,
        method: entry.method,
        path: entry.path,
        status_code: entry.status_code,
        ip_address: entry.ip_address,
        duration_ms: entry.duration_ms,
        error_message: entry.error_message,
        created_at: entry.created_at,
      });
    }
  } catch {
    // Non-blocking audit mirror
  }
}

export function toLegacyPublishJobStatus(status: string): string {
  if (status === 'Retry Scheduled') return 'Queued';
  if (status === 'Creating Container' || status === 'Ready to Publish' || status === 'Publishing') {
    return 'Processing';
  }
  return status;
}

export function mapLocalPublishJobToRemote(
  j: Record<string, unknown>,
  legacyOnly = false
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: j.id,
    workspace_id: j.workspace_id,
    post_id: j.post_id,
    post_target_id: j.post_target_id,
    media_asset_id: j.media_asset_id,
    social_account_id: j.social_account_id,
    platform: j.platform,
    status: legacyOnly ? toLegacyPublishJobStatus(String(j.status || 'Queued')) : j.status,
    progress_pct: Number(j.progress_pct ?? 0),
    idempotency_key: j.idempotency_key,
    retry_count: Number(j.retry_count ?? 0),
    max_retries: Number(j.max_retries ?? 3),
    scheduled_for: normalizeUtcIso(j.scheduled_for) || j.scheduled_for,
    next_retry_at: normalizeUtcIso(j.next_retry_at),
    locked_at: normalizeUtcIso(j.locked_at),
    locked_by: j.locked_by ?? null,
    started_at: normalizeUtcIso(j.started_at),
    completed_at: normalizeUtcIso(j.completed_at),
    duration_ms: j.duration_ms !== null && j.duration_ms !== undefined ? Number(j.duration_ms) : null,
    platform_post_id: j.platform_post_id ?? null,
    published_url: j.published_url ?? null,
    error_code: j.error_code ?? null,
    error_message: j.error_message ?? null,
    created_at: normalizeUtcIso(j.created_at) || j.created_at,
    updated_at: normalizeUtcIso(j.updated_at) || j.updated_at,
  };

  if (legacyOnly) return base;

  return {
    ...base,
    agent_id: (j.agent_id as string) ?? null,
    processing_stage: (j.processing_stage as string) || (j.status as string) || 'Queued',
    external_container_id: j.external_container_id ?? null,
    external_container_status: j.external_container_status ?? null,
    processing_started_at: normalizeUtcIso(j.processing_started_at),
    last_checked_at: normalizeUtcIso(j.last_checked_at),
    next_check_at: normalizeUtcIso(j.next_check_at),
    processing_attempts: Number(j.processing_attempts ?? 0),
    publish_submitted_at: normalizeUtcIso(j.publish_submitted_at),
    worker_lock_expires_at: normalizeUtcIso(j.worker_lock_expires_at),
    provider_metadata:
      typeof j.provider_metadata_json === 'string'
        ? safeJsonParse<Record<string, unknown>>(j.provider_metadata_json, {})
        : j.provider_metadata || {},
    telegram_notified_events:
      typeof j.telegram_notified_events_json === 'string'
        ? safeJsonParse<string[]>(j.telegram_notified_events_json, [])
        : j.telegram_notified_events || [],
  };
}

const MIGRATION_005_JOB_COLS = new Set([
  'agent_id',
  'processing_stage',
  'external_container_id',
  'external_container_status',
  'processing_started_at',
  'last_checked_at',
  'next_check_at',
  'processing_attempts',
  'publish_submitted_at',
  'worker_lock_expires_at',
  'provider_metadata',
  'telegram_notified_events',
]);

/**
 * Authoritatively updates a single publish_jobs row in Supabase without clobbering
 * concurrent jobs managed by other serverless workers. Automatically degrades gracefully
 * if Migration 005 columns/constraints have not yet been applied in Supabase.
 */
export async function updatePublishJobAuthoritative(
  jobId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    const { error } = await admin.from('publish_jobs').update(patch).eq('id', jobId);
    if (
      error &&
      ((error as { code?: string }).code === 'PGRST204' ||
        (error as { code?: string }).code === '23514' ||
        /column.*publish_jobs|publish_jobs_status_check|violates check constraint/i.test(error.message || ''))
    ) {
      const legacyPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (MIGRATION_005_JOB_COLS.has(k)) continue;
        legacyPatch[k] = k === 'status' && typeof v === 'string' ? toLegacyPublishJobStatus(v) : v;
      }
      if (Object.keys(legacyPatch).length > 0) {
        await admin.from('publish_jobs').update(legacyPatch).eq('id', jobId);
      }
    }
  } catch {
    // Best-effort remote single-row mirror if transient error occurs
  }
}

export async function syncPublishJobRowAuthoritative(jobId: string): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  const localRow = db.prepare(`SELECT * FROM publish_jobs WHERE id = ?`).get(jobId) as
    | Record<string, unknown>
    | undefined;
  if (!localRow) return;
  const fullPayload = mapLocalPublishJobToRemote(localRow, false);
  const { error } = await admin.from('publish_jobs').upsert([fullPayload], { onConflict: 'id' });
  if (
    error &&
    ((error as { code?: string }).code === 'PGRST204' ||
      (error as { code?: string }).code === '23514' ||
      /column.*publish_jobs|publish_jobs_status_check|violates check constraint/i.test(error.message || ''))
  ) {
    const legacyPayload = mapLocalPublishJobToRemote(localRow, true);
    await admin.from('publish_jobs').upsert([legacyPayload], { onConflict: 'id' });
  }
}

/**
 * Checks Supabase first (when configured) then local SQLite for an existing post
 * matching the caller's Idempotency-Key so retries across Vercel cold starts never duplicate jobs.
 */
export async function findPostByIdempotencyKeyAuthoritative(
  workspaceId: string,
  idempotencyKey: string
): Promise<{ postId: string; jobs: Array<Record<string, unknown>> } | null> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      const { data: remotePost } = await admin
        .from('posts')
        .select('id')
        .eq('workspace_id', workspaceId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
      if (remotePost?.id) {
        const { data: remoteJobs } = await admin
          .from('publish_jobs')
          .select('*')
          .eq('post_id', remotePost.id)
          .order('created_at', { ascending: true });
        return {
          postId: String(remotePost.id),
          jobs: ((remoteJobs || []) as Array<Record<string, unknown>>),
        };
      }
    } catch {
      // Fallback to local SQLite check below
    }
  }

  const localPost = db
    .prepare(`SELECT id FROM posts WHERE workspace_id = ? AND idempotency_key = ?`)
    .get(workspaceId, idempotencyKey) as { id: string } | undefined;
  if (!localPost) return null;
  const localJobs = db
    .prepare(`SELECT * FROM publish_jobs WHERE post_id = ? ORDER BY created_at ASC`)
    .all(localPost.id) as Array<Record<string, unknown>>;
  return { postId: localPost.id, jobs: localJobs };
}

/**
 * Persists a newly submitted post, its targets, independent platform jobs, and media in_use status
 * directly to Supabase BEFORE returning HTTP 202 so accepted jobs always survive cold starts.
 */
export async function persistNewPostAndJobsAuthoritative(params: {
  workspaceId: string;
  postId: string;
  mediaAssetId: string;
}): Promise<void> {
  const admin = requireSupabaseAdminIfConfigured();
  if (!admin) return;

  const postRow = db.prepare(`SELECT * FROM posts WHERE id = ?`).get(params.postId) as
    | Record<string, unknown>
    | undefined;
  const targetRows = db
    .prepare(`SELECT * FROM post_targets WHERE post_id = ?`)
    .all(params.postId) as Array<Record<string, unknown>>;
  const jobRows = db
    .prepare(`SELECT * FROM publish_jobs WHERE post_id = ?`)
    .all(params.postId) as Array<Record<string, unknown>>;
  const mediaRow = db.prepare(`SELECT * FROM media_assets WHERE id = ?`).get(params.mediaAssetId) as
    | Record<string, unknown>
    | undefined;

  if (!postRow) {
    throw new SupabasePersistenceError({
      httpStatus: 500,
      errorCode: 'LOCAL_POST_MISSING',
      errorCategory: 'database',
      message: 'Data postingan lokal tidak ditemukan saat akan disimpan ke Supabase.',
    });
  }
  if (!targetRows.length || !jobRows.length) {
    throw new SupabasePersistenceError({
      httpStatus: 500,
      errorCode: 'LOCAL_TARGETS_OR_JOBS_MISSING',
      errorCategory: 'database',
      message: 'Target publikasi atau job antrean tidak lengkap saat akan disimpan ke Supabase.',
    });
  }

  if (mediaRow) {
    await upsertMediaAssetAuthoritative(params.mediaAssetId);
  }

  const mappedPost = {
    id: postRow.id,
    workspace_id: postRow.workspace_id,
    media_asset_id: postRow.media_asset_id,
    title: postRow.title,
    universal_caption: postRow.universal_caption,
    hashtags: postRow.hashtags,
    tags: (postRow.tags as string) || '',
    instructions: safeJsonParse<Record<string, unknown>>(postRow.instructions_json as string, {}),
    source_type: postRow.source_type,
    agent_id: (postRow.agent_id as string) ?? null,
    api_key_id: (postRow.api_key_id as string) ?? null,
    schedule_mode: postRow.schedule_mode,
    scheduled_at: normalizeUtcIso(postRow.scheduled_at),
    idempotency_key: postRow.idempotency_key ?? null,
    created_at: normalizeUtcIso(postRow.created_at) || postRow.created_at,
    updated_at: normalizeUtcIso(postRow.updated_at) || postRow.updated_at,
  };
  const { error: postErr } = await admin.from('posts').upsert([mappedPost], { onConflict: 'id' });
  if (
    postErr &&
    ((postErr as { code?: string }).code === 'PGRST204' ||
      (postErr as { code?: string }).code === '23514' ||
      /column.*posts|posts_source_type_check/i.test(postErr.message || ''))
  ) {
    await upsertRemoteRecordStrict(
      'posts',
      [
        {
          id: postRow.id,
          workspace_id: postRow.workspace_id,
          media_asset_id: postRow.media_asset_id,
          title: postRow.title,
          universal_caption: postRow.universal_caption,
          hashtags: postRow.hashtags,
          source_type: postRow.source_type === 'ai_agent' ? 'muse_agent' : postRow.source_type,
          schedule_mode: postRow.schedule_mode,
          scheduled_at: normalizeUtcIso(postRow.scheduled_at),
          idempotency_key: postRow.idempotency_key ?? null,
          created_at: normalizeUtcIso(postRow.created_at) || postRow.created_at,
          updated_at: normalizeUtcIso(postRow.updated_at) || postRow.updated_at,
        },
      ],
      'id',
      'menyimpan postingan baru ke tabel public.posts'
    );
  } else if (postErr) {
    const pub = getSupabasePublicConfig();
    const classified = classifyPostgrestError(
      postErr,
      pub.projectHost,
      'menyimpan postingan baru ke tabel public.posts'
    );
    throw new SupabasePersistenceError({
      httpStatus: classified.httpStatus,
      errorCode: classified.errorCode,
      errorCategory: classified.errorCategory,
      message: classified.error,
    });
  }

  await upsertRemoteRecordStrict(
    'post_targets',
    targetRows.map((pt) => ({
      id: pt.id,
      post_id: pt.post_id,
      social_account_id: pt.social_account_id,
      platform: pt.platform,
      custom_caption: pt.custom_caption ?? null,
      custom_title: pt.custom_title ?? null,
      privacy_status: pt.privacy_status,
      platform_options: safeJsonParse<Record<string, unknown>>(pt.platform_options_json as string, {}),
      created_at: normalizeUtcIso(pt.created_at) || pt.created_at,
    })),
    'id',
    'menyimpan target publikasi ke tabel public.post_targets'
  );

  const fullJobs = jobRows.map((j) => mapLocalPublishJobToRemote(j, false));
  const { error: jobErr } = await admin.from('publish_jobs').upsert(fullJobs, { onConflict: 'id' });
  if (
    jobErr &&
    ((jobErr as { code?: string }).code === 'PGRST204' ||
      (jobErr as { code?: string }).code === '23514' ||
      /column.*publish_jobs|publish_jobs_status_check|violates check constraint/i.test(jobErr.message || ''))
  ) {
    await upsertRemoteRecordStrict(
      'publish_jobs',
      jobRows.map((j) => mapLocalPublishJobToRemote(j, true)),
      'id',
      'menyimpan antrean job publikasi ke tabel public.publish_jobs'
    );
  } else if (jobErr) {
    const pub = getSupabasePublicConfig();
    const classified = classifyPostgrestError(
      jobErr,
      pub.projectHost,
      'menyimpan antrean job publikasi ke tabel public.publish_jobs'
    );
    throw new SupabasePersistenceError({
      httpStatus: classified.httpStatus,
      errorCode: classified.errorCode,
      errorCategory: classified.errorCategory,
      message: classified.error,
    });
  }

  // Read-back verification: confirm the post row is authoritatively readable in Supabase before acknowledging HTTP 202
  const { data: verifiedPost, error: verifyPostErr } = await admin
    .from('posts')
    .select('id')
    .eq('id', params.postId)
    .maybeSingle();
  if (verifyPostErr || !verifiedPost?.id) {
    throw new SupabasePersistenceError({
      httpStatus: 502,
      errorCode: 'SUPABASE_POST_VERIFY_FAILED',
      errorCategory: 'database',
      message: verifyPostErr
        ? `Verifikasi penyimpanan postingan di Supabase gagal: ${sanitizeSupabaseErrorMessage(verifyPostErr.message)}`
        : 'Data postingan tidak dapat diverifikasi di Supabase setelah penyimpanan.',
    });
  }
}

export interface QueueWorkerRunRecord {
  id: string;
  worker_id: string;
  trigger_source: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  status: 'running' | 'completed' | 'failed' | 'skipped';
  claimed_count: number;
  published_count: number;
  processing_count: number;
  retried_count: number;
  failed_count: number;
  recovered_count: number;
  cleaned_media_count: number;
  error_message: string | null;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export async function recordQueueWorkerRunAuthoritative(run: QueueWorkerRunRecord): Promise<void> {
  try {
    db.prepare(
      `INSERT OR REPLACE INTO queue_worker_runs (
        id, worker_id, trigger_source, started_at, finished_at, duration_ms, status,
        claimed_count, published_count, processing_count, retried_count, failed_count,
        recovered_count, cleaned_media_count, error_message, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      run.id,
      run.worker_id,
      run.trigger_source,
      run.started_at,
      run.finished_at,
      run.duration_ms,
      run.status,
      run.claimed_count,
      run.published_count,
      run.processing_count,
      run.retried_count,
      run.failed_count,
      run.recovered_count,
      run.cleaned_media_count,
      run.error_message,
      JSON.stringify(run.metadata || {}),
      run.created_at
    );
  } catch {
    // Non-blocking local mirror
  }

  const isIdleRun =
    run.claimed_count === 0 &&
    run.published_count === 0 &&
    run.processing_count === 0 &&
    run.retried_count === 0 &&
    run.failed_count === 0 &&
    run.recovered_count === 0 &&
    run.cleaned_media_count === 0 &&
    !run.error_message;
  if (isIdleRun && !(await acquireSharedThrottleSlot('queue_worker_idle_run', 15 * 60))) {
    return;
  }

  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    await admin.from('queue_worker_runs').upsert(
      [
        {
          id: run.id,
          worker_id: run.worker_id,
          trigger_source: run.trigger_source,
          started_at: run.started_at,
          finished_at: run.finished_at,
          duration_ms: run.duration_ms,
          status: run.status,
          claimed_count: run.claimed_count,
          published_count: run.published_count,
          processing_count: run.processing_count,
          retried_count: run.retried_count,
          failed_count: run.failed_count,
          recovered_count: run.recovered_count,
          cleaned_media_count: run.cleaned_media_count,
          error_message: run.error_message,
          metadata: run.metadata || {},
          created_at: run.created_at,
        },
      ],
      { onConflict: 'id' }
    );
  } catch {
    // Graceful if migration 005 hasn't created queue_worker_runs yet
  }
}

export async function fetchQueueWorkerRunsAuthoritative(limit = 10): Promise<QueueWorkerRunRecord[]> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      const { data, error } = await admin
        .from('queue_worker_runs')
        .select('*')
        .order('started_at', { ascending: false })
        .limit(limit);
      if (!error && Array.isArray(data)) {
        return data.map((r: Record<string, unknown>) => ({
          id: String(r.id),
          worker_id: String(r.worker_id || 'worker'),
          trigger_source: String(r.trigger_source || 'cron'),
          started_at: normalizeUtcIso(r.started_at) || String(r.started_at),
          finished_at: normalizeUtcIso(r.finished_at),
          duration_ms: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
          status: (String(r.status || 'completed') as QueueWorkerRunRecord['status']),
          claimed_count: Number(r.claimed_count ?? 0),
          published_count: Number(r.published_count ?? 0),
          processing_count: Number(r.processing_count ?? 0),
          retried_count: Number(r.retried_count ?? 0),
          failed_count: Number(r.failed_count ?? 0),
          recovered_count: Number(r.recovered_count ?? 0),
          cleaned_media_count: Number(r.cleaned_media_count ?? 0),
          error_message: (r.error_message as string) ?? null,
          metadata:
            typeof r.metadata === 'object' && r.metadata !== null
              ? (r.metadata as Record<string, unknown>)
              : {},
          created_at: normalizeUtcIso(r.created_at) || String(r.created_at),
        }));
      }
    } catch {
      // Fall back to local SQLite
    }
  }

  const rows = db
    .prepare(`SELECT * FROM queue_worker_runs ORDER BY started_at DESC LIMIT ?`)
    .all(limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    worker_id: String(r.worker_id || 'worker'),
    trigger_source: String(r.trigger_source || 'cron'),
    started_at: String(r.started_at),
    finished_at: (r.finished_at as string) ?? null,
    duration_ms: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
    status: String(r.status || 'completed') as QueueWorkerRunRecord['status'],
    claimed_count: Number(r.claimed_count ?? 0),
    published_count: Number(r.published_count ?? 0),
    processing_count: Number(r.processing_count ?? 0),
    retried_count: Number(r.retried_count ?? 0),
    failed_count: Number(r.failed_count ?? 0),
    recovered_count: Number(r.recovered_count ?? 0),
    cleaned_media_count: Number(r.cleaned_media_count ?? 0),
    error_message: (r.error_message as string) ?? null,
    metadata: safeJsonParse<Record<string, unknown>>(r.metadata_json as string, {}),
    created_at: String(r.created_at),
  }));
}

export function hydrateAiAgentRowLocally(ag: Record<string, unknown>, fallbackTs = new Date().toISOString()): void {
  const allowedGroupsJson =
    typeof ag.allowed_group_ids === 'string'
      ? ag.allowed_group_ids
      : typeof ag.allowed_group_ids_json === 'string'
        ? ag.allowed_group_ids_json
        : JSON.stringify(ag.allowed_group_ids || []);
  const allowedAccountsJson =
    typeof ag.allowed_account_ids === 'string'
      ? ag.allowed_account_ids
      : typeof ag.allowed_account_ids_json === 'string'
        ? ag.allowed_account_ids_json
        : JSON.stringify(ag.allowed_account_ids || []);
  const permissionsJson =
    typeof ag.permissions === 'string'
      ? ag.permissions
      : typeof ag.permissions_json === 'string'
        ? ag.permissions_json
        : JSON.stringify(ag.permissions || []);
  const tgRoutingJson =
    typeof ag.telegram_routing_metadata === 'string'
      ? ag.telegram_routing_metadata
      : typeof ag.telegram_routing_metadata_json === 'string'
        ? ag.telegram_routing_metadata_json
        : JSON.stringify(ag.telegram_routing_metadata || {});
  const metaJson =
    typeof ag.metadata === 'string'
      ? ag.metadata
      : typeof ag.metadata_json === 'string'
        ? ag.metadata_json
        : JSON.stringify(ag.metadata || {});

  const capabilitiesJson =
    typeof ag.capabilities === 'string'
      ? ag.capabilities
      : typeof ag.capabilities_json === 'string'
        ? ag.capabilities_json
        : JSON.stringify(ag.capabilities || { revision: false, batch: false, usage_metrics: false });

  db.prepare(
    `INSERT OR REPLACE INTO ai_agents (
      id, workspace_id, name, slug, description, agent_type, avatar_icon,
      is_enabled, is_paused, paused_at, pause_reason, capabilities_json,
      allowed_group_ids_json, allowed_account_ids_json, permissions_json,
      approval_required, last_activity_at, last_heartbeat_at,
      telegram_routing_metadata_json, metadata_json, archived_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(ag.id),
    String(ag.workspace_id),
    String(ag.name || 'AI Agent'),
    String(ag.slug || `agent-${String(ag.id).slice(0, 8)}`),
    String(ag.description || ''),
    String(ag.agent_type || 'muse_ai'),
    String(ag.avatar_icon || 'bot'),
    ag.is_enabled === false || ag.is_enabled === 0 ? 0 : 1,
    ag.is_paused === true || ag.is_paused === 1 ? 1 : 0,
    normalizeUtcIso(ag.paused_at),
    (ag.pause_reason as string) ?? null,
    capabilitiesJson,
    allowedGroupsJson,
    allowedAccountsJson,
    permissionsJson,
    ag.approval_required === false || ag.approval_required === 0 ? 0 : 1,
    normalizeUtcIso(ag.last_activity_at),
    normalizeUtcIso(ag.last_heartbeat_at),
    tgRoutingJson,
    metaJson,
    normalizeUtcIso(ag.archived_at),
    normalizeUtcIso(ag.created_at) || fallbackTs,
    normalizeUtcIso(ag.updated_at) || fallbackTs
  );
}

function hydratePostRowLocally(p: Record<string, unknown>, fallbackTs: string): void {
  const instructionsJson =
    typeof p.instructions === 'string'
      ? p.instructions
      : typeof p.instructions_json === 'string'
        ? p.instructions_json
        : JSON.stringify(p.instructions || {});
  db.prepare(
    `INSERT OR REPLACE INTO posts (
      id, workspace_id, media_asset_id, title, universal_caption, hashtags, tags, instructions_json,
      source_type, agent_id, api_key_id, schedule_mode, scheduled_at, idempotency_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(p.id),
    String(p.workspace_id),
    String(p.media_asset_id),
    String(p.title || ''),
    String(p.universal_caption || ''),
    String(p.hashtags || ''),
    String(p.tags || ''),
    instructionsJson,
    String(p.source_type || 'manual'),
    (p.agent_id as string) ?? null,
    (p.api_key_id as string) ?? null,
    String(p.schedule_mode || 'now'),
    normalizeUtcIso(p.scheduled_at),
    (p.idempotency_key as string) ?? null,
    normalizeUtcIso(p.created_at) || fallbackTs,
    normalizeUtcIso(p.updated_at) || fallbackTs
  );
}

function hydratePostTargetRowLocally(pt: Record<string, unknown>, fallbackTs: string): void {
  const optsJson =
    typeof pt.platform_options === 'string'
      ? pt.platform_options
      : typeof pt.platform_options_json === 'string'
        ? pt.platform_options_json
        : JSON.stringify(pt.platform_options || {});
  db.prepare(
    `INSERT OR REPLACE INTO post_targets (
      id, post_id, social_account_id, platform, custom_caption, custom_title,
      privacy_status, platform_options_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(pt.id),
    String(pt.post_id),
    String(pt.social_account_id),
    String(pt.platform),
    (pt.custom_caption as string) ?? null,
    (pt.custom_title as string) ?? null,
    String(pt.privacy_status || 'public'),
    optsJson,
    normalizeUtcIso(pt.created_at) || fallbackTs
  );
}

function hydratePublishJobRowLocally(pj: Record<string, unknown>, fallbackTs: string): void {
  const providerMetaJson =
    typeof pj.provider_metadata === 'string'
      ? pj.provider_metadata
      : typeof pj.provider_metadata_json === 'string'
        ? pj.provider_metadata_json
        : JSON.stringify(pj.provider_metadata || {});
  const tgEventsJson =
    typeof pj.telegram_notified_events === 'string'
      ? pj.telegram_notified_events
      : typeof pj.telegram_notified_events_json === 'string'
        ? pj.telegram_notified_events_json
        : JSON.stringify(pj.telegram_notified_events || []);
  db.prepare(
    `INSERT OR REPLACE INTO publish_jobs (
      id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
      platform, agent_id, status, processing_stage, progress_pct, idempotency_key, retry_count, max_retries,
      scheduled_for, next_retry_at, external_container_id, external_container_status,
      processing_started_at, last_checked_at, next_check_at, processing_attempts,
      publish_submitted_at, locked_at, locked_by, worker_lock_expires_at,
      started_at, completed_at, duration_ms, platform_post_id, published_url,
      error_code, error_message, provider_metadata_json, telegram_notified_events_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(pj.id),
    String(pj.workspace_id),
    String(pj.post_id),
    String(pj.post_target_id),
    String(pj.media_asset_id),
    String(pj.social_account_id),
    String(pj.platform),
    (pj.agent_id as string) ?? null,
    String(pj.status),
    (pj.processing_stage as string) || String(pj.status) || 'Queued',
    Number(pj.progress_pct ?? 0),
    String(pj.idempotency_key),
    Number(pj.retry_count ?? 0),
    Number(pj.max_retries ?? 3),
    normalizeUtcIso(pj.scheduled_for) || fallbackTs,
    normalizeUtcIso(pj.next_retry_at),
    (pj.external_container_id as string) ?? null,
    (pj.external_container_status as string) ?? null,
    normalizeUtcIso(pj.processing_started_at),
    normalizeUtcIso(pj.last_checked_at),
    normalizeUtcIso(pj.next_check_at),
    Number(pj.processing_attempts ?? 0),
    normalizeUtcIso(pj.publish_submitted_at),
    normalizeUtcIso(pj.locked_at),
    (pj.locked_by as string) ?? null,
    normalizeUtcIso(pj.worker_lock_expires_at),
    normalizeUtcIso(pj.started_at),
    normalizeUtcIso(pj.completed_at),
    pj.duration_ms !== null && pj.duration_ms !== undefined ? Number(pj.duration_ms) : null,
    (pj.platform_post_id as string) ?? null,
    (pj.published_url as string) ?? null,
    (pj.error_code as string) ?? null,
    (pj.error_message as string) ?? null,
    providerMetaJson,
    tgEventsJson,
    normalizeUtcIso(pj.created_at) || fallbackTs,
    normalizeUtcIso(pj.updated_at) || fallbackTs
  );
}

function hydrateSocialAccountRowLocally(a: Record<string, unknown>, fallbackTs: string): void {
  const metaJson =
    typeof a.metadata === 'string'
      ? a.metadata
      : typeof a.metadata_json === 'string'
        ? a.metadata_json
        : JSON.stringify(a.metadata || {});
  db.prepare(
    `DELETE FROM social_accounts WHERE workspace_id = ? AND platform = ? AND platform_account_id = ? AND id != ?`
  ).run(String(a.workspace_id), String(a.platform), String(a.platform_account_id), String(a.id));
  db.prepare(
    `INSERT OR REPLACE INTO social_accounts (
      id, workspace_id, platform, platform_account_id, username, display_name,
      profile_picture_url, connection_status, is_default, token_expires_at,
      last_synced_at, last_error, archived_at, metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(a.id),
    String(a.workspace_id),
    String(a.platform),
    String(a.platform_account_id),
    (a.username as string) ?? null,
    String(a.display_name || a.username || a.platform),
    (a.profile_picture_url as string) ?? null,
    String(a.connection_status || 'Connected'),
    a.is_default ? 1 : 0,
    normalizeUtcIso(a.token_expires_at),
    normalizeUtcIso(a.last_synced_at),
    (a.last_error as string) ?? null,
    normalizeUtcIso(a.archived_at),
    metaJson,
    normalizeUtcIso(a.created_at) || fallbackTs,
    normalizeUtcIso(a.updated_at) || fallbackTs
  );
}

function hydrateOAuthCredentialRowLocally(oc: Record<string, unknown>, fallbackTs: string): void {
  db.prepare(`DELETE FROM oauth_credentials WHERE social_account_id = ? AND id != ?`).run(
    String(oc.social_account_id),
    String(oc.id)
  );
  db.prepare(
    `INSERT OR REPLACE INTO oauth_credentials (
      id, workspace_id, social_account_id, access_token_encrypted, refresh_token_encrypted,
      token_type, scope, expires_at, refresh_expires_at, rotated_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(oc.id),
    String(oc.workspace_id),
    String(oc.social_account_id),
    String(oc.access_token_encrypted),
    (oc.refresh_token_encrypted as string) ?? null,
    String(oc.token_type || 'Bearer'),
    (oc.scope as string) ?? null,
    normalizeUtcIso(oc.expires_at),
    normalizeUtcIso(oc.refresh_expires_at),
    normalizeUtcIso(oc.rotated_at),
    normalizeUtcIso(oc.created_at) || fallbackTs,
    normalizeUtcIso(oc.updated_at) || fallbackTs
  );
}

/**
 * Authoritative cold-start context hydrator for claimed publish jobs.
 * Fetches the exact parent `posts`, `post_targets`, `media_assets`, `social_accounts`,
 * and `oauth_credentials` rows from Supabase and hydrates them into local SQLite BEFORE
 * any publisher adapter executes — preventing false `POST_NOT_FOUND` on serverless instances.
 */
export async function hydrateClaimedJobsContextFromSupabase(
  jobs: Array<{
    post_id: string;
    post_target_id: string;
    media_asset_id: string;
    social_account_id: string;
  }>
): Promise<{
  hydrated: boolean;
  postsCount: number;
  targetsCount: number;
  mediaCount: number;
  accountsCount: number;
  fetchError: string | null;
}> {
  const admin = createSupabaseAdminClient();
  if (!admin || jobs.length === 0) {
    return {
      hydrated: false,
      postsCount: 0,
      targetsCount: 0,
      mediaCount: 0,
      accountsCount: 0,
      fetchError: null,
    };
  }

  const postIds = Array.from(new Set(jobs.map((j) => j.post_id).filter(Boolean)));
  const targetIds = Array.from(new Set(jobs.map((j) => j.post_target_id).filter(Boolean)));
  const mediaIds = Array.from(new Set(jobs.map((j) => j.media_asset_id).filter(Boolean)));
  const accountIds = Array.from(new Set(jobs.map((j) => j.social_account_id).filter(Boolean)));

  try {
    const [postsRes, targetsRes, mediaRes, accountsRes, credsRes] = await Promise.all([
      postIds.length ? admin.from('posts').select('*').in('id', postIds) : Promise.resolve({ data: [], error: null }),
      targetIds.length
        ? admin.from('post_targets').select('*').in('id', targetIds)
        : Promise.resolve({ data: [], error: null }),
      mediaIds.length
        ? admin.from('media_assets').select('*').in('id', mediaIds)
        : Promise.resolve({ data: [], error: null }),
      accountIds.length
        ? admin.from('social_accounts').select('*').in('id', accountIds)
        : Promise.resolve({ data: [], error: null }),
      accountIds.length
        ? admin.from('oauth_credentials').select('*').in('social_account_id', accountIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    const firstErr =
      postsRes.error || targetsRes.error || mediaRes.error || accountsRes.error || credsRes.error;
    if (firstErr) {
      return {
        hydrated: false,
        postsCount: 0,
        targetsCount: 0,
        mediaCount: 0,
        accountsCount: 0,
        fetchError: sanitizeSupabaseErrorMessage(firstErr.message),
      };
    }

    const postsData = (postsRes.data || []) as Array<Record<string, unknown>>;
    const targetsData = (targetsRes.data || []) as Array<Record<string, unknown>>;
    const mediaData = (mediaRes.data || []) as Array<Record<string, unknown>>;
    const accountsData = (accountsRes.data || []) as Array<Record<string, unknown>>;
    const credsData = (credsRes.data || []) as Array<Record<string, unknown>>;

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      for (const m of mediaData) hydrateSingleMediaAssetRowLocally(m);
      for (const p of postsData) hydratePostRowLocally(p, fallbackTs);
      for (const pt of targetsData) hydratePostTargetRowLocally(pt, fallbackTs);
      for (const a of accountsData) hydrateSocialAccountRowLocally(a, fallbackTs);
      for (const oc of credsData) hydrateOAuthCredentialRowLocally(oc, fallbackTs);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    return {
      hydrated: true,
      postsCount: postsData.length,
      targetsCount: targetsData.length,
      mediaCount: mediaData.length,
      accountsCount: accountsData.length,
      fetchError: null,
    };
  } catch (err) {
    return {
      hydrated: false,
      postsCount: 0,
      targetsCount: 0,
      mediaCount: 0,
      accountsCount: 0,
      fetchError: err instanceof Error ? sanitizeSupabaseErrorMessage(err.message) : 'Gagal membaca konteks job dari Supabase.',
    };
  }
}

export async function hydratePublishJobContextFromSupabase(job: {
  post_id: string;
  post_target_id: string;
  media_asset_id: string;
  social_account_id: string;
}): Promise<{
  hydrated: boolean;
  postFound: boolean;
  targetFound: boolean;
  mediaFound: boolean;
  fetchError: string | null;
}> {
  const res = await hydrateClaimedJobsContextFromSupabase([job]);
  return {
    hydrated: res.hydrated,
    postFound: res.postsCount > 0,
    targetFound: res.targetsCount > 0,
    mediaFound: res.mediaCount > 0,
    fetchError: res.fetchError,
  };
}

/**
 * Fetches a single media asset (and its related publish_jobs/posts/post_targets) directly
 * from Supabase so single-item mutations (delete, complete, publish, edit) never act on
 * stale or missing local SQLite state on serverless containers.
 */
export async function refreshSingleMediaAssetFromSupabase(
  workspaceId: string,
  mediaAssetId: string
): Promise<{ found: boolean; remoteDeleted: boolean; fetchError: string | null }> {
  const admin = createSupabaseAdminClient();
  if (!admin) return { found: false, remoteDeleted: false, fetchError: null };
  try {
    const [assetRes, jobsRes, postsRes] = await Promise.all([
      admin
        .from('media_assets')
        .select('*')
        .eq('id', mediaAssetId)
        .eq('workspace_id', workspaceId)
        .maybeSingle(),
      admin
        .from('publish_jobs')
        .select('*')
        .eq('media_asset_id', mediaAssetId)
        .eq('workspace_id', workspaceId),
      admin
        .from('posts')
        .select('*')
        .eq('media_asset_id', mediaAssetId)
        .eq('workspace_id', workspaceId),
    ]);

    if (assetRes.error) {
      return {
        found: false,
        remoteDeleted: false,
        fetchError: sanitizeSupabaseErrorMessage(assetRes.error.message),
      };
    }

    const assetData = assetRes.data as Record<string, unknown> | null;
    if (!assetData) {
      return { found: false, remoteDeleted: false, fetchError: null };
    }

    const postsData = (postsRes.data || []) as Array<Record<string, unknown>>;
    const postIds = postsData.map((p) => String(p.id)).filter(Boolean);
    let targetsData: Array<Record<string, unknown>> = [];
    if (postIds.length > 0) {
      const targetsRes = await admin.from('post_targets').select('*').in('post_id', postIds);
      if (!targetsRes.error && Array.isArray(targetsRes.data)) {
        targetsData = targetsRes.data as Array<Record<string, unknown>>;
      }
    }

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      hydrateSingleMediaAssetRowLocally(assetData);
      for (const p of postsData) hydratePostRowLocally(p, fallbackTs);
      for (const pt of targetsData) hydratePostTargetRowLocally(pt, fallbackTs);
      for (const pj of (jobsRes.data || []) as Array<Record<string, unknown>>) {
        hydratePublishJobRowLocally(pj, fallbackTs);
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    const remoteDeleted =
      Boolean(assetData.deleted_at) ||
      String(assetData.status || '') === 'deleted' ||
      String(assetData.storage_status || '') === 'deleted';
    return { found: true, remoteDeleted, fetchError: null };
  } catch (err) {
    return {
      found: false,
      remoteDeleted: false,
      fetchError: err instanceof Error ? sanitizeSupabaseErrorMessage(err.message) : 'Gagal menyegarkan aset media dari Supabase.',
    };
  }
}

/**
 * Lightweight targeted hydration of queue/job state (plus referenced posts, targets,
 * media assets, and social accounts) from Supabase into local SQLite so serverless reads
 * (/api/queue, /api/v1/jobs, /api/queue/diagnostics, /api/content) never miss joined rows.
 */
export async function refreshPublishJobsFromSupabase(
  workspaceId?: string,
  options?: { force?: boolean; limit?: number }
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  const limit = Math.max(10, Math.min(200, options?.limit ?? 120));
  const cacheKey = `refresh_publish_jobs:${workspaceId || 'all'}:${limit}`;
  const markerKey = `jobs_marker:${workspaceId || 'all'}`;
  await runWithTtlDedup(
    cacheKey,
    30_000,
    async () => {
      try {
        if (!options?.force) {
          let markerQ = admin
            .from('publish_jobs')
            .select('updated_at')
            .order('updated_at', { ascending: false })
            .limit(1);
          if (workspaceId) markerQ = markerQ.eq('workspace_id', workspaceId);
          const { data: markerRows, error: markerErr } = await markerQ;
          if (!markerErr && Array.isArray(markerRows)) {
            const remoteMarker = markerRows[0]?.updated_at ? String(markerRows[0].updated_at) : 'EMPTY';
            const localMarker =
              (workspaceId
                ? (db
                    .prepare(`SELECT MAX(updated_at) AS max_u FROM publish_jobs WHERE workspace_id = ?`)
                    .get(workspaceId) as { max_u?: string | null } | undefined)?.max_u
                : (db
                    .prepare(`SELECT MAX(updated_at) AS max_u FROM publish_jobs`)
                    .get() as { max_u?: string | null } | undefined)?.max_u) || null;
            if (remoteMarker === 'EMPTY' || (lastChangeMarkers.get(markerKey) === remoteMarker && localMarker)) {
              lastChangeMarkers.set(markerKey, remoteMarker);
              return;
            }
            lastChangeMarkers.set(markerKey, remoteMarker);
          }
        }

        let q = admin.from('publish_jobs').select('*').order('updated_at', { ascending: false }).limit(limit);
        if (workspaceId) q = q.eq('workspace_id', workspaceId);
        const { data, error } = await q;
        if (error || !Array.isArray(data) || data.length === 0) return;

        const jobsData = data as Array<Record<string, unknown>>;
        const fallbackTs = new Date().toISOString();
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
          for (const pj of jobsData) {
            hydratePublishJobRowLocally(pj, fallbackTs);
          }
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }

        // Hydrate parent posts, post_targets, media_assets, and social_accounts referenced by these jobs
        await hydrateClaimedJobsContextFromSupabase(
          jobsData.map((pj) => ({
            post_id: String(pj.post_id || ''),
            post_target_id: String(pj.post_target_id || ''),
            media_asset_id: String(pj.media_asset_id || ''),
            social_account_id: String(pj.social_account_id || ''),
          }))
        );
      } catch {
        // Non-blocking refresh
      }
    },
    options?.force === true
  );
}

function mapLocalMediaAssetToRemote(m: Record<string, unknown>, legacyOnly: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: m.id,
    workspace_id: m.workspace_id,
    storage_provider: m.storage_provider,
    object_key: m.object_key,
    original_filename: m.original_filename,
    mime_type: m.mime_type,
    file_size_bytes: Number(m.file_size_bytes ?? 0),
    sha256_hash: m.sha256_hash,
    duration_seconds:
      m.duration_seconds !== null && m.duration_seconds !== undefined ? Number(m.duration_seconds) : null,
    width: m.width !== null && m.width !== undefined ? Number(m.width) : null,
    height: m.height !== null && m.height !== undefined ? Number(m.height) : null,
    source_type: legacyOnly && m.source_type === 'ai_agent' ? 'muse_agent' : m.source_type,
    source_url: (m.source_url as string) ?? null,
    retention_hours: Number(m.retention_hours ?? 0),
    expires_at: (m.expires_at as string) ?? null,
    status: m.status,
    deleted_at: (m.deleted_at as string) ?? null,
    created_at: m.created_at,
    updated_at: m.updated_at,
  };
  if (legacyOnly) return base;
  return {
    ...base,
    agent_id: (m.agent_id as string) ?? null,
    api_key_id: (m.api_key_id as string) ?? null,
    title: (m.title as string) ?? null,
    caption: (m.caption as string) || '',
    hashtags: (m.hashtags as string) || '',
    tags: (m.tags as string) || '',
    thumbnail_object_key: (m.thumbnail_object_key as string) ?? null,
    protect_from_auto_delete: Boolean(m.protect_from_auto_delete),
    storage_status: (m.storage_status as string) || (m.deleted_at ? 'deleted' : 'available'),
    storage_verified_at: (m.storage_verified_at as string) ?? null,
    metadata: safeJsonParse<Record<string, unknown>>(m.metadata_json as string, {}),
  };
}

function hydrateSingleMediaAssetRowLocally(m: Record<string, unknown>): void {
  const fallbackTs = new Date().toISOString();
  const metadataJson =
    typeof m.metadata === 'string'
      ? m.metadata
      : typeof m.metadata_json === 'string'
        ? m.metadata_json
        : JSON.stringify(m.metadata || {});
  const deletedAt = normalizeUtcIso(m.deleted_at);
  const status = String(m.status || 'ready');
  const storageStatus =
    (m.storage_status as string) ||
    (deletedAt || status === 'deleted'
      ? 'deleted'
      : status === 'pending_upload'
        ? 'pending_upload'
        : 'available');

  db.prepare(
    `INSERT OR REPLACE INTO media_assets (
      id, workspace_id, storage_provider, object_key, original_filename, title, caption,
      hashtags, tags, thumbnail_object_key, mime_type, file_size_bytes, sha256_hash,
      duration_seconds, width, height, source_type, source_url, agent_id, api_key_id, retention_hours, expires_at,
      protect_from_auto_delete, status, storage_status, storage_verified_at, metadata_json,
      deleted_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(m.id),
    String(m.workspace_id),
    String(m.storage_provider || 'r2'),
    String(m.object_key),
    String(m.original_filename),
    (m.title as string) ?? null,
    (m.caption as string) || '',
    (m.hashtags as string) || '',
    (m.tags as string) || '',
    (m.thumbnail_object_key as string) ?? null,
    String(m.mime_type || 'video/mp4'),
    Number(m.file_size_bytes ?? 0),
    String(m.sha256_hash || ''),
    m.duration_seconds !== null && m.duration_seconds !== undefined ? Number(m.duration_seconds) : null,
    m.width !== null && m.width !== undefined ? Number(m.width) : null,
    m.height !== null && m.height !== undefined ? Number(m.height) : null,
    String(m.source_type || 'manual'),
    (m.source_url as string) ?? null,
    (m.agent_id as string) ?? null,
    (m.api_key_id as string) ?? null,
    Number(m.retention_hours ?? 0),
    normalizeUtcIso(m.expires_at),
    m.protect_from_auto_delete ? 1 : 0,
    status,
    storageStatus,
    normalizeUtcIso(m.storage_verified_at),
    metadataJson,
    deletedAt,
    normalizeUtcIso(m.created_at) || fallbackTs,
    normalizeUtcIso(m.updated_at) || fallbackTs
  );
}

export async function upsertMediaAssetAuthoritative(
  mediaAssetId: string,
  options?: { verifyDeleted?: boolean; allowUndelete?: boolean }
): Promise<void> {
  const admin = requireSupabaseAdminIfConfigured();
  if (!admin) return;
  const row = db
    .prepare(`SELECT * FROM media_assets WHERE id = ?`)
    .get(mediaAssetId) as Record<string, unknown> | undefined;
  if (!row) return;

  const localIsDeleted =
    Boolean(row.deleted_at) ||
    String(row.status || '') === 'deleted' ||
    String(row.storage_status || '') === 'deleted';

  // Guard: NEVER let a stale non-deleted local SQLite record resurrect an already-deleted Supabase row
  if (!localIsDeleted && !options?.allowUndelete) {
    const { data: existingRemote, error: checkErr } = await admin
      .from('media_assets')
      .select('id,status,storage_status,deleted_at')
      .eq('id', mediaAssetId)
      .maybeSingle();

    if (!checkErr && existingRemote) {
      const rem = existingRemote as Record<string, unknown>;
      const remoteIsDeleted =
        Boolean(rem.deleted_at) ||
        String(rem.status || '') === 'deleted' ||
        String(rem.storage_status || '') === 'deleted';
      if (remoteIsDeleted) {
        // Hydrate authoritative deleted state into local SQLite so it doesn't drift again
        const { data: fullRem } = await admin.from('media_assets').select('*').eq('id', mediaAssetId).maybeSingle();
        if (fullRem) {
          db.exec('PRAGMA foreign_keys = OFF;');
          try {
            hydrateSingleMediaAssetRowLocally(fullRem as Record<string, unknown>);
          } finally {
            db.exec('PRAGMA foreign_keys = ON;');
          }
        }
        throw new SupabasePersistenceError({
          httpStatus: 409,
          errorCode: 'MEDIA_ALREADY_DELETED',
          errorCategory: 'database',
          message: 'Aset media ini sudah berstatus terhapus di Supabase dan tidak boleh ditimpa ulang oleh cache lokal.',
        });
      }
    }
  }

  let usedLegacyFallback = false;
  const fullPayload = mapLocalMediaAssetToRemote(row, false);
  const { error } = await admin.from('media_assets').upsert([fullPayload], { onConflict: 'id' });
  if (error) {
    if (
      (error as { code?: string }).code === 'PGRST204' ||
      (error as { code?: string }).code === '23514' ||
      /column.*media_assets|media_assets_source_type_check/i.test(error.message || '')
    ) {
      usedLegacyFallback = true;
      const legacyPayload = mapLocalMediaAssetToRemote(row, true);
      const { error: legacyErr } = await admin.from('media_assets').upsert([legacyPayload], { onConflict: 'id' });
      if (legacyErr) {
        throw new SupabasePersistenceError({
          httpStatus: 500,
          errorCode: 'SUPABASE_MEDIA_UPSERT_ERROR',
          errorCategory: 'database',
          message: sanitizeSupabaseErrorMessage(legacyErr.message),
        });
      }
    } else {
      throw new SupabasePersistenceError({
        httpStatus: 500,
        errorCode: 'SUPABASE_MEDIA_UPSERT_ERROR',
        errorCategory: 'database',
        message: sanitizeSupabaseErrorMessage(error.message),
      });
    }
  }

  // Authoritative read-back verification when persisting deletion
  if (options?.verifyDeleted || localIsDeleted) {
    const selectCols = usedLegacyFallback ? 'id,status,deleted_at' : 'id,status,storage_status,deleted_at';
    const { data: verified, error: verifyErr } = await admin
      .from('media_assets')
      .select(selectCols)
      .eq('id', mediaAssetId)
      .maybeSingle();

    if (verifyErr || !verified) {
      throw new SupabasePersistenceError({
        httpStatus: 502,
        errorCode: 'SUPABASE_MEDIA_DELETE_VERIFY_FAILED',
        errorCategory: 'database',
        message: verifyErr
          ? `Verifikasi status hapus di Supabase gagal: ${sanitizeSupabaseErrorMessage(verifyErr.message)}`
          : 'Rekord media tidak dapat diverifikasi di Supabase setelah penghapusan.',
      });
    }

    const v = verified as unknown as Record<string, unknown>;
    const statusOk = String(v.status || '') === 'deleted' || String(v.status || '') === 'aborted';
    const deletedAtOk = Boolean(v.deleted_at);
    const storageStatusOk = usedLegacyFallback ? true : String(v.storage_status || '') === 'deleted';

    if (!statusOk || !deletedAtOk || !storageStatusOk) {
      throw new SupabasePersistenceError({
        httpStatus: 502,
        errorCode: 'SUPABASE_MEDIA_DELETE_VERIFY_FAILED',
        errorCategory: 'database',
        message: `Status penghapusan media di Supabase tidak sesuai (status=${String(v.status)}, storage_status=${String(v.storage_status ?? 'n/a')}, deleted_at=${String(v.deleted_at ?? 'null')}).`,
      });
    }
  }
}

export async function insertMediaAuditLogAuthoritative(entry: {
  id: string;
  workspace_id: string;
  media_asset_id: string | null;
  actor_id: string | null;
  actor_type: string;
  action: string;
  status: string;
  summary: string;
  details: Record<string, unknown>;
  created_at: string;
}): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    await admin.from('media_audit_logs').upsert(
      [
        {
          id: entry.id,
          workspace_id: entry.workspace_id,
          media_asset_id: entry.media_asset_id,
          actor_id: entry.actor_id,
          actor_type: entry.actor_type,
          action: entry.action,
          status: entry.status,
          summary: entry.summary,
          details: entry.details || {},
          created_at: entry.created_at,
        },
      ],
      { onConflict: 'id' }
    );
  } catch {
    // Graceful if Migration 006 has not yet been applied in Supabase
  }
}

export async function refreshMediaAssetsFromSupabase(
  workspaceId: string,
  options?: { force?: boolean }
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  await runWithTtlDedup(
    `refresh_media:${workspaceId}`,
    20_000,
    async () => {
      try {
        const [mediaRes, postsRes, jobsRes, settingsRes] = await Promise.all([
          admin
            .from('media_assets')
            .select('*')
            .eq('workspace_id', workspaceId)
            .order('created_at', { ascending: false })
            .limit(150),
          admin
            .from('posts')
            .select('*')
            .eq('workspace_id', workspaceId)
            .order('created_at', { ascending: false })
            .limit(150),
          admin
            .from('publish_jobs')
            .select('*')
            .eq('workspace_id', workspaceId)
            .order('updated_at', { ascending: false })
            .limit(200),
          admin
            .from('app_settings')
            .select('workspace_id,media_retention_mode,media_retention_days,auto_cleanup_enabled,updated_at')
            .eq('workspace_id', workspaceId)
            .maybeSingle(),
        ]);

        const postsData = (postsRes.data || []) as Record<string, unknown>[];
        const postIds = postsData.map((p) => String(p.id)).filter(Boolean);
        let postTargetsData: Record<string, unknown>[] = [];
        if (postIds.length > 0) {
          const targetsRes = await admin.from('post_targets').select('*').in('post_id', postIds);
          if (!targetsRes.error && Array.isArray(targetsRes.data)) {
            postTargetsData = targetsRes.data as Record<string, unknown>[];
          }
        }

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      for (const m of (mediaRes.data || []) as Record<string, unknown>[]) {
        hydrateSingleMediaAssetRowLocally(m);
      }

      for (const p of postsData) {
        hydratePostRowLocally(p, fallbackTs);
      }

      for (const pt of postTargetsData) {
        hydratePostTargetRowLocally(pt, fallbackTs);
      }

      for (const pj of (jobsRes.data || []) as Record<string, unknown>[]) {
        hydratePublishJobRowLocally(pj, fallbackTs);
      }

      const s = settingsRes.data as Record<string, unknown> | null;
      if (s && s.workspace_id) {
        db.prepare(
          `UPDATE app_settings
           SET media_retention_mode = COALESCE(?, media_retention_mode),
               media_retention_days = ?,
               auto_cleanup_enabled = ?,
               updated_at = COALESCE(?, updated_at)
           WHERE workspace_id = ?`
        ).run(
          (s.media_retention_mode as string) ?? null,
          s.media_retention_days !== null && s.media_retention_days !== undefined
            ? Number(s.media_retention_days)
            : null,
          s.auto_cleanup_enabled === false ? 0 : 1,
          normalizeUtcIso(s.updated_at),
          workspaceId
        );
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
      } catch {
        // Non-blocking refresh
      }
    },
    options?.force === true
  );
}

export async function refreshAccountGroupsFromSupabase(
  workspaceId: string,
  options?: { force?: boolean }
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  await runWithTtlDedup(
    `refresh_account_groups:${workspaceId}`,
    45_000,
    async () => {
      try {
        const { data: groups, error: grpErr } = await admin
          .from('account_groups')
          .select('id,workspace_id,name,description,is_default,archived_at,created_at,updated_at')
          .eq('workspace_id', workspaceId);
        if (grpErr || !Array.isArray(groups)) return;
        const groupIds = groups.map((g) => String((g as Record<string, unknown>).id)).filter(Boolean);
        let members: Array<Record<string, unknown>> = [];
        if (groupIds.length > 0) {
          const { data: memData } = await admin
            .from('account_group_members')
            .select('id,group_id,social_account_id,created_at')
            .in('group_id', groupIds);
          if (Array.isArray(memData)) members = memData as Array<Record<string, unknown>>;
        }
        const fallbackTs = new Date().toISOString();
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
          const existingIds = new Set(groupIds);
          const localRows = db
            .prepare(`SELECT id FROM account_groups WHERE workspace_id = ?`)
            .all(workspaceId) as Array<{ id: string }>;
          for (const lr of localRows) {
            if (!existingIds.has(lr.id)) {
              db.prepare(`DELETE FROM account_group_members WHERE group_id = ?`).run(lr.id);
              db.prepare(`DELETE FROM account_groups WHERE id = ?`).run(lr.id);
            }
          }
          for (const g of groups as Array<Record<string, unknown>>) {
            db.prepare(
              `INSERT OR REPLACE INTO account_groups (id, workspace_id, name, description, is_default, archived_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              String(g.id),
              String(g.workspace_id),
              String(g.name),
              (g.description as string) ?? null,
              g.is_default ? 1 : 0,
              normalizeUtcIso(g.archived_at),
              normalizeUtcIso(g.created_at) || fallbackTs,
              normalizeUtcIso(g.updated_at) || fallbackTs
            );
            db.prepare(`DELETE FROM account_group_members WHERE group_id = ?`).run(String(g.id));
          }
          for (const m of members) {
            db.prepare(
              `INSERT OR REPLACE INTO account_group_members (id, group_id, social_account_id, created_at)
               VALUES (?, ?, ?, ?)`
            ).run(
              String(m.id),
              String(m.group_id),
              String(m.social_account_id),
              normalizeUtcIso(m.created_at) || fallbackTs
            );
          }
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
      } catch {
        // Non-blocking refresh
      }
    },
    options?.force === true
  );
}

export async function refreshAgentsFromSupabase(
  workspaceId: string,
  options?: { force?: boolean }
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  await runWithTtlDedup(
    `refresh_agents:${workspaceId}`,
    30_000,
    async () => {
      try {
        const { data, error } = await admin
          .from('ai_agents')
          .select('*')
          .eq('workspace_id', workspaceId);
        if (error || !Array.isArray(data)) return;
        const fallbackTs = new Date().toISOString();
        const remoteIds = new Set(data.map((r) => String((r as Record<string, unknown>).id)));
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
          const localRows = db
            .prepare(`SELECT id FROM ai_agents WHERE workspace_id = ?`)
            .all(workspaceId) as Array<{ id: string }>;
          for (const lr of localRows) {
            if (!remoteIds.has(lr.id)) {
              db.prepare(`DELETE FROM ai_agents WHERE id = ?`).run(lr.id);
            }
          }
          for (const ag of data as Array<Record<string, unknown>>) {
            hydrateAiAgentRowLocally(ag, fallbackTs);
          }
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
      } catch {
        // Non-blocking refresh (e.g., before Migration 007)
      }
    },
    options?.force === true
  );
}

export function hydrateTelegramRouterConfigLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJsonArr = (val: unknown): string => {
    if (Array.isArray(val)) return JSON.stringify(val.map((v) => String(v)));
    if (typeof val === 'string') {
      try {
        const p = JSON.parse(val);
        if (Array.isArray(p)) return JSON.stringify(p.map((v) => String(v)));
      } catch {
        // ignore
      }
    }
    return '[]';
  };
  db.prepare(
    `INSERT OR REPLACE INTO telegram_router_configs (
      workspace_id, is_enabled, webhook_secret_encrypted, webhook_secret_masked, webhook_secret_hash,
      webhook_url, webhook_registered, webhook_registered_at,
      allowed_chat_ids_json, allowed_user_ids_json, default_agent_id,
      context_message_limit, approval_ttl_minutes, task_lease_seconds, max_task_attempts,
      last_update_id, last_update_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.workspace_id),
    row.is_enabled === true || row.is_enabled === 1 ? 1 : 0,
    (row.webhook_secret_encrypted as string) ?? null,
    (row.webhook_secret_masked as string) ?? null,
    (row.webhook_secret_hash as string) ?? null,
    (row.webhook_url as string) ?? null,
    row.webhook_registered === true || row.webhook_registered === 1 ? 1 : 0,
    normalizeUtcIso(row.webhook_registered_at),
    toJsonArr(row.allowed_chat_ids ?? row.allowed_chat_ids_json),
    toJsonArr(row.allowed_user_ids ?? row.allowed_user_ids_json),
    (row.default_agent_id as string) ?? null,
    Number(row.context_message_limit ?? 12),
    Number(row.approval_ttl_minutes ?? 60),
    Number(row.task_lease_seconds ?? 300),
    Number(row.max_task_attempts ?? 3),
    row.last_update_id !== null && row.last_update_id !== undefined ? Number(row.last_update_id) : null,
    normalizeUtcIso(row.last_update_at),
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateAgentTaskLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJson = (val: unknown, def: string): string => {
    if (typeof val === 'string') return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
    return def;
  };
  db.prepare(
    `INSERT OR REPLACE INTO agent_tasks (
      id, workspace_id, agent_id, session_id, source, task_type,
      telegram_chat_id, telegram_user_id, telegram_message_id, telegram_progress_message_id,
      instruction, attachments_json, context_snapshot_json,
      status, priority, attempt_count, max_attempts,
      claimed_by, claimed_at, lease_expires_at, lease_token, lease_version,
      progress_pct, progress_message, result_text, result_payload_json,
      error_code, error_message, idempotency_key,
      project_id, content_item_id, batch_id, revision_id, usage_metrics_json,
      started_at, completed_at, cancelled_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.agent_id),
    (row.session_id as string) ?? null,
    String(row.source || 'telegram'),
    String(row.task_type || 'chat'),
    (row.telegram_chat_id as string) ?? null,
    (row.telegram_user_id as string) ?? null,
    row.telegram_message_id !== null && row.telegram_message_id !== undefined ? Number(row.telegram_message_id) : null,
    row.telegram_progress_message_id !== null && row.telegram_progress_message_id !== undefined
      ? Number(row.telegram_progress_message_id)
      : null,
    String(row.instruction || ''),
    toJson(row.attachments ?? row.attachments_json, '[]'),
    toJson(row.context_snapshot ?? row.context_snapshot_json, '[]'),
    String(row.status || 'pending'),
    Number(row.priority ?? 50),
    Number(row.attempt_count ?? 0),
    Number(row.max_attempts ?? 3),
    (row.claimed_by as string) ?? null,
    normalizeUtcIso(row.claimed_at),
    normalizeUtcIso(row.lease_expires_at),
    (row.lease_token as string) ?? null,
    Number(row.lease_version ?? 0),
    Number(row.progress_pct ?? 0),
    (row.progress_message as string) ?? null,
    (row.result_text as string) ?? null,
    toJson(row.result_payload ?? row.result_payload_json, '{}'),
    (row.error_code as string) ?? null,
    (row.error_message as string) ?? null,
    (row.idempotency_key as string) ?? null,
    (row.project_id as string) ?? null,
    (row.content_item_id as string) ?? null,
    (row.batch_id as string) ?? null,
    (row.revision_id as string) ?? null,
    toJson(row.usage_metrics ?? row.usage_metrics_json, '{}'),
    normalizeUtcIso(row.started_at),
    normalizeUtcIso(row.completed_at),
    normalizeUtcIso(row.cancelled_at),
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateTelegramSessionLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJson = (val: unknown, def: string): string => {
    if (typeof val === 'string') return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
    return def;
  };
  db.prepare(
    `INSERT OR REPLACE INTO telegram_conversation_sessions (
      id, workspace_id, telegram_chat_id, telegram_user_id, agent_id,
      status, summary, message_count, last_message_at, metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.telegram_chat_id),
    String(row.telegram_user_id),
    String(row.agent_id),
    String(row.status || 'active'),
    String(row.summary || ''),
    Number(row.message_count ?? 0),
    normalizeUtcIso(row.last_message_at),
    toJson(row.metadata ?? row.metadata_json, '{}'),
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export async function refreshTelegramRouterFromSupabase(
  workspaceId: string,
  options?: { force?: boolean }
): Promise<{ checked: boolean; found: boolean; fetchError: string | null }> {
  const admin = createSupabaseAdminClient();
  if (!admin) return { checked: false, found: false, fetchError: null };
  return runWithTtlDedup(
    `refresh_tg_router:${workspaceId}`,
    10 * 60_000,
    async () => {
      try {
        const sharedKey = `tg_router:${workspaceId}`;
        if (!options?.force) {
          const cached = await sharedCacheGetJson<Record<string, unknown>>(sharedKey);
          if (cached) {
            db.exec('PRAGMA foreign_keys = OFF;');
            try {
              hydrateTelegramRouterConfigLocally(cached);
            } finally {
              db.exec('PRAGMA foreign_keys = ON;');
            }
            return { checked: true, found: true, fetchError: null };
          }
        }
        const { data, error } = await admin
          .from('telegram_router_configs')
          .select('*')
          .eq('workspace_id', workspaceId)
          .maybeSingle();
        if (error) {
          return { checked: true, found: false, fetchError: sanitizeSupabaseErrorMessage(error.message) };
        }
        if (!data) {
          return { checked: true, found: false, fetchError: null };
        }
        void sharedCacheSetJson(sharedKey, data, 10 * 60);
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
          hydrateTelegramRouterConfigLocally(data as Record<string, unknown>);
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
        return { checked: true, found: true, fetchError: null };
      } catch (err) {
        return {
          checked: false,
          found: false,
          fetchError: err instanceof Error ? sanitizeSupabaseErrorMessage(err.message) : 'Gagal memuat konfigurasi Telegram Router.',
        };
      }
    },
    options?.force === true
  );
}

export async function refreshAgentTasksFromSupabase(
  workspaceId: string,
  agentId?: string,
  options?: { force?: boolean; skipSessions?: boolean; limit?: number }
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  const safeLimit = Math.max(10, Math.min(100, options?.limit ?? 30));
  const skipSessions = options?.skipSessions === true;
  const cacheKey = `refresh_agent_tasks:${workspaceId}:${agentId || 'all'}`;
  const markerKey = `tasks_marker:${workspaceId}:${agentId || 'all'}`;
  await runWithTtlDedup(
    cacheKey,
    30_000,
    async () => {
      try {
        // Cheap 1-row change marker check before pulling 30+ full task/session rows
        if (!options?.force) {
          let markerQ = admin
            .from('agent_tasks')
            .select('updated_at')
            .eq('workspace_id', workspaceId)
            .order('updated_at', { ascending: false })
            .limit(1);
          if (agentId) markerQ = markerQ.eq('agent_id', agentId);
          const { data: markerRows, error: markerErr } = await markerQ;
          if (!markerErr && Array.isArray(markerRows)) {
            const remoteMarker = markerRows[0]?.updated_at ? String(markerRows[0].updated_at) : 'EMPTY';
            const localCountRow = (
              agentId
                ? db
                    .prepare(`SELECT COUNT(*) AS cnt FROM agent_tasks WHERE workspace_id = ? AND agent_id = ?`)
                    .get(workspaceId, agentId)
                : db.prepare(`SELECT COUNT(*) AS cnt FROM agent_tasks WHERE workspace_id = ?`).get(workspaceId)
            ) as { cnt?: number } | undefined;
            const hasLocalRows = Number(localCountRow?.cnt || 0) > 0;
            const prevMarker = lastChangeMarkers.get(markerKey) || (await sharedCacheGetJson<string>(markerKey));
            if (remoteMarker === 'EMPTY' || (prevMarker === remoteMarker && hasLocalRows)) {
              lastChangeMarkers.set(markerKey, remoteMarker);
              return;
            }
            lastChangeMarkers.set(markerKey, remoteMarker);
            void sharedCacheSetJson(markerKey, remoteMarker, 30 * 60);
          }
        }

        let tasksQ = admin
          .from('agent_tasks')
          .select('*')
          .eq('workspace_id', workspaceId)
          .order('created_at', { ascending: false })
          .limit(safeLimit);
        if (agentId) tasksQ = tasksQ.eq('agent_id', agentId);

        const sessionsPromise = skipSessions
          ? Promise.resolve({ data: null as Array<Record<string, unknown>> | null, error: null })
          : (() => {
              let sessionsQ = admin
                .from('telegram_conversation_sessions')
                .select('*')
                .eq('workspace_id', workspaceId)
                .order('updated_at', { ascending: false })
                .limit(20);
              if (agentId) sessionsQ = sessionsQ.eq('agent_id', agentId);
              return sessionsQ;
            })();

        const [tasksRes, sessionsRes] = await Promise.all([tasksQ, sessionsPromise]);
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
          if (!tasksRes.error && Array.isArray(tasksRes.data)) {
            for (const t of tasksRes.data as Array<Record<string, unknown>>) {
              hydrateAgentTaskLocally(t);
            }
          }
          if (!sessionsRes.error && Array.isArray(sessionsRes.data)) {
            for (const s of sessionsRes.data as Array<Record<string, unknown>>) {
              hydrateTelegramSessionLocally(s);
            }
          }
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
      } catch {
        // Graceful before Migration 008
      }
    },
    options?.force === true
  );
}

export function hydrateWorkspaceRowLocally(
  w: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  db.prepare(
    `INSERT OR REPLACE INTO workspaces (id, name, slug, owner_id, is_primary, archived_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(w.id),
    String(w.name || 'ClipMedia Studio'),
    String(w.slug || `ws-${String(w.id).slice(0, 8)}`),
    String(w.owner_id || ''),
    w.is_primary ? 1 : 0,
    (w.archived_at as string) ?? null,
    normalizeUtcIso(w.created_at) || fallbackTs,
    normalizeUtcIso(w.updated_at) || fallbackTs
  );
}

export function hydrateAppSettingsRowLocally(
  s: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const phase4FlagsJson =
    typeof s.phase4_flags === 'string'
      ? s.phase4_flags
      : typeof s.phase4_flags_json === 'string'
        ? s.phase4_flags_json
        : JSON.stringify(s.phase4_flags || {});
  db.prepare(
    `INSERT OR REPLACE INTO app_settings (
      workspace_id, app_name, production_url, timezone, default_publish_interval_minutes,
      default_account_group_id, default_max_retries, retry_backoff_seconds,
      default_retention_hours, failed_retention_hours, media_retention_mode, media_retention_days,
      auto_cleanup_enabled, theme_mode, public_registration_enabled, phase4_flags_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(s.workspace_id),
    (s.app_name as string) || 'ClipMedia',
    (s.production_url as string) ?? null,
    (s.timezone as string) || 'Asia/Jakarta',
    Number(s.default_publish_interval_minutes ?? 30),
    (s.default_account_group_id as string) ?? null,
    Number(s.default_max_retries ?? 3),
    Number(s.retry_backoff_seconds ?? 60),
    Number(s.default_retention_hours ?? 168),
    Number(s.failed_retention_hours ?? 168),
    (s.media_retention_mode as string) || 'indefinite',
    s.media_retention_days !== null && s.media_retention_days !== undefined ? Number(s.media_retention_days) : null,
    s.auto_cleanup_enabled === false ? 0 : 1,
    (s.theme_mode as string) || 'dark',
    0,
    phase4FlagsJson,
    normalizeUtcIso(s.updated_at) || fallbackTs
  );
}

export function hydrateTelegramConfigRowLocally(
  tc: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const notificationsJson =
    typeof tc.notifications_json === 'string'
      ? tc.notifications_json
      : JSON.stringify(tc.notifications || {});
  db.prepare(
    `INSERT OR REPLACE INTO telegram_configs (
      workspace_id, bot_token_encrypted, bot_token_masked, chat_id,
      bot_username, bot_name, chat_title, is_enabled, connection_status,
      notifications_json, last_tested_at, last_notified_at, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(tc.workspace_id),
    (tc.bot_token_encrypted as string) ?? null,
    (tc.bot_token_masked as string) ?? null,
    (tc.chat_id as string) ?? null,
    (tc.bot_username as string) ?? null,
    (tc.bot_name as string) ?? null,
    (tc.chat_title as string) ?? null,
    tc.is_enabled === true || tc.is_enabled === 1 ? 1 : 0,
    (tc.connection_status as string) || 'Not Configured',
    notificationsJson,
    normalizeUtcIso(tc.last_tested_at),
    normalizeUtcIso(tc.last_notified_at),
    (tc.last_error as string) ?? null,
    normalizeUtcIso(tc.created_at) || fallbackTs,
    normalizeUtcIso(tc.updated_at) || fallbackTs
  );
}

export function hydrateIntegrationConfigRowLocally(
  c: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  db.prepare(`DELETE FROM integration_configs WHERE workspace_id = ? AND platform = ? AND id != ?`).run(
    String(c.workspace_id),
    String(c.platform),
    String(c.id)
  );
  db.prepare(
    `INSERT OR REPLACE INTO integration_configs (
      id, workspace_id, platform, client_id_encrypted, client_secret_encrypted,
      client_id_masked, client_secret_masked, is_enabled, status, scopes_json,
      config_metadata_json, last_tested_at, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(c.id),
    String(c.workspace_id),
    String(c.platform),
    (c.client_id_encrypted as string) ?? null,
    (c.client_secret_encrypted as string) ?? null,
    (c.client_id_masked as string) ?? null,
    (c.client_secret_masked as string) ?? null,
    c.is_enabled === true || c.is_enabled === 1 ? 1 : 0,
    String(c.status || 'Not Configured'),
    typeof c.scopes_json === 'string' ? c.scopes_json : JSON.stringify(c.scopes || []),
    typeof c.config_metadata_json === 'string' ? c.config_metadata_json : JSON.stringify(c.config_metadata || {}),
    normalizeUtcIso(c.last_tested_at),
    (c.last_error as string) ?? null,
    normalizeUtcIso(c.created_at) || fallbackTs,
    normalizeUtcIso(c.updated_at) || fallbackTs
  );
}

export function hydrateTelegramChatStateLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const pendingPayloadJson =
    typeof row.pending_input_payload === 'string'
      ? row.pending_input_payload
      : typeof row.pending_input_payload_json === 'string'
        ? row.pending_input_payload_json
        : JSON.stringify(row.pending_input_payload || {});
  db.prepare(
    `INSERT OR REPLACE INTO telegram_chat_states (
      workspace_id, telegram_chat_id, telegram_user_id, active_agent_id, active_session_id,
      pending_action, pending_input_type, pending_input_payload_json, pending_input_expires_at,
      last_menu_message_id, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.workspace_id),
    String(row.telegram_chat_id),
    String(row.telegram_user_id),
    (row.active_agent_id as string) ?? null,
    (row.active_session_id as string) ?? null,
    (row.pending_action as string) ?? null,
    (row.pending_input_type as string) ?? null,
    pendingPayloadJson,
    normalizeUtcIso(row.pending_input_expires_at),
    row.last_menu_message_id !== null && row.last_menu_message_id !== undefined
      ? Number(row.last_menu_message_id)
      : null,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateTelegramConversationMessageLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const attachmentsJson =
    typeof row.attachments_json === 'string'
      ? row.attachments_json
      : JSON.stringify(row.attachments || []);
  const metadataJson =
    typeof row.metadata_json === 'string'
      ? row.metadata_json
      : JSON.stringify(row.metadata || {});
  db.prepare(
    `INSERT OR REPLACE INTO telegram_conversation_messages (
      id, workspace_id, session_id, agent_id, role, content,
      telegram_chat_id, telegram_message_id, reply_to_message_id, task_id,
      attachments_json, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.session_id),
    String(row.agent_id),
    String(row.role || 'user'),
    String(row.content || ''),
    (row.telegram_chat_id as string) ?? null,
    row.telegram_message_id !== null && row.telegram_message_id !== undefined
      ? Number(row.telegram_message_id)
      : null,
    row.reply_to_message_id !== null && row.reply_to_message_id !== undefined
      ? Number(row.reply_to_message_id)
      : null,
    (row.task_id as string) ?? null,
    attachmentsJson,
    metadataJson,
    normalizeUtcIso(row.created_at) || fallbackTs
  );
}

export function hydrateTelegramPublishingApprovalLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const accountIdsJson =
    typeof row.account_ids_json === 'string'
      ? row.account_ids_json
      : JSON.stringify(Array.isArray(row.account_ids) ? row.account_ids : []);
  db.prepare(
    `INSERT OR REPLACE INTO telegram_publishing_approvals (
      id, workspace_id, agent_id, task_id, media_asset_id, content_item_id, batch_id, media_version_number,
      telegram_chat_id, telegram_user_id, telegram_message_id, caption, hashtags, account_ids_json,
      schedule_mode, scheduled_at, privacy_status, payload_hash, status, expires_at,
      decided_by_telegram_user_id, decided_at, post_id, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.agent_id),
    (row.task_id as string) ?? null,
    String(row.media_asset_id),
    (row.content_item_id as string) ?? null,
    (row.batch_id as string) ?? null,
    row.media_version_number !== null && row.media_version_number !== undefined
      ? Number(row.media_version_number)
      : null,
    String(row.telegram_chat_id),
    (row.telegram_user_id as string) ?? null,
    row.telegram_message_id !== null && row.telegram_message_id !== undefined
      ? Number(row.telegram_message_id)
      : null,
    String(row.caption || ''),
    String(row.hashtags || ''),
    accountIdsJson,
    String(row.schedule_mode || 'now'),
    normalizeUtcIso(row.scheduled_at),
    String(row.privacy_status || 'public'),
    String(row.payload_hash || ''),
    String(row.status || 'pending'),
    normalizeUtcIso(row.expires_at) || fallbackTs,
    (row.decided_by_telegram_user_id as string) ?? null,
    normalizeUtcIso(row.decided_at),
    (row.post_id as string) ?? null,
    (row.error_message as string) ?? null,
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateTelegramOutboxRowLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const payloadJson =
    typeof row.payload_json === 'string' ? row.payload_json : JSON.stringify(row.payload || {});
  const chatId = String(row.chat_id ?? row.telegram_chat_id ?? '');
  db.prepare(
    `INSERT OR REPLACE INTO telegram_outbound_outbox (
      id, workspace_id, agent_id, task_id, chat_id, method, payload_json,
      status, attempt_count, max_attempts, next_retry_at, telegram_message_id,
      last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    (row.agent_id as string) ?? null,
    (row.task_id as string) ?? null,
    chatId,
    String(row.method || 'sendMessage'),
    payloadJson,
    String(row.status || 'pending'),
    Number(row.attempt_count ?? 0),
    Number(row.max_attempts ?? 5),
    normalizeUtcIso(row.next_retry_at) || fallbackTs,
    row.telegram_message_id !== null && row.telegram_message_id !== undefined
      ? Number(row.telegram_message_id)
      : null,
    (row.last_error as string) ?? null,
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateTelegramAttachmentCacheLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  db.prepare(
    `INSERT OR REPLACE INTO telegram_attachment_cache (
      id, workspace_id, telegram_file_id, telegram_file_unique_id, telegram_file_path,
      storage_provider, object_key, original_filename, mime_type, file_size_bytes,
      sha256_hash, expires_at, deleted_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.telegram_file_id),
    (row.telegram_file_unique_id as string) ?? null,
    (row.telegram_file_path as string) ?? null,
    String(row.storage_provider || 'r2'),
    String(row.object_key),
    String(row.original_filename || 'attachment'),
    String(row.mime_type || 'application/octet-stream'),
    Number(row.file_size_bytes ?? 0),
    String(row.sha256_hash || ''),
    normalizeUtcIso(row.expires_at) || fallbackTs,
    normalizeUtcIso(row.deleted_at),
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

/**
 * Resolves the primary workspace ID directly from Supabase on cold-start serverless instances
 * when local SQLite has no workspace rows yet (e.g. POST /api/telegram/webhook without :workspaceId).
 */
export async function resolvePrimaryWorkspaceIdFromSupabase(): Promise<string | null> {
  const local = db
    .prepare(`SELECT id FROM workspaces WHERE archived_at IS NULL ORDER BY is_primary DESC, created_at ASC LIMIT 1`)
    .get() as { id: string } | undefined;
  if (local?.id) return local.id;

  const admin = createSupabaseAdminClient();
  if (!admin) return null;
  try {
    const { data, error } = await admin
      .from('workspaces')
      .select('*')
      .is('archived_at', null)
      .order('is_primary', { ascending: false })
      .order('created_at', { ascending: true })
      .limit(1);
    if (error || !Array.isArray(data) || data.length === 0) return null;
    const row = data[0] as Record<string, unknown>;
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      hydrateWorkspaceRowLocally(row);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    return String(row.id);
  } catch {
    return null;
  }
}

/**
 * Lightweight targeted hydration of workspace baseline rows (`workspaces`, `app_settings`, `telegram_configs`)
 * so cold-start Vercel functions satisfy FK constraints and read fresh Telegram bot config without a full DB dump.
 */
export async function ensureWorkspaceBaselineHydrated(workspaceId: string): Promise<{
  hydrated: boolean;
  workspaceFound: boolean;
}> {
  const admin = createSupabaseAdminClient();
  if (!admin) {
    const exists = Boolean(db.prepare(`SELECT id FROM workspaces WHERE id = ? LIMIT 1`).get(workspaceId));
    return { hydrated: false, workspaceFound: exists };
  }
  return runWithTtlDedup(`ws_baseline:${workspaceId}`, 15 * 60_000, async () => {
    try {
      const [wsRes, settingsRes, tgRes] = await Promise.all([
        admin
          .from('workspaces')
          .select('id,name,slug,owner_id,is_primary,archived_at,created_at,updated_at')
          .eq('id', workspaceId)
          .maybeSingle(),
        admin.from('app_settings').select('*').eq('workspace_id', workspaceId).maybeSingle(),
        admin.from('telegram_configs').select('*').eq('workspace_id', workspaceId).maybeSingle(),
      ]);

      const fallbackTs = new Date().toISOString();
      db.exec('PRAGMA foreign_keys = OFF;');
      try {
        if (!wsRes.error && wsRes.data) {
          hydrateWorkspaceRowLocally(wsRes.data as Record<string, unknown>, fallbackTs);
        }
        if (!settingsRes.error && settingsRes.data) {
          hydrateAppSettingsRowLocally(settingsRes.data as Record<string, unknown>, fallbackTs);
        }
        if (!tgRes.error && tgRes.data) {
          hydrateTelegramConfigRowLocally(tgRes.data as Record<string, unknown>, fallbackTs);
        }
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
      return { hydrated: true, workspaceFound: Boolean(wsRes.data) };
    } catch {
      const exists = Boolean(db.prepare(`SELECT id FROM workspaces WHERE id = ? LIMIT 1`).get(workspaceId));
      return { hydrated: false, workspaceFound: exists };
    }
  });
}

/**
 * Targeted hydration for REST API v1 requests on cold-start containers.
 * Hydrates only small workspace metadata tables (workspace, settings, telegram config/router,
 * agents, account groups & members, social accounts) instead of dumping thousands of posts/logs.
 * Deduplicated with a 15-min per-instance TTL cache so bursts never trigger redundant round-trips.
 */
export async function ensureApiKeyRuntimeHydrated(workspaceId: string): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  await runWithTtlDedup(`api_key_runtime:${workspaceId}`, 15 * 60_000, async () => {
  try {
    const [wsRes, settingsRes, tgRes, routerRes, agentsRes, groupsRes, accountsRes, intRes] = await Promise.all([
      admin
        .from('workspaces')
        .select('id,name,slug,owner_id,is_primary,archived_at,created_at,updated_at')
        .eq('id', workspaceId)
        .maybeSingle(),
      admin.from('app_settings').select('*').eq('workspace_id', workspaceId).maybeSingle(),
      admin.from('telegram_configs').select('*').eq('workspace_id', workspaceId).maybeSingle(),
      admin.from('telegram_router_configs').select('*').eq('workspace_id', workspaceId).maybeSingle(),
      admin.from('ai_agents').select('*').eq('workspace_id', workspaceId),
      admin
        .from('account_groups')
        .select('id,workspace_id,name,description,is_default,archived_at,created_at,updated_at')
        .eq('workspace_id', workspaceId),
      admin.from('social_accounts').select('*').eq('workspace_id', workspaceId),
      admin.from('integration_configs').select('*').eq('workspace_id', workspaceId),
    ]);

    const groupRows = (!groupsRes.error && Array.isArray(groupsRes.data) ? groupsRes.data : []) as Array<Record<string, unknown>>;
    const groupIds = groupRows.map((g) => String(g.id)).filter(Boolean);
    const accountRows = (!accountsRes.error && Array.isArray(accountsRes.data) ? accountsRes.data : []) as Array<Record<string, unknown>>;
    const accountIds = accountRows.map((a) => String(a.id)).filter(Boolean);

    const [memRes, credsRes] = await Promise.all([
      groupIds.length > 0
        ? admin.from('account_group_members').select('id,group_id,social_account_id,created_at').in('group_id', groupIds)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>>, error: null }),
      accountIds.length > 0
        ? admin.from('oauth_credentials').select('*').in('social_account_id', accountIds)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>>, error: null }),
    ]);

    const memberRows = (!memRes.error && Array.isArray(memRes.data) ? memRes.data : []) as Array<Record<string, unknown>>;
    const credRows = (!credsRes.error && Array.isArray(credsRes.data) ? credsRes.data : []) as Array<Record<string, unknown>>;

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      if (!wsRes.error && wsRes.data) hydrateWorkspaceRowLocally(wsRes.data as Record<string, unknown>, fallbackTs);
      if (!settingsRes.error && settingsRes.data) hydrateAppSettingsRowLocally(settingsRes.data as Record<string, unknown>, fallbackTs);
      if (!tgRes.error && tgRes.data) hydrateTelegramConfigRowLocally(tgRes.data as Record<string, unknown>, fallbackTs);
      if (!routerRes.error && routerRes.data) hydrateTelegramRouterConfigLocally(routerRes.data as Record<string, unknown>, fallbackTs);
      if (!agentsRes.error && Array.isArray(agentsRes.data)) {
        for (const ag of agentsRes.data as Array<Record<string, unknown>>) {
          hydrateAiAgentRowLocally(ag, fallbackTs);
        }
      }
      for (const g of groupRows) {
        db.prepare(
          `INSERT OR REPLACE INTO account_groups (id, workspace_id, name, description, is_default, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(g.id),
          String(g.workspace_id),
          String(g.name),
          (g.description as string) ?? null,
          g.is_default ? 1 : 0,
          normalizeUtcIso(g.archived_at),
          normalizeUtcIso(g.created_at) || fallbackTs,
          normalizeUtcIso(g.updated_at) || fallbackTs
        );
        db.prepare(`DELETE FROM account_group_members WHERE group_id = ?`).run(String(g.id));
      }
      for (const m of memberRows) {
        db.prepare(
          `INSERT OR REPLACE INTO account_group_members (id, group_id, social_account_id, created_at)
           VALUES (?, ?, ?, ?)`
        ).run(String(m.id), String(m.group_id), String(m.social_account_id), normalizeUtcIso(m.created_at) || fallbackTs);
      }
      for (const a of accountRows) {
        hydrateSocialAccountRowLocally(a, fallbackTs);
      }
      if (!intRes.error && Array.isArray(intRes.data)) {
        for (const row of intRes.data as Array<Record<string, unknown>>) {
          hydrateIntegrationConfigRowLocally(row, fallbackTs);
        }
      }
      for (const c of credRows) {
        hydrateOAuthCredentialRowLocally(c, fallbackTs);
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  } catch {
    // Non-blocking best-effort targeted hydration
  }
  });
}

/**
 * Targeted authoritative hydration for Telegram Multi-Agent Router webhook & admin operations.
 * Guarantees cold-start and cross-instance consistency for workspace, bot config, router config,
 * agents, account groups, social accounts, and the specific chat's state, active sessions, & messages.
 */
export async function ensureTelegramRouterContextHydrated(
  workspaceId: string,
  options?: {
    chatId?: string | null;
    userId?: string | null;
    includeAccounts?: boolean;
  }
): Promise<{
  hydrated: boolean;
  fetchError: string | null;
}> {
  const admin = createSupabaseAdminClient();
  if (!admin) return { hydrated: false, fetchError: null };

  const chatId = options?.chatId || null;
  const userId = options?.userId || null;

  try {
    const [wsRes, settingsRes, tgRes, routerRes, agentsRes, groupsRes, accountsRes, chatStateRes, sessionsRes] =
      await Promise.all([
        admin.from('workspaces').select('*').eq('id', workspaceId).maybeSingle(),
        admin.from('app_settings').select('*').eq('workspace_id', workspaceId).maybeSingle(),
        admin.from('telegram_configs').select('*').eq('workspace_id', workspaceId).maybeSingle(),
        admin.from('telegram_router_configs').select('*').eq('workspace_id', workspaceId).maybeSingle(),
        admin.from('ai_agents').select('*').eq('workspace_id', workspaceId),
        admin.from('account_groups').select('*').eq('workspace_id', workspaceId),
        options?.includeAccounts !== false
          ? admin.from('social_accounts').select('*').eq('workspace_id', workspaceId)
          : Promise.resolve({ data: null, error: null }),
        chatId && userId
          ? admin
              .from('telegram_chat_states')
              .select('*')
              .eq('workspace_id', workspaceId)
              .eq('telegram_chat_id', chatId)
              .eq('telegram_user_id', userId)
              .maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        chatId && userId
          ? admin
              .from('telegram_conversation_sessions')
              .select('*')
              .eq('workspace_id', workspaceId)
              .eq('telegram_chat_id', chatId)
              .eq('telegram_user_id', userId)
              .eq('status', 'active')
              .order('updated_at', { ascending: false })
              .limit(20)
          : Promise.resolve({ data: null, error: null }),
      ]);

    const groupRows = (!groupsRes.error && Array.isArray(groupsRes.data) ? groupsRes.data : []) as Array<Record<string, unknown>>;
    const groupIds = groupRows.map((g) => String(g.id)).filter(Boolean);
    const sessionRows = (!sessionsRes.error && Array.isArray(sessionsRes.data) ? sessionsRes.data : []) as Array<Record<string, unknown>>;
    const sessionIds = sessionRows.map((s) => String(s.id)).filter(Boolean);

    const [memRes, msgRes] = await Promise.all([
      groupIds.length > 0
        ? admin.from('account_group_members').select('*').in('group_id', groupIds)
        : Promise.resolve({ data: [], error: null }),
      sessionIds.length > 0
        ? admin
            .from('telegram_conversation_messages')
            .select('*')
            .in('session_id', sessionIds)
            .order('created_at', { ascending: false })
            .limit(60)
        : Promise.resolve({ data: [], error: null }),
    ]);

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      if (!wsRes.error && wsRes.data) hydrateWorkspaceRowLocally(wsRes.data as Record<string, unknown>, fallbackTs);
      if (!settingsRes.error && settingsRes.data) hydrateAppSettingsRowLocally(settingsRes.data as Record<string, unknown>, fallbackTs);
      if (!tgRes.error && tgRes.data) hydrateTelegramConfigRowLocally(tgRes.data as Record<string, unknown>, fallbackTs);
      if (!routerRes.error && routerRes.data) hydrateTelegramRouterConfigLocally(routerRes.data as Record<string, unknown>, fallbackTs);

      if (!agentsRes.error && Array.isArray(agentsRes.data)) {
        const remoteAgentIds = new Set(agentsRes.data.map((r) => String((r as Record<string, unknown>).id)));
        const localAgents = db
          .prepare(`SELECT id FROM ai_agents WHERE workspace_id = ?`)
          .all(workspaceId) as Array<{ id: string }>;
        for (const la of localAgents) {
          if (!remoteAgentIds.has(la.id)) {
            db.prepare(`DELETE FROM ai_agents WHERE id = ?`).run(la.id);
          }
        }
        for (const ag of agentsRes.data as Array<Record<string, unknown>>) {
          hydrateAiAgentRowLocally(ag, fallbackTs);
        }
      }

      if (!groupsRes.error && Array.isArray(groupsRes.data)) {
        for (const g of groupRows) {
          db.prepare(
            `INSERT OR REPLACE INTO account_groups (id, workspace_id, name, description, is_default, archived_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            String(g.id),
            String(g.workspace_id),
            String(g.name),
            (g.description as string) ?? null,
            g.is_default ? 1 : 0,
            normalizeUtcIso(g.archived_at),
            normalizeUtcIso(g.created_at) || fallbackTs,
            normalizeUtcIso(g.updated_at) || fallbackTs
          );
          db.prepare(`DELETE FROM account_group_members WHERE group_id = ?`).run(String(g.id));
        }
        if (!memRes.error && Array.isArray(memRes.data)) {
          for (const m of memRes.data as Array<Record<string, unknown>>) {
            db.prepare(
              `INSERT OR REPLACE INTO account_group_members (id, group_id, social_account_id, created_at)
               VALUES (?, ?, ?, ?)`
            ).run(String(m.id), String(m.group_id), String(m.social_account_id), normalizeUtcIso(m.created_at) || fallbackTs);
          }
        }
      }

      if (!accountsRes.error && Array.isArray(accountsRes.data)) {
        for (const a of accountsRes.data as Array<Record<string, unknown>>) {
          hydrateSocialAccountRowLocally(a, fallbackTs);
        }
      }

      if (chatId && userId && !chatStateRes.error) {
        if (chatStateRes.data) {
          hydrateTelegramChatStateLocally(chatStateRes.data as Record<string, unknown>, fallbackTs);
        } else {
          db.prepare(
            `DELETE FROM telegram_chat_states WHERE workspace_id = ? AND telegram_chat_id = ? AND telegram_user_id = ?`
          ).run(workspaceId, chatId, userId);
        }
      }

      for (const s of sessionRows) {
        hydrateTelegramSessionLocally(s, fallbackTs);
      }

      if (!msgRes.error && Array.isArray(msgRes.data)) {
        for (const m of msgRes.data as Array<Record<string, unknown>>) {
          hydrateTelegramConversationMessageLocally(m, fallbackTs);
        }
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    return { hydrated: true, fetchError: null };
  } catch (err) {
    return {
      hydrated: false,
      fetchError: err instanceof Error ? sanitizeSupabaseErrorMessage(err.message) : 'Gagal menyegarkan konteks Telegram Router dari Supabase.',
    };
  }
}

/**
 * Authoritative targeted hydration for Publishing Approval decisions across Vercel instances.
 * Fetches the exact `telegram_publishing_approvals` row plus all dependencies (workspace, agent,
 * media asset, account groups, social accounts, integration configs, oauth credentials, and task).
 */
export async function ensureApprovalContextHydrated(
  workspaceId: string,
  approvalId: string
): Promise<{
  checked: boolean;
  found: boolean;
  fetchError: string | null;
}> {
  const admin = createSupabaseAdminClient();
  if (!admin) return { checked: false, found: false, fetchError: null };

  try {
    const { data: approvalRow, error: appErr } = await admin
      .from('telegram_publishing_approvals')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('id', approvalId)
      .maybeSingle();

    if (appErr) {
      return { checked: true, found: false, fetchError: sanitizeSupabaseErrorMessage(appErr.message) };
    }
    if (!approvalRow) {
      return { checked: true, found: false, fetchError: null };
    }

    const ar = approvalRow as Record<string, unknown>;
    const mediaAssetId = String(ar.media_asset_id || '');
    const taskId = typeof ar.task_id === 'string' ? ar.task_id : null;
    const accountIds = Array.isArray(ar.account_ids) ? (ar.account_ids as string[]) : [];

    const [wsRes, settingsRes, tgRes, routerRes, agentsRes, groupsRes, accountsRes, intRes, credsRes, mediaRes, taskRes] =
      await Promise.all([
        admin.from('workspaces').select('*').eq('id', workspaceId).maybeSingle(),
        admin.from('app_settings').select('*').eq('workspace_id', workspaceId).maybeSingle(),
        admin.from('telegram_configs').select('*').eq('workspace_id', workspaceId).maybeSingle(),
        admin.from('telegram_router_configs').select('*').eq('workspace_id', workspaceId).maybeSingle(),
        admin.from('ai_agents').select('*').eq('workspace_id', workspaceId),
        admin.from('account_groups').select('*').eq('workspace_id', workspaceId),
        admin.from('social_accounts').select('*').eq('workspace_id', workspaceId),
        admin.from('integration_configs').select('*').eq('workspace_id', workspaceId),
        accountIds.length > 0
          ? admin.from('oauth_credentials').select('*').in('social_account_id', accountIds)
          : admin.from('oauth_credentials').select('*').eq('workspace_id', workspaceId),
        mediaAssetId
          ? admin.from('media_assets').select('*').eq('id', mediaAssetId).eq('workspace_id', workspaceId).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        taskId
          ? admin.from('agent_tasks').select('*').eq('id', taskId).eq('workspace_id', workspaceId).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
      ]);

    const groupRows = (!groupsRes.error && Array.isArray(groupsRes.data) ? groupsRes.data : []) as Array<Record<string, unknown>>;
    const groupIds = groupRows.map((g) => String(g.id)).filter(Boolean);
    let memberRows: Array<Record<string, unknown>> = [];
    if (groupIds.length > 0) {
      const memRes = await admin.from('account_group_members').select('*').in('group_id', groupIds);
      if (!memRes.error && Array.isArray(memRes.data)) {
        memberRows = memRes.data as Array<Record<string, unknown>>;
      }
    }

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      if (!wsRes.error && wsRes.data) hydrateWorkspaceRowLocally(wsRes.data as Record<string, unknown>, fallbackTs);
      if (!settingsRes.error && settingsRes.data) hydrateAppSettingsRowLocally(settingsRes.data as Record<string, unknown>, fallbackTs);
      if (!tgRes.error && tgRes.data) hydrateTelegramConfigRowLocally(tgRes.data as Record<string, unknown>, fallbackTs);
      if (!routerRes.error && routerRes.data) hydrateTelegramRouterConfigLocally(routerRes.data as Record<string, unknown>, fallbackTs);
      if (!agentsRes.error && Array.isArray(agentsRes.data)) {
        for (const ag of agentsRes.data as Array<Record<string, unknown>>) {
          hydrateAiAgentRowLocally(ag, fallbackTs);
        }
      }
      for (const g of groupRows) {
        db.prepare(
          `INSERT OR REPLACE INTO account_groups (id, workspace_id, name, description, is_default, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          String(g.id),
          String(g.workspace_id),
          String(g.name),
          (g.description as string) ?? null,
          g.is_default ? 1 : 0,
          normalizeUtcIso(g.archived_at),
          normalizeUtcIso(g.created_at) || fallbackTs,
          normalizeUtcIso(g.updated_at) || fallbackTs
        );
        db.prepare(`DELETE FROM account_group_members WHERE group_id = ?`).run(String(g.id));
      }
      for (const m of memberRows) {
        db.prepare(
          `INSERT OR REPLACE INTO account_group_members (id, group_id, social_account_id, created_at)
           VALUES (?, ?, ?, ?)`
        ).run(String(m.id), String(m.group_id), String(m.social_account_id), normalizeUtcIso(m.created_at) || fallbackTs);
      }
      if (!accountsRes.error && Array.isArray(accountsRes.data)) {
        for (const a of accountsRes.data as Array<Record<string, unknown>>) {
          hydrateSocialAccountRowLocally(a, fallbackTs);
        }
      }
      if (!intRes.error && Array.isArray(intRes.data)) {
        for (const ic of intRes.data as Array<Record<string, unknown>>) {
          hydrateIntegrationConfigRowLocally(ic, fallbackTs);
        }
      }
      if (!credsRes.error && Array.isArray(credsRes.data)) {
        for (const oc of credsRes.data as Array<Record<string, unknown>>) {
          hydrateOAuthCredentialRowLocally(oc, fallbackTs);
        }
      }
      if (!mediaRes.error && mediaRes.data) {
        hydrateSingleMediaAssetRowLocally(mediaRes.data as Record<string, unknown>);
      }
      if (!taskRes.error && taskRes.data) {
        hydrateAgentTaskLocally(taskRes.data as Record<string, unknown>, fallbackTs);
      }
      hydrateTelegramPublishingApprovalLocally(ar, fallbackTs);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    return { checked: true, found: true, fetchError: null };
  } catch (err) {
    return {
      checked: true,
      found: false,
      fetchError: err instanceof Error ? sanitizeSupabaseErrorMessage(err.message) : 'Gagal memuat data persetujuan publikasi dari Supabase.',
    };
  }
}

/**
 * Fetches pending/retrying Telegram outbound outbox items from Supabase (plus their workspace
 * telegram_configs) so serverless cron workers reliably retry messages queued on other instances.
 */
export async function refreshTelegramOutboxFromSupabase(workspaceId?: string): Promise<number> {
  const admin = createSupabaseAdminClient();
  if (!admin) return 0;
  try {
    const now = new Date().toISOString();
    // 0-byte HEAD count pre-check before pulling outbox rows
    let countQ = admin
      .from('telegram_outbound_outbox')
      .select('id', { count: 'exact', head: true })
      .in('status', ['pending', 'retrying'])
      .lte('next_retry_at', now);
    if (workspaceId) countQ = countQ.eq('workspace_id', workspaceId);
    const { count, error: countErr } = await countQ;
    if (!countErr && Number(count || 0) === 0) return 0;

    let q = admin
      .from('telegram_outbound_outbox')
      .select('*')
      .in('status', ['pending', 'retrying'])
      .lte('next_retry_at', now)
      .order('created_at', { ascending: true })
      .limit(30);
    if (workspaceId) q = q.eq('workspace_id', workspaceId);
    const { data, error } = await q;
    if (error || !Array.isArray(data) || data.length === 0) return 0;

    const rows = data as Array<Record<string, unknown>>;
    const wsIds = Array.from(new Set(rows.map((r) => String(r.workspace_id)).filter(Boolean)));
    const missingWsIds = wsIds.filter(
      (id) => !db.prepare(`SELECT id FROM workspaces WHERE id = ? LIMIT 1`).get(id)
    );
    const missingTgWsIds = wsIds.filter(
      (id) => !db.prepare(`SELECT workspace_id FROM telegram_configs WHERE workspace_id = ? LIMIT 1`).get(id)
    );
    const [wsRes, tgRes] = await Promise.all([
      missingWsIds.length > 0
        ? admin.from('workspaces').select('*').in('id', missingWsIds)
        : Promise.resolve({ data: [], error: null }),
      missingTgWsIds.length > 0
        ? admin.from('telegram_configs').select('*').in('workspace_id', missingTgWsIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      if (!wsRes.error && Array.isArray(wsRes.data)) {
        for (const w of wsRes.data as Array<Record<string, unknown>>) {
          hydrateWorkspaceRowLocally(w, fallbackTs);
        }
      }
      if (!tgRes.error && Array.isArray(tgRes.data)) {
        for (const tc of tgRes.data as Array<Record<string, unknown>>) {
          hydrateTelegramConfigRowLocally(tc, fallbackTs);
        }
      }
      for (const row of rows) {
        hydrateTelegramOutboxRowLocally(row, fallbackTs);
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    return rows.length;
  } catch {
    return 0;
  }
}

/**
 * Fetches a cached Telegram attachment entry from Supabase by `(workspace_id, telegram_file_unique_id)`.
 */
export async function refreshTelegramAttachmentCacheFromSupabase(
  workspaceId: string,
  telegramFileId: string
): Promise<boolean> {
  const admin = createSupabaseAdminClient();
  if (!admin) return false;
  try {
    const { data, error } = await admin
      .from('telegram_attachment_cache')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('telegram_file_id', telegramFileId)
      .is('deleted_at', null)
      .maybeSingle();
    if (error || !data) return false;
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      hydrateTelegramAttachmentCacheLocally(data as Record<string, unknown>);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Fetches expired non-deleted Telegram attachment cache records from Supabase for cross-instance cron cleanup.
 */
export async function refreshExpiredTelegramAttachmentsFromSupabase(): Promise<number> {
  const admin = createSupabaseAdminClient();
  if (!admin) return 0;
  try {
    const now = new Date().toISOString();
    // 0-byte HEAD count pre-check before pulling expired attachment rows
    const { count, error: countErr } = await admin
      .from('telegram_attachment_cache')
      .select('id', { count: 'exact', head: true })
      .is('deleted_at', null)
      .lte('expires_at', now);
    if (!countErr && Number(count || 0) === 0) return 0;

    const { data, error } = await admin
      .from('telegram_attachment_cache')
      .select('*')
      .is('deleted_at', null)
      .lte('expires_at', now)
      .limit(100);
    if (error || !Array.isArray(data) || data.length === 0) return 0;
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      for (const row of data as Array<Record<string, unknown>>) {
        hydrateTelegramAttachmentCacheLocally(row);
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    return data.length;
  } catch {
    return 0;
  }
}

// ============================================================================
// PHASE 4: FEATURE FLAGS & CONTENT PRODUCTION HYDRATION (ADDITIVE, SAFE)
// ============================================================================

export interface Phase4FeatureFlags {
  interactiveContentCards: boolean;
  autoProject: boolean;
  revisionTasks: boolean;
  batchPublishing: boolean;
  smartScheduling: boolean;
}

export const DEFAULT_PHASE4_FLAGS: Phase4FeatureFlags = {
  interactiveContentCards: true,
  autoProject: true,
  revisionTasks: true,
  batchPublishing: true,
  smartScheduling: true,
};

export function getPhase4FeatureFlags(workspaceId: string): Phase4FeatureFlags {
  try {
    const row = db
      .prepare(`SELECT phase4_flags_json FROM app_settings WHERE workspace_id = ? LIMIT 1`)
      .get(workspaceId) as { phase4_flags_json?: string | null } | undefined;
    const parsed = safeJsonParse<Partial<Phase4FeatureFlags>>(row?.phase4_flags_json, {});
    return {
      interactiveContentCards:
        typeof parsed.interactiveContentCards === 'boolean'
          ? parsed.interactiveContentCards
          : DEFAULT_PHASE4_FLAGS.interactiveContentCards,
      autoProject:
        typeof parsed.autoProject === 'boolean' ? parsed.autoProject : DEFAULT_PHASE4_FLAGS.autoProject,
      revisionTasks:
        typeof parsed.revisionTasks === 'boolean' ? parsed.revisionTasks : DEFAULT_PHASE4_FLAGS.revisionTasks,
      batchPublishing:
        typeof parsed.batchPublishing === 'boolean' ? parsed.batchPublishing : DEFAULT_PHASE4_FLAGS.batchPublishing,
      smartScheduling:
        typeof parsed.smartScheduling === 'boolean' ? parsed.smartScheduling : DEFAULT_PHASE4_FLAGS.smartScheduling,
    };
  } catch {
    return { ...DEFAULT_PHASE4_FLAGS };
  }
}

export async function refreshPhase4FeatureFlagsFromSupabase(workspaceId: string): Promise<Phase4FeatureFlags> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      const { data, error } = await admin
        .from('app_settings')
        .select('phase4_flags')
        .eq('workspace_id', workspaceId)
        .maybeSingle();
      if (!error && data && (data as Record<string, unknown>).phase4_flags !== undefined) {
        const flagsJson = JSON.stringify((data as Record<string, unknown>).phase4_flags || {});
        db.prepare(`UPDATE app_settings SET phase4_flags_json = ? WHERE workspace_id = ?`).run(
          flagsJson,
          workspaceId
        );
      }
    } catch {
      // Graceful before Migration 010
    }
  }
  return getPhase4FeatureFlags(workspaceId);
}

export async function savePhase4FeatureFlags(
  workspaceId: string,
  patch: Partial<Phase4FeatureFlags>
): Promise<Phase4FeatureFlags> {
  const current = getPhase4FeatureFlags(workspaceId);
  const next: Phase4FeatureFlags = {
    interactiveContentCards:
      typeof patch.interactiveContentCards === 'boolean'
        ? patch.interactiveContentCards
        : current.interactiveContentCards,
    autoProject: typeof patch.autoProject === 'boolean' ? patch.autoProject : current.autoProject,
    revisionTasks: typeof patch.revisionTasks === 'boolean' ? patch.revisionTasks : current.revisionTasks,
    batchPublishing: typeof patch.batchPublishing === 'boolean' ? patch.batchPublishing : current.batchPublishing,
    smartScheduling: typeof patch.smartScheduling === 'boolean' ? patch.smartScheduling : current.smartScheduling,
  };
  const ts = new Date().toISOString();
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { error } = await admin
      .from('app_settings')
      .update({ phase4_flags: next, updated_at: ts })
      .eq('workspace_id', workspaceId);
    if (error && !/phase4_flags/i.test(error.message || '')) {
      throw new Error(`Gagal menyimpan Phase 4 feature flags ke Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`);
    }
  }
  db.prepare(`UPDATE app_settings SET phase4_flags_json = ?, updated_at = ? WHERE workspace_id = ?`).run(
    JSON.stringify(next),
    ts,
    workspaceId
  );
  return next;
}

export function hydrateContentProjectLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJson = (val: unknown, def: string): string => {
    if (typeof val === 'string') return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
    return def;
  };
  db.prepare(
    `INSERT OR REPLACE INTO content_projects (
      id, workspace_id, name, slug, description, agent_id,
      default_account_group_id, default_account_ids_json, default_hashtags,
      status, is_auto_project, auto_project_key, workspace_type,
      production_metadata_json, archived_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.name || 'Untitled Project'),
    String(row.slug || `project-${String(row.id).slice(0, 8)}`),
    String(row.description || ''),
    (row.agent_id as string) ?? null,
    (row.default_account_group_id as string) ?? null,
    toJson(row.default_account_ids ?? row.default_account_ids_json, '[]'),
    String(row.default_hashtags || ''),
    String(row.status || 'active'),
    row.is_auto_project === true || row.is_auto_project === 1 ? 1 : 0,
    (row.auto_project_key as string) ?? null,
    String(row.workspace_type || 'generic'),
    toJson(row.production_metadata ?? row.production_metadata_json, '{}'),
    normalizeUtcIso(row.archived_at),
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateContentBatchLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJson = (val: unknown, def: string): string => {
    if (typeof val === 'string') return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
    return def;
  };
  db.prepare(
    `INSERT OR REPLACE INTO content_batches (
      id, workspace_id, project_id, agent_id, name, description, status,
      default_account_group_id, target_account_ids_json, schedule_mode,
      schedule_start_at, interval_minutes, approval_snapshot_json,
      metadata_json, archived_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    (row.project_id as string) ?? null,
    (row.agent_id as string) ?? null,
    String(row.name || 'Untitled Batch'),
    String(row.description || ''),
    String(row.status || 'draft'),
    (row.default_account_group_id as string) ?? null,
    toJson(row.target_account_ids ?? row.target_account_ids_json, '[]'),
    String(row.schedule_mode || 'draft'),
    normalizeUtcIso(row.schedule_start_at),
    Number(row.interval_minutes ?? 30),
    toJson(row.approval_snapshot ?? row.approval_snapshot_json, '{}'),
    toJson(row.metadata ?? row.metadata_json, '{}'),
    normalizeUtcIso(row.archived_at),
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateContentItemLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJson = (val: unknown, def: string): string => {
    if (typeof val === 'string') return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
    return def;
  };
  db.prepare(
    `INSERT OR REPLACE INTO content_items (
      id, workspace_id, project_id, batch_id, agent_id, source_task_id,
      current_media_asset_id, current_version_number, title, caption, hashtags,
      platform_captions_json, target_account_ids_json, privacy_status,
      pipeline_stage, review_status, reviewed_by, reviewed_at, review_notes,
      latest_approval_id, latest_post_id, scheduled_at, production_metadata_json,
      telegram_card_chat_id, telegram_card_message_id, idempotency_key,
      archived_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    (row.project_id as string) ?? null,
    (row.batch_id as string) ?? null,
    (row.agent_id as string) ?? null,
    (row.source_task_id as string) ?? null,
    (row.current_media_asset_id as string) ?? null,
    Number(row.current_version_number ?? 0),
    String(row.title || 'Konten Tanpa Judul'),
    String(row.caption || ''),
    String(row.hashtags || ''),
    toJson(row.platform_captions ?? row.platform_captions_json, '{}'),
    toJson(row.target_account_ids ?? row.target_account_ids_json, '[]'),
    String(row.privacy_status || 'public'),
    String(row.pipeline_stage || 'idea'),
    String(row.review_status || 'pending'),
    (row.reviewed_by as string) ?? null,
    normalizeUtcIso(row.reviewed_at),
    (row.review_notes as string) ?? null,
    (row.latest_approval_id as string) ?? null,
    (row.latest_post_id as string) ?? null,
    normalizeUtcIso(row.scheduled_at),
    toJson(row.production_metadata ?? row.production_metadata_json, '{}'),
    (row.telegram_card_chat_id as string) ?? null,
    row.telegram_card_message_id !== null && row.telegram_card_message_id !== undefined
      ? Number(row.telegram_card_message_id)
      : null,
    (row.idempotency_key as string) ?? null,
    normalizeUtcIso(row.archived_at),
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs
  );
}

export function hydrateMediaVersionLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJson = (val: unknown, def: string): string => {
    if (typeof val === 'string') return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
    return def;
  };
  db.prepare(
    `INSERT OR REPLACE INTO media_versions (
      id, workspace_id, content_item_id, media_asset_id, version_number, is_current,
      change_summary, source_task_id, revision_id, created_by_type, created_by_id,
      metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.content_item_id),
    String(row.media_asset_id),
    Number(row.version_number ?? 1),
    row.is_current === true || row.is_current === 1 ? 1 : 0,
    String(row.change_summary || ''),
    (row.source_task_id as string) ?? null,
    (row.revision_id as string) ?? null,
    String(row.created_by_type || 'agent'),
    (row.created_by_id as string) ?? null,
    toJson(row.metadata ?? row.metadata_json, '{}'),
    normalizeUtcIso(row.created_at) || fallbackTs
  );
}

export function hydrateContentRevisionLocally(
  row: Record<string, unknown>,
  fallbackTs = new Date().toISOString()
): void {
  const toJson = (val: unknown, def: string): string => {
    if (typeof val === 'string') return val;
    if (val !== undefined && val !== null) return JSON.stringify(val);
    return def;
  };
  db.prepare(
    `INSERT OR REPLACE INTO content_revisions (
      id, workspace_id, content_item_id, agent_id, source_version_number, target_version_number,
      source_media_asset_id, result_media_asset_id, task_id, instructions, references_json,
      requested_by_type, requested_by_id, status, resolution_notes, created_at, updated_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    String(row.id),
    String(row.workspace_id),
    String(row.content_item_id),
    (row.agent_id as string) ?? null,
    Number(row.source_version_number ?? 1),
    row.target_version_number !== null && row.target_version_number !== undefined
      ? Number(row.target_version_number)
      : null,
    (row.source_media_asset_id as string) ?? null,
    (row.result_media_asset_id as string) ?? null,
    (row.task_id as string) ?? null,
    String(row.instructions || ''),
    toJson(row.references ?? row.references_json, '[]'),
    String(row.requested_by_type || 'super_admin'),
    (row.requested_by_id as string) ?? null,
    String(row.status || 'requested'),
    (row.resolution_notes as string) ?? null,
    normalizeUtcIso(row.created_at) || fallbackTs,
    normalizeUtcIso(row.updated_at) || fallbackTs,
    normalizeUtcIso(row.completed_at)
  );
}

export async function ensurePhase4ProductionHydrated(
  workspaceId: string,
  options?: {
    includeProjects?: boolean;
    includeBatches?: boolean;
    includeItems?: boolean;
    includeVersions?: boolean;
    includeRevisions?: boolean;
    includeMedia?: boolean;
    includeJobs?: boolean;
    force?: boolean;
  }
): Promise<void> {
  const admin = createSupabaseAdminClient();
  if (!admin) return;
  const incProjects = options?.includeProjects !== false;
  const incBatches = options?.includeBatches !== false;
  const incItems = options?.includeItems !== false;
  const incVersions = options?.includeVersions !== false;
  const incRevisions = options?.includeRevisions !== false;
  const incMedia = options?.includeMedia !== false;
  const incJobs = options?.includeJobs !== false;

  const mask = `${incProjects ? 1 : 0}${incBatches ? 1 : 0}${incItems ? 1 : 0}${incVersions ? 1 : 0}${incRevisions ? 1 : 0}${incMedia ? 1 : 0}${incJobs ? 1 : 0}`;
  await runWithTtlDedup(
    `phase4_hydrate:${workspaceId}:${mask}`,
    20_000,
    async () => {
      try {
        const [projRes, batchRes, itemRes, verRes, revRes, agentsRes, mediaRes, jobsRes] = await Promise.all([
          incProjects
            ? admin.from('content_projects').select('*').eq('workspace_id', workspaceId).order('updated_at', { ascending: false }).limit(50)
            : Promise.resolve({ data: null, error: null }),
          incBatches
            ? admin.from('content_batches').select('*').eq('workspace_id', workspaceId).order('updated_at', { ascending: false }).limit(50)
            : Promise.resolve({ data: null, error: null }),
          incItems
            ? admin.from('content_items').select('*').eq('workspace_id', workspaceId).order('updated_at', { ascending: false }).limit(100)
            : Promise.resolve({ data: null, error: null }),
          incVersions
            ? admin.from('media_versions').select('*').eq('workspace_id', workspaceId).order('created_at', { ascending: false }).limit(150)
            : Promise.resolve({ data: null, error: null }),
          incRevisions
            ? admin.from('content_revisions').select('*').eq('workspace_id', workspaceId).order('created_at', { ascending: false }).limit(100)
            : Promise.resolve({ data: null, error: null }),
          admin.from('ai_agents').select('*').eq('workspace_id', workspaceId),
          incMedia
            ? admin.from('media_assets').select('*').eq('workspace_id', workspaceId).order('created_at', { ascending: false }).limit(100)
            : Promise.resolve({ data: null, error: null }),
          incJobs
            ? admin.from('publish_jobs').select('*').eq('workspace_id', workspaceId).order('updated_at', { ascending: false }).limit(100)
            : Promise.resolve({ data: null, error: null }),
        ]);

        const fallbackTs = new Date().toISOString();
        db.exec('PRAGMA foreign_keys = OFF;');
        try {
          if (!agentsRes.error && Array.isArray(agentsRes.data)) {
            for (const ag of agentsRes.data as Array<Record<string, unknown>>) {
              hydrateAiAgentRowLocally(ag, fallbackTs);
            }
          }
          if (!mediaRes.error && Array.isArray(mediaRes.data)) {
            for (const m of mediaRes.data as Array<Record<string, unknown>>) {
              hydrateSingleMediaAssetRowLocally(m);
            }
          }
          if (!projRes.error && Array.isArray(projRes.data)) {
            for (const p of projRes.data as Array<Record<string, unknown>>) {
              hydrateContentProjectLocally(p, fallbackTs);
            }
          }
          if (!batchRes.error && Array.isArray(batchRes.data)) {
            for (const b of batchRes.data as Array<Record<string, unknown>>) {
              hydrateContentBatchLocally(b, fallbackTs);
            }
          }
          if (!itemRes.error && Array.isArray(itemRes.data)) {
            for (const it of itemRes.data as Array<Record<string, unknown>>) {
              hydrateContentItemLocally(it, fallbackTs);
            }
          }
          if (!verRes.error && Array.isArray(verRes.data)) {
            for (const v of verRes.data as Array<Record<string, unknown>>) {
              hydrateMediaVersionLocally(v, fallbackTs);
            }
          }
          if (!revRes.error && Array.isArray(revRes.data)) {
            for (const r of revRes.data as Array<Record<string, unknown>>) {
              hydrateContentRevisionLocally(r, fallbackTs);
            }
          }
          if (!jobsRes.error && Array.isArray(jobsRes.data)) {
            for (const j of jobsRes.data as Array<Record<string, unknown>>) {
              hydratePublishJobRowLocally(j, fallbackTs);
            }
          }
        } finally {
          db.exec('PRAGMA foreign_keys = ON;');
        }
      } catch {
        // Graceful before Migration 010 is executed in Supabase
      }
    },
    options?.force === true
  );
}

export async function ensureSingleContentItemHydrated(
  workspaceId: string,
  contentItemId: string
): Promise<boolean> {
  const admin = createSupabaseAdminClient();
  if (!admin) return Boolean(db.prepare(`SELECT id FROM content_items WHERE workspace_id = ? AND id = ?`).get(workspaceId, contentItemId));
  try {
    const [itemRes, verRes, revRes] = await Promise.all([
      admin.from('content_items').select('*').eq('workspace_id', workspaceId).eq('id', contentItemId).maybeSingle(),
      admin.from('media_versions').select('*').eq('workspace_id', workspaceId).eq('content_item_id', contentItemId).order('version_number', { ascending: false }),
      admin.from('content_revisions').select('*').eq('workspace_id', workspaceId).eq('content_item_id', contentItemId).order('created_at', { ascending: false }),
    ]);
    if (itemRes.error || !itemRes.data) return false;
    const item = itemRes.data as Record<string, unknown>;
    const mediaIds = new Set<string>();
    if (typeof item.current_media_asset_id === 'string') mediaIds.add(item.current_media_asset_id);
    if (!verRes.error && Array.isArray(verRes.data)) {
      for (const v of verRes.data as Array<Record<string, unknown>>) {
        if (typeof v.media_asset_id === 'string') mediaIds.add(v.media_asset_id);
      }
    }
    const [mediaRes, projRes, batchRes] = await Promise.all([
      mediaIds.size > 0
        ? admin.from('media_assets').select('*').eq('workspace_id', workspaceId).in('id', Array.from(mediaIds))
        : Promise.resolve({ data: [], error: null }),
      typeof item.project_id === 'string'
        ? admin.from('content_projects').select('*').eq('workspace_id', workspaceId).eq('id', item.project_id).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      typeof item.batch_id === 'string'
        ? admin.from('content_batches').select('*').eq('workspace_id', workspaceId).eq('id', item.batch_id).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);

    const fallbackTs = new Date().toISOString();
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      if (!projRes.error && projRes.data) hydrateContentProjectLocally(projRes.data as Record<string, unknown>, fallbackTs);
      if (!batchRes.error && batchRes.data) hydrateContentBatchLocally(batchRes.data as Record<string, unknown>, fallbackTs);
      if (!mediaRes.error && Array.isArray(mediaRes.data)) {
        for (const m of mediaRes.data as Array<Record<string, unknown>>) {
          hydrateSingleMediaAssetRowLocally(m);
        }
      }
      hydrateContentItemLocally(item, fallbackTs);
      if (!verRes.error && Array.isArray(verRes.data)) {
        for (const v of verRes.data as Array<Record<string, unknown>>) {
          hydrateMediaVersionLocally(v, fallbackTs);
        }
      }
      if (!revRes.error && Array.isArray(revRes.data)) {
        for (const r of revRes.data as Array<Record<string, unknown>>) {
          hydrateContentRevisionLocally(r, fallbackTs);
        }
      }
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
    return true;
  } catch {
    return false;
  }
}
