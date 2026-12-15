export type PageId =
  | 'dashboard'
  | 'pipeline'
  | 'calendar'
  | 'production-monitor'
  | 'media'
  | 'upload'
  | 'queue'
  | 'accounts'
  | 'agents'
  | 'history'
  | 'integrations'
  | 'settings';

export type PlatformId = 'youtube' | 'tiktok' | 'facebook' | 'instagram';

export interface InfraStatus {
  supabaseConfigured: boolean;
  r2Configured: boolean;
  encryptionKeyConfigured: boolean;
  cronSecretConfigured: boolean;
  missingMandatoryVars: string[];
}

export interface UserProfile {
  id: string;
  workspace_id: string;
  full_name: string;
  email: string;
  role: string;
  created_at?: string;
}

export type AuthErrorCategory =
  | 'auth'
  | 'rls'
  | 'schema'
  | 'database'
  | 'network'
  | 'config'
  | 'missing_profile'
  | 'unauthorized_role'
  | 'inactive_workspace';

export type AuthErrorSource = 'supabase' | 'backend' | 'hosting';

export interface AuthStatusResponse {
  authenticated: boolean;
  profile: UserProfile | null;
  token?: string | null;
  authMode?: 'supabase';
  publicRegistrationEnabled?: boolean;
  supabaseUrl?: string | null;
  supabaseAnonKey?: string | null;
  supabaseAuthConfigured?: boolean;
  supabaseProjectHost?: string | null;
  supabaseUrlError?: string | null;
  infra: InfraStatus;
  baseUrl: string;
  previewOrigin?: string;
  productionUrl?: string | null;
}

export interface DashboardResponse {
  stats: {
    scheduled: number;
    processing: number;
    published: number;
    failed: number;
    connectedAccounts: number;
    totalAccounts: number;
    tempFiles: number;
    tempBytes: number;
    activeApiKeys: number;
  };
  lastAgentRequest: { created_at: string; path: string; status_code: number } | null;
  integrations: Array<{ platform: PlatformId; status: string; is_enabled: number }>;
  recentActivity: Array<{
    id: string;
    title: string;
    source_type: string;
    platform: PlatformId;
    account_name: string;
    status: string;
    published_url: string | null;
    error_message: string | null;
    updated_at: string;
  }>;
  upcomingScheduled: Array<{
    id: string;
    title: string;
    platform: PlatformId;
    account_name: string;
    scheduled_for: string;
    status: string;
  }>;
  infra: InfraStatus;
}

