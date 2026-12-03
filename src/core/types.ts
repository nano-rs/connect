/** A resolved connection to a nano instance, enough to call the API and ingest logs. */
export interface Connection {
  /** Base URL of the nano instance, no trailing slash (e.g. https://nano.example.com). */
  baseUrl: string;
  /** API key used for authenticated API calls (search, log-source lookup). */
  apiKey?: string;
  /** Vector ingest token (Authorization: Bearer ...) for POSTing logs. Separate from apiKey. */
  ingestToken?: string;
  /** Where this connection's values came from, for honest UX. */
  source: "flag" | "profile" | "env-file" | "prompt";
}

/** Response shape of POST /api/auth/login. */
export interface AuthResponse {
  user: {
    id: string;
    email: string;
    name: string;
    roles: string[];
    permissions: string[];
  };
  tokens: {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
  };
}

/** Response shape of POST /api/api-keys (201). The plaintext `key` is returned only once. */
export interface ApiKeyCreated {
  id: string;
  key: string;
  name: string;
  key_prefix: string;
  created_at: string;
}

/** Response shape of GET /api/setup/status. */
export interface SetupStatus {
  initialized: boolean;
  has_users: boolean;
}

/** Subset of POST /api/search response we care about for verification. */
export interface SearchResponse {
  results: Record<string, unknown>[];
  total_count: number;
  execution_time_ms: number;
}

/** A deployed log source (parser) on the instance. */
export interface LogSource {
  id: string;
  name: string;
  match_values?: string[] | null;
  deployed?: boolean;
  status?: string;
}

/** A configured parser repository (e.g. the official nano-rs/parsers). */
export interface ParserRepository {
  id: string;
  name: string;
  url?: string;
  enabled?: boolean;
  parser_count?: number;
  branch?: string;
  last_synced_at?: string | null;
  last_sync_status?: string | null;
  last_sync_error?: string | null;
}

/** Progress of an in-flight repository sync. */
export interface RepoSyncStatus {
  status?: string;
  parser_count?: number;
  error?: string | null;
  message?: string | null;
}

/**
 * A parser in a repository. The list endpoint returns these flat (not wrapped). `match_values` is
 * null in the list response — aliases live in `raw_content` (YAML) and are resolved at import.
 */
export interface RepositoryParser {
  id: string;
  name?: string;
  display_name?: string;
  match_values?: string[] | null;
  file_path: string;
  /** "parser" or "enrichment" — only "parser" should be offered for log onboarding. */
  kind?: string;
  is_imported?: boolean;
  linked_log_source_id?: string | null;
  /** The parser YAML; the only place alias match_values are available in the list response. */
  raw_content?: string;
}

/** Result of POST /api/log-sources/{id}/deploy (HTTP 200 even when success is false). */
export interface DeploymentResult {
  success: boolean;
  message?: string;
}

/** Response shape of GET /api/capabilities. */
export interface CapabilitiesResponse {
  edition: string;
  version: string;
  capabilities?: Record<string, boolean>;
}

/** Response shape of GET /api/log-sources/ingest-endpoint. */
export interface IngestEndpointResponse {
  base_url: string;
  hostname: string;
  scheme: string;
  nano_https_url: string;
  otlp_logs_url: string;
  otlp_traces_url: string;
  otlp_metrics_url: string;
  hec_url: string;
  hec_event_url: string;
  hec_health_url: string;
  configured: boolean;
  token_delivery: string;
}

/** Per-node status inside GET /api/vector-native/status. */
export interface VectorNativeNodeStatus {
  url: string;
  reachable: boolean;
  enabled: boolean;
  listen_addr?: string | null;
  client_ca_count: number;
  ui_client_ca_count: number;
  error?: string | null;
}

/** Response shape of GET /api/vector-native/status (nano/spool native :6000 mTLS listener). */
export interface VectorNativeStatusResponse {
  enabled: boolean;
  listen_addr?: string | null;
  server_ca_pem?: string | null;
  server_not_after?: string | null;
  client_ca_count: number;
  ui_client_ca_count: number;
  ingest_nodes_total: number;
  ingest_nodes_enabled: number;
  ingest_nodes_reachable: number;
  nodes: VectorNativeNodeStatus[];
}

/** Response shape of GET /health or GET /readyz on nano/spool ingest or search. */
export interface ServiceHealthResponse {
  status: string;
  ready?: boolean;
  ingestion_paused?: boolean;
  pause_reason?: string | null;
  disk_backpressured?: boolean;
  disk_emergency_paused?: boolean;
  wal_cap_exceeded?: boolean;
  parsers_loaded?: number;
  hot_reload_gen?: number;
  storage_unhealthy?: string | null;
  nano_ocsf?: {
    segments?: number;
    total_rows?: number;
    generation?: number;
    pressure?: string;
  };
}

/** A nano API error surfaced to the user. */
export class NanoApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "NanoApiError";
  }
}
