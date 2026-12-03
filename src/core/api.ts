import { apiBase, originOfUrl } from "./endpoints.js";
import {
  type ApiKeyCreated,
  type AuthResponse,
  type CapabilitiesResponse,
  type DeploymentResult,
  type IngestEndpointResponse,
  type LogSource,
  NanoApiError,
  type ParserRepository,
  type RepoSyncStatus,
  type RepositoryParser,
  type SearchResponse,
  type ServiceHealthResponse,
  type SetupStatus,
  type VectorNativeStatusResponse,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 20_000;

async function request<T>(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { ...rest, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new NanoApiError(`Request to ${url} timed out after ${timeoutMs}ms`);
    }
    throw new NanoApiError(
      `Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  if (!res.ok) {
    throw new NanoApiError(
      `${init.method ?? "GET"} ${url} failed: ${res.status} ${res.statusText}`,
      res.status,
      text,
    );
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new NanoApiError(`Unexpected non-JSON response from ${url}`, res.status, text);
  }
}

/** A thin client over the nano API for the onboarding flow. */
export class NanoClient {
  private apiKey?: string;
  /** Override for the search endpoint (split deployments serve it on a different host/port). */
  private readonly searchUrl: string;

  constructor(
    private readonly baseUrl: string,
    init: { apiKey?: string; searchUrl?: string } = {},
  ) {
    this.apiKey = init.apiKey;
    this.searchUrl = init.searchUrl ?? `${apiBase(baseUrl)}/search`;
  }

  setApiKey(key: string): void {
    this.apiKey = key;
  }

  private authHeaders(): Record<string, string> {
    if (!this.apiKey) return {};
    // The API accepts the key via X-API-Key (see api_key security scheme).
    return { "X-API-Key": this.apiKey };
  }

  /** Liveness + setup probe. Works on both the nginx-fronted and split-port layouts. */
  async setupStatus(): Promise<SetupStatus> {
    return request<SetupStatus>(`${apiBase(this.baseUrl)}/setup/status`, {
      timeoutMs: 8_000,
    });
  }

  /** Build edition, semver (e.g. `2.5.0-rc.1`), and capability flags. Public endpoint. */
  async capabilities(): Promise<CapabilitiesResponse> {
    return request<CapabilitiesResponse>(`${apiBase(this.baseUrl)}/capabilities`, {
      timeoutMs: 8_000,
    });
  }

  /** Control-plane health probe (tries `/health` then `/api/health`). */
  async apiHealth(): Promise<ServiceHealthResponse> {
    try {
      return await request<ServiceHealthResponse>(`${this.baseUrl}/health`, {
        timeoutMs: 8_000,
      });
    } catch {
      return request<ServiceHealthResponse>(`${apiBase(this.baseUrl)}/health`, {
        timeoutMs: 8_000,
      });
    }
  }

  /** Search service health probe (returns `nano_ocsf` segment/row stats on nano/spool). */
  async searchHealth(): Promise<ServiceHealthResponse> {
    const searchOrigin = originOfUrl(this.searchUrl);
    return request<ServiceHealthResponse>(`${searchOrigin}/health`, {
      timeoutMs: 8_000,
    });
  }

  /** Discover HTTP, HEC, and OTLP ingest endpoints from the control plane (`log_sources:view`). */
  async ingestEndpoint(): Promise<IngestEndpointResponse> {
    return request<IngestEndpointResponse>(`${apiBase(this.baseUrl)}/log-sources/ingest-endpoint`, {
      headers: this.authHeaders(),
      timeoutMs: 8_000,
    });
  }

  /**
   * Live Vector Native v2 mTLS (`:6000`) listener status and server CA metadata on nano/spool
   * (zero external Vector sidecar required). Requires `log_sources:view`.
   */
  async vectorNativeStatus(): Promise<VectorNativeStatusResponse> {
    return request<VectorNativeStatusResponse>(`${apiBase(this.baseUrl)}/vector-native/status`, {
      headers: this.authHeaders(),
      timeoutMs: 8_000,
    });
  }

  /** Exchange email + password for a JWT access token. */
  async login(email: string, password: string): Promise<AuthResponse> {
    return request<AuthResponse>(`${apiBase(this.baseUrl)}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  }

  /** Mint an API key with the given scopes, authenticated by a JWT access token. */
  async createApiKey(
    accessToken: string,
    name: string,
    permissions: string[],
  ): Promise<ApiKeyCreated> {
    return request<ApiKeyCreated>(`${apiBase(this.baseUrl)}/api-keys`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ name, permissions }),
    });
  }

  /** List deployed log sources (parsers) on the instance. */
  async listLogSources(): Promise<LogSource[]> {
    const res = await request<LogSource[] | { log_sources?: LogSource[]; sources?: LogSource[] }>(
      `${apiBase(this.baseUrl)}/log-sources`,
      { headers: this.authHeaders() },
    );
    return Array.isArray(res) ? res : (res.log_sources ?? res.sources ?? []);
  }

  /** List configured parser repositories (e.g. the official nano-rs/parsers). */
  async listParserRepositories(): Promise<ParserRepository[]> {
    const res = await request<ParserRepository[] | { repositories?: ParserRepository[] }>(
      `${apiBase(this.baseUrl)}/parser-repositories`,
      { headers: this.authHeaders() },
    );
    return Array.isArray(res) ? res : (res.repositories ?? []);
  }

  /**
   * Register a parser repository. Needs `parser_repositories:manage` — that's why it's a separate
   * opt-in step and not part of the normal onboarding flow.
   */
  async createParserRepository(repo: Record<string, unknown>): Promise<ParserRepository> {
    return request<ParserRepository>(`${apiBase(this.baseUrl)}/parser-repositories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.authHeaders() },
      body: JSON.stringify(repo),
    });
  }

  /** Kick off a repository sync. Returns immediately — the sync runs async server-side. */
  async syncParserRepository(repoId: string): Promise<void> {
    await request<unknown>(`${apiBase(this.baseUrl)}/parser-repositories/${repoId}/sync`, {
      method: "POST",
      headers: this.authHeaders(),
    });
  }

  /** Poll an in-flight sync. */
  async parserRepositorySyncStatus(repoId: string): Promise<RepoSyncStatus> {
    return request<RepoSyncStatus>(
      `${apiBase(this.baseUrl)}/parser-repositories/${repoId}/sync/status`,
      { headers: this.authHeaders() },
    );
  }

  /** List parsers available in a repository, optionally filtered by a search term. */
  async listRepositoryParsers(repoId: string, search?: string): Promise<RepositoryParser[]> {
    const q = search ? `?search=${encodeURIComponent(search)}` : "";
    const res = await request<RepositoryParser[] | { parsers?: RepositoryParser[] }>(
      `${apiBase(this.baseUrl)}/parser-repositories/${repoId}/parsers${q}`,
      { headers: this.authHeaders() },
    );
    return Array.isArray(res) ? res : (res.parsers ?? []);
  }

  /** Import a repository parser as a (draft) log source. Returns the new log source id. */
  async importParser(repoId: string, filePath: string): Promise<string> {
    // {path} is an axum catch-all: encode each segment (handles #/?/spaces) but keep the slashes.
    const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
    const res = await request<{ log_source_id: string }>(
      `${apiBase(this.baseUrl)}/parser-repositories/${repoId}/parsers/import/${encodedPath}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.authHeaders() },
        body: JSON.stringify({ import_type: "linked", ingestion_method: "routed" }),
      },
    );
    return res.log_source_id;
  }

  /** Deploy a log source to Vector. Returns the result — note the API returns 200 even on failure. */
  async deployLogSource(id: string): Promise<DeploymentResult> {
    return request<DeploymentResult>(`${apiBase(this.baseUrl)}/log-sources/${id}/deploy`, {
      method: "POST",
      headers: this.authHeaders(),
    });
  }

  /**
   * Publish a log source: validate its VRL, promote the working copy to a new ACTIVE version,
   * and deploy it. Importing a parser leaves it as a working copy — `deploy` alone pushes
   * whatever version is already active, which for a fresh import is nothing. Publishing is what
   * actually puts the parser in the pipeline.
   */
  async publishLogSource(id: string): Promise<DeploymentResult> {
    return request<DeploymentResult>(`${apiBase(this.baseUrl)}/log-sources/${id}/publish`, {
      method: "POST",
      headers: this.authHeaders(),
    });
  }

  /** Run a search. Used by the verify loop to confirm logs arrived. */
  async search(query: string, startIso: string, endIso: string, limit = 5): Promise<SearchResponse> {
    return request<SearchResponse>(this.searchUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...this.authHeaders(),
      },
      body: JSON.stringify({
        query,
        time_range: { start: startIso, end: endIso },
        limit,
        offset: 0,
        skip_histogram: true,
        skip_field_stats: true,
        async_mode: false,
      }),
    });
  }

  /**
   * Validate the current API key by issuing a cheap authenticated search.
   * - "ok": the key works and search is reachable.
   * - "unauthorized": the key was rejected (401/403).
   * - "error": couldn't tell (timeout, 5xx, unreachable) — don't claim the key is good or bad.
   */
  async validateApiKey(): Promise<"ok" | "unauthorized" | "error"> {
    if (!this.apiKey) return "unauthorized";
    const now = Date.now();
    const start = new Date(now - 60_000).toISOString();
    const end = new Date(now).toISOString();
    try {
      await this.search("*", start, end, 1);
      return "ok";
    } catch (err) {
      if (err instanceof NanoApiError && (err.status === 401 || err.status === 403)) {
        return "unauthorized";
      }
      return "error";
    }
  }
}
