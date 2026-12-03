import { hecEndpoints, ingestHealthUrls, otlpEndpoints } from "./endpoints.js";
import { NanoApiError, type ServiceHealthResponse } from "./types.js";

export interface TestEventResult {
  marker: string;
  /** Which candidate endpoint actually accepted the event. */
  endpoint: string;
}

export interface IngestHealthReport {
  origin: string;
  /** True when `/readyz` or `/health` confirms a `nano/spool` ingest front door. */
  isNanoSpool: boolean;
  ready: boolean;
  status: string;
  parsersLoaded?: number;
  ingestionPaused?: boolean;
  diskBackpressured?: boolean;
  hecHealthy?: boolean;
  hecStatusCode?: number;
  detail?: string;
}

export interface OtlpProbeReport {
  logsStatus?: number;
  tracesStatus?: number;
  metricsStatus?: number;
  /** True when all three `/otlp/v1/{logs,traces,metrics}` routes respond (e.g., 401/403/200, not 404/network error). */
  reachable: boolean;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 8_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, redirect: "manual", signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function postEvent(endpoint: string, ingestToken: string, sourceType: string, body: string): Promise<Response> {
  return fetchWithTimeout(
    endpoint,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ingestToken}`,
        "X-Source-Type": sourceType,
      },
      body,
    },
    12_000,
  );
}

/**
 * Probe a nano/spool (or ClickHouse/HEC) ingest front door via `/readyz`, `/health`, and
 * `/services/collector/health`. Works against direct `:18080`, edge HTTPS, or legacy `:8088` HEC.
 */
export async function probeIngestHealth(
  ingestOrigin: string,
  hecOrigin?: string,
): Promise<IngestHealthReport> {
  const urls = ingestHealthUrls(ingestOrigin);
  const hecHealthUrl = hecOrigin ? hecEndpoints(hecOrigin).health : urls.hecHealth;

  let isNanoSpool = false;
  let ready = false;
  let status = "unreachable";
  let parsersLoaded: number | undefined;
  let ingestionPaused: boolean | undefined;
  let diskBackpressured: boolean | undefined;
  let detail: string | undefined;

  // 1. Probe `/readyz` (canonical nano/spool readiness endpoint)
  try {
    const res = await fetchWithTimeout(urls.readyz, { method: "GET" }, 6_000);
    if (res.status === 200 || res.status === 503) {
      const json = (await res.json().catch(() => undefined)) as ServiceHealthResponse | undefined;
      if (json && typeof json.status === "string" && typeof json.ready === "boolean") {
        isNanoSpool = true;
        ready = json.ready && res.status === 200;
        status = json.status;
        parsersLoaded = json.parsers_loaded;
        ingestionPaused = json.ingestion_paused;
        diskBackpressured = json.disk_backpressured;
        if (json.storage_unhealthy) detail = json.storage_unhealthy;
        else if (json.pause_reason) detail = json.pause_reason;
      }
    }
  } catch (err) {
    detail = err instanceof Error ? err.message : String(err);
  }

  // 2. Fall back to `/health` if `/readyz` wasn't definitive
  if (!isNanoSpool) {
    try {
      const res = await fetchWithTimeout(urls.health, { method: "GET" }, 6_000);
      if (res.status === 200 || res.status === 503) {
        const json = (await res.json().catch(() => undefined)) as ServiceHealthResponse | undefined;
        if (json && typeof json.status === "string") {
          isNanoSpool = typeof json.parsers_loaded === "number" || typeof json.ready === "boolean";
          ready = json.ready ?? res.status === 200;
          status = json.status;
          parsersLoaded = json.parsers_loaded;
          ingestionPaused = json.ingestion_paused;
          diskBackpressured = json.disk_backpressured;
        }
      }
    } catch {
      /* keep prior state */
    }
  }

  // 3. Probe Splunk HEC health (`/services/collector/health`)
  let hecHealthy: boolean | undefined;
  let hecStatusCode: number | undefined;
  try {
    const res = await fetchWithTimeout(hecHealthUrl, { method: "GET" }, 6_000);
    hecStatusCode = res.status;
    hecHealthy = res.status === 200;
    if (!isNanoSpool && hecHealthy && status === "unreachable") {
      status = "ok";
      ready = true;
    }
  } catch {
    hecHealthy = false;
  }

  return {
    origin: ingestOrigin.replace(/\/+$/, ""),
    isNanoSpool,
    ready,
    status,
    parsersLoaded,
    ingestionPaused,
    diskBackpressured,
    hecHealthy,
    hecStatusCode,
    detail,
  };
}

/**
 * Non-destructive reachability probe of `/otlp/v1/{logs,traces,metrics}`.
 * An authenticated endpoint returns HTTP 401/403 (or 400/200) rather than 404/network error,
 * proving the OTLP routes are mounted on the ingest front door without ingesting data.
 */
export async function probeOtlpEndpoints(ingestOrigin: string): Promise<OtlpProbeReport> {
  const eps = otlpEndpoints(ingestOrigin);
  const check = async (url: string): Promise<number | undefined> => {
    try {
      const res = await fetchWithTimeout(
        url,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
        5_000,
      );
      return res.status;
    } catch {
      return undefined;
    }
  };
  const [logsStatus, tracesStatus, metricsStatus] = await Promise.all([
    check(eps.logs),
    check(eps.traces),
    check(eps.metrics),
  ]);
  const mounted = (code: number | undefined): boolean =>
    code !== undefined && code !== 404 && code !== 502 && code !== 503 && code !== 504;
  return {
    logsStatus,
    tracesStatus,
    metricsStatus,
    reachable: mounted(logsStatus) && mounted(tracesStatus) && mounted(metricsStatus),
  };
}

/** POST a marked connectivity-test event via Splunk HEC (`POST /services/collector/event`). */
export async function sendHecTestEvent(
  hecOrigin: string,
  ingestToken: string,
  sourceType: string,
  channel?: string,
): Promise<TestEventResult> {
  const marker = `nano-connect-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const endpoint = hecEndpoints(hecOrigin).event;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Splunk ${ingestToken}`,
  };
  if (channel) headers["X-Splunk-Request-Channel"] = channel;

  const res = await fetchWithTimeout(
    endpoint,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        sourcetype: sourceType,
        event: `nano-connect connectivity test ${marker}`,
      }),
    },
    12_000,
  );
  if (res.ok) return { marker, endpoint };
  const detail = await res.text().catch(() => "");
  if (res.status === 401 || res.status === 403) {
    throw new NanoApiError(
      "HEC ingest token rejected (401/403). Check your per-source ingest token or NANO_INGEST_TOKEN.",
      res.status,
      detail,
    );
  }
  throw new NanoApiError(`HEC ingest rejected (HTTP ${res.status}) at ${endpoint}`, res.status, detail);
}

/**
 * POST a marked test event to the first ingest endpoint that accepts it. Probes the candidates in
 * order; a 2xx wins, a 401/403 means the endpoint is right but the token is wrong (surface it), and
 * anything else (redirect / 404 / unreachable) moves to the next candidate.
 */
export async function sendTestEvent(
  endpoints: string[],
  ingestToken: string,
  sourceType: string,
): Promise<TestEventResult> {
  const marker = `nano-connect-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const body = `${JSON.stringify({
    message: `nano-connect connectivity test ${marker}`,
    source_type: sourceType,
    nano_connect_test: true,
    nano_connect_marker: marker,
  })}\n`;

  const tried: string[] = [];
  for (const endpoint of endpoints) {
    tried.push(endpoint);
    let res: Response;
    try {
      res = await postEvent(endpoint, ingestToken, sourceType, body);
    } catch {
      continue; // unreachable / timeout — try the next candidate
    }
    if (res.ok) return { marker, endpoint };
    if (res.status === 401 || res.status === 403) {
      const detail = await res.text().catch(() => "");
      throw new NanoApiError(
        "Ingest token rejected (401/403). Check your per-source ingest token, NANO_INGEST_TOKEN, or VECTOR_AUTH_TOKEN.",
        res.status,
        detail,
      );
    }
    // 3xx/404/5xx — wrong endpoint shape; keep probing.
  }
  throw new NanoApiError(`No ingest endpoint accepted the event. Tried: ${tried.join(", ")}`);
}