export interface IntegrationItem {
  platform: PlatformId;
  label: string;
  apiName: string;
  consoleUrl: string;
  clientIdLabel: string;
  clientSecretLabel: string;
  requiredScopes: string[];
  approvalNote: string;
  setupSteps: string[];
  callbackUrl: string | null;
  hasCredentials: boolean;
  clientIdMasked: string;
  clientSecretMasked: string;
  isEnabled: boolean;
  status: string;
  connectedAccounts: number;
  issueAccounts?: number;
  totalAccounts?: number;
  lastTestedAt: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

export type AccountTokenHealthState =
  | 'connected_valid'
  | 'expired_refreshable'
  | 'refresh_failed'
  | 'reconnection_required'
  | 'policy_restricted';

export interface AccountTokenHealthInfo {
  state: AccountTokenHealthState;
  label: string;
  effectiveStatus: string;
  accessTokenExpired: boolean;
  hasRefreshToken: boolean;
  refreshTokenExpired: boolean;
  autoRefreshable: boolean;
  policyRestricted: boolean;
  policyNote: string | null;
  lastError: string | null;
}

export interface SocialAccount {
  id: string;
  platform: PlatformId;
  platform_account_id: string;
  username: string | null;
  display_name: string;
  profile_picture_url: string | null;
  connection_status: string;
  token_health?: AccountTokenHealthInfo;
  is_default: number;
  token_expires_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  created_at: string;
  groupIds?: string[];
  groupNames?: string[];
  directAgentIds?: string[];
  agentIds?: string[];
  agentNames?: string[];
  activeJobsCount?: number;
  scheduledJobsCount?: number;
  publishedCount?: number;
}

export interface AccountGroup {
  id: string;
  name: string;
  description: string | null;
  is_default: number;
  archived_at?: string | null;
  memberIds: string[];
  connectedAccountCount?: number;
  associatedAgents?: Array<{ id: string; name: string; is_enabled: boolean }>;
}

export type AiAgentType = 'muse_ai' | 'custom_agent' | 'external_automation';
export type AgentConnectionStatus = 'active' | 'idle' | 'never_connected' | 'disabled' | 'archived';

export interface AiAgentStats {
  uploadedMediaCount: number;
  activeJobsCount: number;
  scheduledJobsCount: number;
  publishedJobsCount: number;
  failedJobsCount: number;
  totalApiRequests: number;
  activeApiKeysCount: number;
  effectiveAccountCount: number;
}

export interface AiAgentSummary {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  agent_type: AiAgentType;
  avatar_icon: string;
  is_enabled: boolean;
  is_paused?: boolean;
  paused_at?: string | null;
  pause_reason?: string | null;
  capabilities?: Record<string, boolean>;
  connection_status: AgentConnectionStatus;
  allowed_group_ids: string[];
  allowed_account_ids: string[];
  permissions: string[];
  approval_required: boolean;
  last_activity_at: string | null;
  last_heartbeat_at: string | null;
  telegram_routing_metadata?: Record<string, unknown>;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  stats: AiAgentStats;
  allowedGroups: Array<{ id: string; name: string; accountCount: number }>;
  effectiveAccounts: Array<{
    id: string;
    platform: PlatformId;
    display_name: string;
    username: string | null;
    connection_status: string;
  }>;
  apiKeys: Array<{
    id: string;
    name: string;
    key_prefix: string;
    status: string;
    last_used_at: string | null;
    created_at: string;
  }>;
}

export interface UnassignedApiKeySummary {
  id: string;
  name: string;
  key_prefix: string;
  last_used_at: string | null;
  created_at: string;
}

export interface AiAgentDetailResponse {
  agent: AiAgentSummary;
  recentMedia: Array<{
    id: string;
    original_filename: string;
    title: string | null;
    caption: string | null;
    hashtags: string | null;
    file_size_bytes: number;
    status: string;
    storage_status: string | null;
    created_at: string;
  }>;
  recentJobs: Array<{
    id: string;
    post_id: string;
    media_asset_id: string;
    social_account_id: string;
    platform: PlatformId;
    status: string;
    progress_pct: number;
    retry_count: number;
    max_retries: number;
    scheduled_for: string;
    completed_at: string | null;
    published_url: string | null;
    error_code: string | null;
    error_message: string | null;
    created_at: string;
    updated_at: string;
    post_title: string;
    universal_caption: string;
    hashtags: string;
    account_name: string;
    account_username: string | null;
  }>;
  scheduledJobs: AiAgentDetailResponse['recentJobs'];
  failedJobs: AiAgentDetailResponse['recentJobs'];
  recentActivityLogs: Array<{
    id: string;
    api_key_id: string | null;
    method: string;
    path: string;
    status_code: number;
    duration_ms: number | null;
    error_message: string | null;
    created_at: string;
    key_name: string | null;
    key_prefix: string | null;
  }>;
  setupGuide: string;
  connectorGuide?: string;
}

export interface TelegramRouterConfig {
  workspaceId: string;
  isEnabled: boolean;
  hasWebhookSecret: boolean;
  webhookSecretMasked: string;
  webhookUrl: string;
  recommendedWebhookUrl: string;
  webhookRegistered: boolean;
  webhookRegisteredAt: string | null;
  allowedChatIds: string[];
  allowedUserIds: string[];
  defaultAgentId: string | null;
  contextMessageLimit: number;
  approvalTtlMinutes: number;
  taskLeaseSeconds: number;
  maxTaskAttempts: number;
  lastUpdateId: number | null;
  lastUpdateAt: string | null;
  botConfigured: boolean;
  botUsername: string | null;
  defaultNotificationChatId: string | null;
  updatedAt: string | null;
}

export interface AgentTaskCounts {
  pending: number;
  processing: number;
  waiting: number;
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
}

export interface AgentTaskItem {
  id: string;
  workspace_id: string;
  agent_id: string;
  agent_name?: string;
  session_id: string | null;
  source: 'telegram' | 'admin_ui' | 'api' | 'system';
  task_type: string;
  telegram_chat_id: string | null;
  telegram_user_id: string | null;
  instruction: string;
  status:
    | 'pending'
    | 'claimed'
    | 'processing'
    | 'waiting_for_input'
    | 'waiting_for_approval'
    | 'completed'
    | 'failed'
    | 'cancelled';
  priority: number;
  attempt_count: number;
  max_attempts: number;
  claimed_by: string | null;
  lease_expires_at: string | null;
  progress_pct: number;
  progress_message: string | null;
  result_text: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface TelegramConversationSessionItem {
  id: string;
  telegram_chat_id: string;
  telegram_user_id: string;
  agent_id: string;
  agent_name?: string;
  status: 'active' | 'reset' | 'archived';
  summary: string;
  message_count: number;
  last_message_at: string | null;
  created_at: string;
  updated_at: string;
  recentMessages: Array<{
    role: 'user' | 'agent' | 'system';
    content: string;
    created_at: string;
  }>;
}

export interface LegacyOwnershipEvidence {
  code: string;
  label: string;
  strength: 'strong' | 'supporting' | 'warning';
}

export interface LegacyMediaCandidateItem {
  id: string;
  original_filename: string;
  title: string | null;
  caption: string;
  hashtags: string;
  source_type: string;
  api_key_id: string | null;
  file_size_bytes: number;
  status: string;
  storage_status: string;
  created_at: string;
  relatedPostCount: number;
  relatedJobCount: number;
  targetAccountNames: string[];
  bucket: 'verified' | 'ambiguous';
  evidence: LegacyOwnershipEvidence[];
}

export interface LegacyPostCandidateItem {
  id: string;
  media_asset_id: string;
  title: string;
  universal_caption: string;
  hashtags: string;
  source_type: string;
  api_key_id: string | null;
  schedule_mode: string;
  scheduled_at: string | null;
  created_at: string;
  jobCount: number;
  targetAccounts: Array<{ id: string; platform: string; display_name: string }>;
  bucket: 'verified' | 'ambiguous';
  evidence: LegacyOwnershipEvidence[];
}

export interface LegacyJobCandidateItem {
  id: string;
  post_id: string;
  media_asset_id: string;
  social_account_id: string;
  platform: PlatformId;
  account_name: string;
  status: string;
  scheduled_for: string;
  published_url: string | null;
  completed_at: string | null;
  created_at: string;
  post_title: string;
  source_type: string;
  api_key_id: string | null;
  bucket: 'verified' | 'ambiguous';
  evidence: LegacyOwnershipEvidence[];
}

export interface LegacyMigrationAuditItem {
  id: string;
  actor_id: string | null;
  status: string;
  summary: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface LegacyMigrationScanResponse {
  agent: {
    id: string;
    name: string;
    slug: string;
    linkedApiKeys: Array<{ id: string; name: string; key_prefix: string; created_at: string }>;
    allowedAccountCount: number;
  };
  scannedAt: string;
  summary: {
    verifiedMediaCount: number;
    ambiguousMediaCount: number;
    verifiedPostsCount: number;
    ambiguousPostsCount: number;
    verifiedJobsCount: number;
    ambiguousJobsCount: number;
    protectedManualMediaCount: number;
    protectedManualPostsCount: number;
    protectedManualJobsCount: number;
    alreadyAssignedMediaCount: number;
    alreadyAssignedJobsCount: number;
  };
  media: LegacyMediaCandidateItem[];
  posts: LegacyPostCandidateItem[];
  jobs: LegacyJobCandidateItem[];
  auditLogs: LegacyMigrationAuditItem[];
}

export interface LegacyMigrationExecuteResponse {
  ok: true;
  agentId: string;
  agentName: string;
  migrated: {
    mediaCount: number;
    postsCount: number;
    jobsCount: number;
    mediaIds: string[];
    postIds: string[];
    jobIds: string[];
  };
  alreadyAssigned: {
    mediaCount: number;
    postsCount: number;
    jobsCount: number;
  };
  skipped: {
    manualProtectedCount: number;
    otherAgentOwnedCount: number;
    ambiguousUnconfirmedCount: number;
    notFoundCount: number;
  };
  auditLogId: string;
  summary: string;
}

export interface PublishJob {
  id: string;
  post_id: string;
  post_target_id?: string;
  media_asset_id: string;
  social_account_id: string;
  platform: PlatformId;
  status: string;
  processing_stage?: string | null;
  progress_pct: number;
  retry_count: number;
  max_retries: number;
  scheduled_for: string;
  next_retry_at: string | null;
  external_container_id?: string | null;
  external_container_status?: string | null;
  processing_started_at?: string | null;
  last_checked_at?: string | null;
  next_check_at?: string | null;
  processing_attempts?: number;
  publish_submitted_at?: string | null;
  locked_at?: string | null;
  locked_by?: string | null;
  worker_lock_expires_at?: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  platform_post_id: string | null;
  published_url: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  title: string;
  universal_caption: string;
  hashtags: string;
  source_type: string;
  agent_id?: string | null;
  agent_name?: string | null;
  account_name: string;
  account_username: string | null;
  original_filename: string;
  file_size_bytes: number;
}

export interface QueueWorkerRun {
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
  created_at: string;
}

export interface QueueDiagnostics {
  generatedAt: string;
  workerHealth: 'healthy' | 'delayed' | 'stale' | 'never_run';
  healthMessage: string;
  lastWorkerRun: QueueWorkerRun | null;
  nextExpectedRunAt: string | null;
  recentRuns: QueueWorkerRun[];
  counts: {
    queued: number;
    scheduled: number;
    processing: number;
    retryScheduled: number;
    overdueRetries: number;
    staleJobs: number;
    failed: number;
    actionRequired: number;
    published: number;
  };
  scheduler: {
    intervalSeconds: number;
    cronSecretConfigured: boolean;
    batchSize: number;
    serverlessMode: boolean;
    vercelCronSchedule: string;
    recommendedExternalScheduler: string;
  };
}

export interface QueueRunSummary {
  runId: string;
  workerId: string;
  triggerSource: string;
  claimed: number;
  published: number;
  processing: number;
  retried: number;
  failed: number;
  recovered: number;
  cleanedMedia: number;
  durationMs: number;
  claimingMode: string;
}

export interface HistoryItem {
  id: string;
  post_id?: string;
  social_account_id?: string;
  title: string;
  universal_caption: string;
  hashtags: string;
  source_type: string;
  agent_id?: string | null;
  agent_name?: string | null;
  platform: PlatformId;
  account_name: string;
  account_username?: string | null;
  status: string;
  published_url: string | null;
  platform_post_id: string | null;
  duration_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  completed_at: string | null;
  created_at: string;
}

export type ApiKeyStatus = 'active' | 'revoked' | 'expired';
export type ApiKeyFilterStatus = 'all' | ApiKeyStatus;

export interface ApiKeyItem {
  id: string;
  agent_id?: string | null;
  agent_name?: string | null;
  name: string;
  key_prefix: string;
  permissions_json: string;
  permissions?: string[];
  allowed_group_ids_json: string;
  allowed_group_ids?: string[];
  rate_limit_per_min: number;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
  status?: ApiKeyStatus;
}

export interface ApiKeyCounts {
  all: number;
  active: number;
  revoked: number;
  expired: number;
}

export interface ApiActivityLog {
  id: string;
  api_key_id?: string | null;
  agent_id?: string | null;
  agent_name?: string | null;
  method: string;
  path: string;
  status_code: number;
  duration_ms: number | null;
  error_message: string | null;
  created_at: string;
  key_name: string | null;
  key_prefix?: string | null;
  key_deleted?: boolean;
}

export interface ApiKeysResponse {
  apiKeys: ApiKeyItem[];
  counts: ApiKeyCounts;
  activityLogs: ApiActivityLog[];
  syncedWithSupabase?: boolean;
}

export interface WebhookEndpointItem {
  id: string;
  name: string;
  url: string;
  secret_masked: string;
  events_json: string;
  is_enabled: number;
  last_delivered_at: string | null;
  created_at: string;
}

export interface WebhookDeliveryItem {
  id: string;
  event_type: string;
  response_status: number | null;
  success: number;
  response_body: string | null;
  delivered_at: string;
  endpoint_name: string;
}

export interface CaptionTemplate {
  id: string;
  name: string;
  caption_body: string;
  hashtags: string;
  platform: string;
  created_at: string;
}

export interface AppSettings {
  workspace_id: string;
  app_name: string;
  production_url: string | null;
  timezone: string;
  default_publish_interval_minutes: number;
  default_account_group_id: string | null;
  default_max_retries: number;
  retry_backoff_seconds: number;
  default_retention_hours: number;
  failed_retention_hours: number;
  auto_cleanup_enabled: number;
  theme_mode: 'light' | 'dark';
  public_registration_enabled: number;
}

export interface MediaAssetItem {
  id: string;
  original_filename: string;
  mime_type: string;
  file_size_bytes: number;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  storage_provider: string;
  source_type: string;
  status: string;
  retention_hours: number;
  expires_at: string | null;
  deleted_at: string | null;
  created_at: string;
}

export type SupabaseKeyKind = 'publishable' | 'secret' | 'jwt' | 'unknown' | 'missing';
export type SupabaseCheckStatus = 'passed' | 'failed' | 'not_tested';

export interface SupabaseStageResult {
  status: SupabaseCheckStatus;
  ok: boolean;
  latencyMs: number | null;
  message: string;
}

export interface SupabaseSecretValidationResult extends SupabaseStageResult {
  keyKind: SupabaseKeyKind;
  serverOnly: boolean;
  notTreatedAsUserJwt: boolean;
}

export interface SupabaseAuthServiceResult extends SupabaseStageResult {
  publishableKeyKind: SupabaseKeyKind;
  publishableKeyAccepted: boolean;
  adminApiReady: boolean;
  userCount: number | null;
}

export interface SupabaseSchemaValidationResult extends SupabaseStageResult {
  tested: boolean;
  verifiedTablesCount: number;
  totalRequiredTables: number;
  missingTables: string[];
  missingColumns: string[];
}

export interface SupabaseTestResult {
  configured: boolean;
  ok: boolean;
  reachable: boolean;
  authReady: boolean;
  schemaReady: boolean;
  latencyMs: number | null;
  url: string | null;
  urlNormalizedFromPath: string | null;
  anonKeyKind: SupabaseKeyKind;
  serviceKeyKind: SupabaseKeyKind;
  missingTables: string[];
  message: string;
  dbConnectivity: SupabaseStageResult;
  secretKeyValidation: SupabaseSecretValidationResult;
  authService: SupabaseAuthServiceResult;
  schemaValidation: SupabaseSchemaValidationResult;
}

export interface R2TestResult {
  configured: boolean;
  ok: boolean;
  bucketExists: boolean;
  readWriteProbeReady: boolean;
  presignReady: boolean;
  directUploadOk: boolean;
  signedPreviewOk: boolean;
  deleteObjectOk: boolean;
  latencyMs: number | null;
  bucket: string | null;
  endpoint: string | null;
  message: string;
}

export interface EncryptionKeyCheckResult {
  configured: boolean;
  isHex64: boolean;
  decodedByteLength: number;
  aes256GcmRoundTripOk: boolean;
  usingEphemeralFallback: boolean;
  message: string;
}

export interface R2CorsRule {
  AllowedOrigins: string[];
  AllowedMethods: string[];
  AllowedHeaders: string[];
  ExposeHeaders: string[];
  MaxAgeSeconds: number;
}

export interface SyncParityTable {
  table: string;
  localCount: number;
  remoteCount: number | null;
  inSync: boolean;
  error?: string;
}

export interface SyncParityReport {
  configured: boolean;
  ok: boolean;
  inSync: boolean;
  tables: SyncParityTable[];
  message: string;
}

export interface SupabaseSyncResult {
  configured: boolean;
  ok: boolean;
  syncedCounts: Record<string, number>;
  errors: string[];
  message: string;
}

export interface InfraTestResponse {
  testedAt: string;
  infra: InfraStatus;
  supabase: SupabaseTestResult;
  r2: R2TestResult;
  encryptionKey: EncryptionKeyCheckResult;
  syncParity: SyncParityReport;
  dashboardProbe: {
    ok: boolean;
    message: string;
  };
  apiKeyReadiness: {
    ok: boolean;
    prefixFormat: string;
    hashAlgorithm: string;
    activeKeysCount: number;
  };
  auth: {
    superAdminConfigured: boolean;
    localAdminProfiles: number;
    supabaseAuthReady: boolean;
    supabaseAuthUsers: number | null;
    conflictFree: boolean;
    note: string;
  };
  r2CorsPolicy: R2CorsRule[];
}

export interface ContentTargetItem {
  id: string;
  social_account_id: string;
  platform: PlatformId;
  custom_caption: string | null;
  privacy_status: string;
  account_name: string;
  account_username: string | null;
  connection_status: string;
  job_id: string | null;
  job_status: string | null;
  progress_pct: number | null;
  scheduled_for: string | null;
  published_url: string | null;
  error_message: string | null;
  job_updated_at: string | null;
}

export interface ContentItem {
  id: string;
  mediaAssetId: string;
  title: string;
  universalCaption: string;
  hashtags: string;
  tags?: string;
  sourceType: string;
  agentId?: string | null;
  agentName?: string | null;
  scheduleMode: string;
  scheduledAt: string | null;
  overallStatus: string;
  createdAt: string;
  updatedAt: string;
  media: {
    id: string;
    filename: string;
    mimeType: string;
    fileSizeBytes: number;
    durationSeconds: number | null;
    width: number | null;
    height: number | null;
    storageProvider: string;
    deleted: boolean;
    previewUrl: string | null;
  };
  targets: ContentTargetItem[];
}

export interface ContentListResponse {
  items: ContentItem[];
  museStatus: {
    activeApiKeys: number;
    lastActivity: {
      method: string;
      path: string;
      status_code: number;
      created_at: string;
    } | null;
  };
}

export interface MuseTestResult {
  ok: boolean;
  testedAt: string;
  restApiReady: boolean;
  activeApiKeys: number;
  totalApiKeys: number;
  connectedAccounts: number;
  enabledPlatforms: number;
  enabledWebhooks: number;
  telegramStatus?: string;
  telegramEnabled?: boolean;
  latestActivity: {
    id: string;
    method: string;
    path: string;
    status_code: number;
    duration_ms: number | null;
    error_message: string | null;
    created_at: string;
  } | null;
  previewApiBaseUrl: string;
  productionApiBaseUrl: string | null;
  message: string;
}

export type TelegramNotificationKey =
  | 'video_received'
  | 'publishing_scheduled'
  | 'publishing_started'
  | 'publishing_successful'
  | 'publishing_failed'
  | 'published_post_links'
  | 'batch_summary';

export type TelegramNotificationPrefs = Record<TelegramNotificationKey, boolean>;

export interface TelegramConfig {
  configured: boolean;
  hasBotToken: boolean;
  botTokenMasked: string;
  chatId: string;
  botUsername: string | null;
  botName: string | null;
  chatTitle: string | null;
  isEnabled: boolean;
  connectionStatus: string;
  notifications: TelegramNotificationPrefs;
  lastTestedAt: string | null;
  lastNotifiedAt: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

export interface TelegramLogItem {
  id: string;
  workspace_id: string;
  event_type: string;
  chat_id: string | null;
  message_preview: string;
  status: 'success' | 'failed' | 'skipped';
  telegram_message_id: string | null;
  http_status: number | null;
  error_message: string | null;
  created_at: string;
}

export interface TelegramIntegrationResponse {
  config: TelegramConfig;
  logs: TelegramLogItem[];
}

export interface TelegramTestResponse {
  ok: boolean;
  testedAt: string;
  connectionStatus: string;
  botUsername: string | null;
  botName: string | null;
  chatTitle: string | null;
  message: string;
  config: TelegramConfig;
  logs: TelegramLogItem[];
}

export interface TelegramSendMessageResponse {
  ok: boolean;
  sentAt: string;
  telegramMessageId: string | null;
  httpStatus: number | null;
  connectionStatus: string;
  message: string;
  config: TelegramConfig;
  logs: TelegramLogItem[];
}

export type MediaRetentionMode = 'indefinite' | '7d' | '14d' | '30d' | 'custom';

export interface MediaRetentionPolicy {
  mode: MediaRetentionMode;
  customDays: number | null;
  retentionHours: number;
  autoCleanupEnabled: boolean;
}

export interface MediaLibraryPlatformSummary {
  platform: PlatformId;
  accountId: string;
  accountName: string;
  latestJobId: string;
  latestStatus: string;
  publishedUrl: string | null;
  scheduledFor: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface MediaLibraryItem {
  id: string;
  title: string;
  originalFilename: string;
  caption: string;
  hashtags: string;
  tags: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  aspectRatio: string | null;
  sourceType: 'manual' | 'muse_agent' | 'ai_agent' | 'remote_url';
  sourceLabel: string;
  agentId?: string | null;
  agentName?: string | null;
  storageProvider: string;
  objectKey: string;
  status: string;
  storageStatus: 'available' | 'pending_upload' | 'missing_in_storage' | 'delete_failed' | 'deleted';
  storageVerifiedAt: string | null;
  protectFromAutoDelete: boolean;
  retentionHours: number;
  expiresAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  thumbnailUrl: string | null;
  hasThumbnail: boolean;
  publicationStatus:
    | 'unpublished'
    | 'scheduled'
    | 'processing'
    | 'published'
    | 'partial_failed'
    | 'failed';
  publicationStatusLabel: string;
  publishedPlatforms: PlatformId[];
  failedPlatforms: PlatformId[];
  activeJobCount: number;
  scheduledJobCount: number;
  nextScheduledAt: string | null;
  totalJobCount: number;
  publishedJobCount: number;
  canDelete: boolean;
  deleteBlockedReason: string | null;
  eligibleForCleanup: boolean;
  platformSummaries: MediaLibraryPlatformSummary[];
  // Phase 4 Smart Media Library fields
  projectId?: string | null;
  projectName?: string | null;
  batchId?: string | null;
  batchName?: string | null;
  contentItemId?: string | null;
  contentItemTitle?: string | null;
  reviewStatus?: 'pending' | 'approved' | 'changes_requested' | null;
  versionNumber?: number | null;
  versionCount?: number;
  isCurrentVersion?: boolean;
  isDuplicate?: boolean;
  duplicateGroupCount?: number;
  protectedReasons?: string[];
}

export interface MediaStorageStats {
  storageProvider: 'r2' | 'local_preview';
  r2Configured: boolean;
  totalBytes: number;
  totalActiveFiles: number;
  museBytes: number;
  museFiles: number;
  manualBytes: number;
  manualFiles: number;
  eligibleCleanupBytes: number;
  eligibleCleanupFiles: number;
  protectedActiveJobBytes: number;
  protectedActiveJobFiles: number;
  manuallyProtectedBytes: number;
  manuallyProtectedFiles: number;
  missingOrErrorFiles: number;
  retentionPolicy: MediaRetentionPolicy;
}

export interface MediaLibraryResponse {
  items: MediaLibraryItem[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  stats: MediaStorageStats;
}

export interface ActiveMediaJobRef {
  jobId: string;
  postId: string;
  title: string;
  platform: PlatformId;
  accountName: string;
  status: string;
  processingStage: string | null;
  scheduledFor: string | null;
  nextRetryAt: string | null;
  externalContainerId: string | null;
  externalContainerStatus: string | null;
}

export interface MediaPublicationHistoryJob {
  id: string;
  post_id: string;
  social_account_id: string;
  platform: PlatformId;
  status: string;
  processing_stage: string | null;
  progress_pct: number;
  retry_count: number;
  max_retries: number;
  scheduled_for: string | null;
  next_retry_at: string | null;
  completed_at: string | null;
  duration_ms: number | null;
  platform_post_id: string | null;
  published_url: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  post_title: string | null;
  universal_caption: string | null;
  hashtags: string | null;
  tags: string | null;
  post_source_type: string | null;
  account_name: string | null;
  account_username: string | null;
}

export interface MediaAuditLogEntry {
  id: string;
  mediaAssetId?: string | null;
  actorId?: string | null;
  actorType: 'super_admin' | 'muse_agent' | 'system';
  action: string;
  status: 'success' | 'blocked' | 'failed' | 'warning';
  summary: string;
  details?: Record<string, unknown>;
  createdAt: string;
}

export interface MediaDetailResponse {
  item: MediaLibraryItem;
  activeJobs: ActiveMediaJobRef[];
  publicationHistory: MediaPublicationHistoryJob[];
  auditLogs: MediaAuditLogEntry[];
}

export interface StorageCleanupCandidate {
  id: string;
  title: string;
  originalFilename: string;
  sourceLabel: 'Muse AI' | 'Manual Upload';
  fileSizeBytes: number;
  createdAt: string;
  expiresAt: string | null;
  reason: string;
  publishedPlatforms: string[];
}

export interface StorageCleanupPreview {
  candidates: StorageCleanupCandidate[];
  totalCount: number;
  totalBytes: number;
  protectedCount: number;
}

export interface StorageReconciliationReport {
  ranAt: string;
  storageProvider: 'r2' | 'local_preview';
  prefix: string;
  pagesScanned: number;
  truncated: boolean;
  totals: {
    dbActiveRecords: number;
    storageObjects: number;
    missingR2Objects: number;
    orphanedR2Objects: number;
    incompleteUploads: number;
    expiredPendingUploads: number;
    incorrectFileSizes: number;
    duplicateRecordGroups: number;
    deletedDbWithRemainingR2Objects?: number;
    failedDeletions?: number;
    missingThumbnails?: number;
  };
  missingR2Objects: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    objectKey: string;
    fileSizeBytes: number;
    sourceType: string;
    createdAt: string;
    pendingSupabaseDelete?: boolean;
  }>;
  orphanedR2Objects: Array<{
    objectKey: string;
    sizeBytes: number;
    lastModified: string | null;
    isThumbnail: boolean;
  }>;
  incompleteUploads: Array<{
    mediaAssetId: string;
    originalFilename: string;
    objectKey: string;
    createdAt: string;
    objectExistsInStorage: boolean;
    storageSizeBytes: number | null;
  }>;
  expiredPendingUploads: Array<{
    mediaAssetId: string;
    originalFilename: string;
    objectKey: string;
    createdAt: string;
    ageHours: number;
  }>;
  incorrectFileSizes: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    dbSizeBytes: number;
    storageSizeBytes: number;
  }>;
  duplicateRecordGroups: Array<{
    sha256Hash: string;
    count: number;
    items: Array<{
      mediaAssetId: string;
      title: string;
      originalFilename: string;
      fileSizeBytes: number;
      createdAt: string;
    }>;
  }>;
  deletedDbWithRemainingR2Objects?: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    objectKey: string;
    storageSizeBytes: number;
    deletedAt: string | null;
  }>;
  failedDeletions?: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    objectKey: string;
    pendingSupabaseDelete: boolean;
    lastDeleteError: string | null;
    updatedAt: string;
  }>;
  missingThumbnails?: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    thumbnailObjectKey: string;
  }>;
  appliedActions: string[];
  failedActions?: string[];
}

// ============================================================================
// PHASE 4: CONTENT PRODUCTION & PUBLISHING CONTROL CENTER TYPES
// ============================================================================

export interface Phase4FeatureFlags {
  contentPipeline: boolean;
  interactiveContentCards: boolean;
  revisionWorkflow: boolean;
  batchPublishing: boolean;
  contentCalendar: boolean;
}

export type PipelineStage =
  | 'idea'
  | 'queued'
  | 'producing'
  | 'in_review'
  | 'revision_requested'
  | 'approved'
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'archived';

export type ReviewStatus = 'pending' | 'approved' | 'changes_requested';

export type BatchStatus =
  | 'draft'
  | 'in_review'
  | 'revision_requested'
  | 'approved'
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'partially_published'
  | 'failed'
  | 'cancelled';

export interface WorkspaceSectionSpec {
  key: string;
  label: string;
  type: 'url' | 'text' | 'textarea' | 'list' | 'checklist' | 'media_refs';
  placeholder?: string;
}

export interface AgentWorkspaceSchema {
  schemaKey: string;
  title: string;
  subtitle: string;
  sections: WorkspaceSectionSpec[];
}

export interface ContentProject {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  agent_id: string | null;
  agent_name: string | null;
  default_account_group_id: string | null;
  default_account_ids: string[];
  default_hashtags: string;
  status: 'active' | 'paused' | 'completed' | 'archived';
  is_auto_project: boolean;
  auto_project_key: string | null;
  workspace_type: string;
  production_metadata: Record<string, unknown>;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  stats: {
    totalItems: number;
    inReviewCount: number;
    approvedCount: number;
    scheduledCount: number;
    publishedCount: number;
    failedCount: number;
    batchCount: number;
  };
}

export interface MediaVersion {
  id: string;
  workspace_id: string;
  content_item_id: string;
  media_asset_id: string;
  version_number: number;
  is_current: boolean;
  change_summary: string;
  source_task_id: string | null;
  revision_id: string | null;
  created_by_type: 'agent' | 'super_admin' | 'system';
  created_by_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  media?: {
    id: string;
    title: string | null;
    original_filename: string;
    mime_type: string;
    file_size_bytes: number;
    duration_seconds: number | null;
    width: number | null;
    height: number | null;
    storage_status: string;
    thumbnail_object_key: string | null;
  } | null;
}

export interface ContentRevision {
  id: string;
  workspace_id: string;
  content_item_id: string;
  agent_id: string | null;
  source_version_number: number;
  target_version_number: number | null;
  source_media_asset_id: string | null;
  result_media_asset_id: string | null;
  task_id: string | null;
  instructions: string;
  references: Array<{ label?: string; url?: string; note?: string }>;
  requested_by_type: 'super_admin' | 'telegram' | 'system';
  requested_by_id: string | null;
  status: 'requested' | 'queued' | 'in_progress' | 'completed' | 'accepted' | 'rejected' | 'cancelled' | 'failed';
  resolution_notes: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface AggregatedPublishSummary {
  status: 'Unpublished' | 'Draft' | 'Scheduled' | 'Publishing' | 'Published' | 'Partially Published' | 'Failed';
  totalTargets: number;
  publishedCount: number;
  failedCount: number;
  activeCount: number;
  scheduledCount: number;
  canRetryFailedOnly: boolean;
  targets: Array<{
    jobId: string;
    postId: string;
    accountId: string;
    accountName: string;
    platform: string;
    status: string;
    scheduledFor: string | null;
    publishedUrl: string | null;
    errorMessage: string | null;
  }>;
}

export interface PipelineContentItem {
  id: string;
  workspace_id: string;
  project_id: string | null;
  project_name: string | null;
  batch_id: string | null;
  batch_name: string | null;
  agent_id: string | null;
  agent_name: string | null;
  source_task_id: string | null;
  current_media_asset_id: string | null;
  current_version_number: number;
  title: string;
  caption: string;
  hashtags: string;
  platform_captions: Record<string, string>;
  target_account_ids: string[];
  privacy_status: string;
  pipeline_stage: PipelineStage;
  review_status: ReviewStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
  latest_approval_id: string | null;
  latest_approval_status: string | null;
  latest_post_id: string | null;
  scheduled_at: string | null;
  production_metadata: Record<string, unknown>;
  telegram_card_chat_id: string | null;
  telegram_card_message_id: number | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  media: {
    id: string;
    title: string | null;
    original_filename: string;
    mime_type: string;
    file_size_bytes: number;
    duration_seconds: number | null;
    width: number | null;
    height: number | null;
    storage_status: string;
    thumbnail_object_key: string | null;
  } | null;
  version_count: number;
  revision_count: number;
  publish_summary: AggregatedPublishSummary;
}

export interface ContentItemDetailResponse {
  item: PipelineContentItem;
  versions: MediaVersion[];
  revisions: ContentRevision[];
  workspaceSchema: AgentWorkspaceSchema;
}

export interface ContentBatch {
  id: string;
  workspace_id: string;
  project_id: string | null;
  project_name: string | null;
  agent_id: string | null;
  agent_name: string | null;
  name: string;
  description: string;
  status: BatchStatus;
  default_account_group_id: string | null;
  target_account_ids: string[];
  schedule_mode: 'now' | 'scheduled' | 'interval' | 'draft';
  schedule_start_at: string | null;
  interval_minutes: number;
  approval_snapshot: Record<string, unknown>;
  metadata: Record<string, unknown>;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  stats: {
    totalItems: number;
    readyForReview: number;
    approvedItems: number;
    scheduledItems: number;
    publishedItems: number;
    partiallyPublishedItems: number;
    failedItems: number;
  };
}

export interface ScheduleConflict {
  accountId: string;
  accountName: string;
  platform: string;
  conflictingAt: string;
  conflictSource: 'publish_job' | 'content_item';
  referenceId: string;
  title: string;
  diffMinutes: number;
}

export interface BatchApprovalPreview {
  ok: true;
  batch: ContentBatch;
  items: Array<{
    contentItemId: string;
    title: string;
    versionNumber: number;
    mediaAssetId: string | null;
    caption: string;
    hashtags: string;
    accountIds: string[];
    accountNames: string[];
    scheduledAt: string | null;
    conflicts: ScheduleConflict[];
    reviewStatus: ReviewStatus;
    ready: boolean;
    blockingReason: string | null;
  }>;
  totalConflicts: number;
  readyCount: number;
}

export interface CalendarEvent {
  id: string;
  source: 'publish_job' | 'content_item';
  jobId: string | null;
  postId: string | null;
  contentItemId: string | null;
  mediaAssetId: string | null;
  title: string;
  caption: string;
  platform: string;
  accountId: string | null;
  accountName: string | null;
  agentId: string | null;
  agentName: string | null;
  projectId: string | null;
  projectName: string | null;
  batchId: string | null;
  batchName: string | null;
  status: string;
  scheduledAt: string;
  publishedUrl: string | null;
  errorMessage: string | null;
  hasConflict: boolean;
}

export interface SmartSlotSuggestion {
  scheduledAt: string;
  localLabel: string;
  reason: string;
  basis: 'queue_gap' | 'historical_publish_hour';
}

export interface ProductionMonitorSnapshot {
  generatedAt: string;
  kpis: {
    totalAgents: number;
    activeAgents: number;
    idleAgents: number;
    pausedAgents: number;
    disabledAgents: number;
    pendingTasks: number;
    runningTasks: number;
    completed24h: number;
    failed24h: number;
    apiRequests24h: number;
  };
  agents: Array<{
    id: string;
    name: string;
    slug: string;
    agentType: string;
    isEnabled: boolean;
    isPaused: boolean;
    pausedAt: string | null;
    pauseReason: string | null;
    connectivityStatus: 'online' | 'idle' | 'never_connected' | 'disabled';
    taskStatus: 'working' | 'queued' | 'paused' | 'idle';
    lastHeartbeatAt: string | null;
    lastActivityAt: string | null;
    capabilities: Record<string, unknown>;
    queueDepth: number;
    activeTask: {
      id: string;
      taskType: string;
      status: string;
      instruction: string;
      progressPct: number;
      progressMessage: string | null;
      startedAt: string | null;
      elapsedSeconds: number;
      leaseExpiresAt: string | null;
      leaseRemainingSeconds: number | null;
      claimedBy: string | null;
    } | null;
    stats: {
      completedTasks: number;
      failedTasks: number;
      apiRequests24h: number;
      reportedTokensTotal: number | null;
      reportedPromptTokens: number | null;
      reportedCompletionTokens: number | null;
      reportedModelName: string | null;
      hasReportedTokenUsage: boolean;
    };
  }>;
  recentTasks: Array<{
    id: string;
    agentId: string;
    agentName: string;
    taskType: string;
    source: string;
    status: string;
    instruction: string;
    progressPct: number;
    progressMessage: string | null;
    attemptCount: number;
    maxAttempts: number;
    claimedBy: string | null;
    leaseExpiresAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
    elapsedSeconds: number | null;
    errorCode: string | null;
    errorMessage: string | null;
    contentItemId: string | null;
    projectId: string | null;
    usageMetrics: Record<string, unknown> | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

