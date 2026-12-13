import { readFileSync } from "node:fs";
import { intro, log, outro } from "@clack/prompts";
import pc from "picocolors";
import { NanoClient } from "./core/api.js";
import { resolveSavedConnection } from "./core/connection.js";
import {
  isNanoSpoolVersion,
  NANO_SPOOL_INGEST_PORT,
  originOfUrl,
  parseSemver,
} from "./core/endpoints.js";
import { type IngestHealthReport, probeIngestHealth, probeOtlpEndpoints } from "./core/ingest.js";
import { unauthenticatedVectorWarning, validateHost, validatePort } from "./core/target.js";
import { probeNativeTls, probeTcpPort, probeVectorGrpcHealth } from "./core/tlsProbe.js";
import { type IngestEndpointResponse, NanoApiError } from "./core/types.js";
import { type NanoUplink, resolveMtls } from "./core/uplink.js";

/**
 * Probe a Vector-native v2 uplink (`:6000`) before generating anything, so a handshake that can
 * never succeed fails HERE — with instructions — instead of shipping a collector that buffers
 * silently forever. Works seamlessly against `nano/spool`'s built-in gRPC/mTLS front door (zero
 * external Vector sidecar required) as well as legacy managed listeners.
 */
export async function preflightNativeUplink(uplink: NanoUplink, baseUrl: string): Promise<void> {
  if (uplink.transport !== "native" || !uplink.tls.enabled) return;
  const where = `${uplink.target.host}:${uplink.target.port}`;

  if (uplink.mtlsSource) {
    const cert = readFileSync(uplink.mtlsSource.crt, "utf8");
    const key = readFileSync(uplink.mtlsSource.key, "utf8");
    const ca = uplink.tls.mtls?.caFile
      ? uplink.mtlsSource.ca
        ? readFileSync(uplink.mtlsSource.ca, "utf8")
        : uplink.mtlsSource.caPem
      : undefined;

    const grpc = await probeVectorGrpcHealth(uplink.target, {
      cert,
      key,
      ...(ca ? { ca } : {}),
      verifyServer: true,
    });
    if (grpc.status === "serving") {
      log.info(
        `${where} accepted your mTLS client certificate and answered Vector v2 HealthCheck: SERVING.`,
      );
      return;
    }
    if (grpc.status === "server-ca-mismatch") {
      log.warn(
        `${where} server certificate did not verify against your CA (${grpc.detail}). ` +
          `Check ca.crt / server-ca.crt matches this deployment's Vector Native listener.`,
      );
      return;
    }
    if (grpc.status === "client-cert-required") {
      log.warn(
        `${where} rejected the handshake even WITH your client certificate (${grpc.detail}). ` +
          `Check the bundle is active on THIS deployment (Settings → Vector mTLS or GET /api/vector-native/certs).`,
      );
      return;
    }
    // Fall back to TLS-only probe (covers non-gRPC / older listeners where HealthCheck isn't implemented).
    const probe = await probeNativeTls(uplink.target, {
      cert,
      key,
      ...(ca ? { ca } : {}),
      verifyServer: true,
    });
    if (probe.status === "ok") {
      log.info(`${where} accepted your mTLS client certificate.`);
    } else if (probe.status === "server-ca-mismatch") {
      log.warn(
        `${where} server certificate failed verification (${probe.detail}). Check ca.crt / server-ca.crt.`,
      );
    } else if (probe.status === "client-cert-required") {
      log.warn(
        `${where} rejected the handshake even WITH your client certificate (${probe.detail}). ` +
          `Check the bundle is from THIS deployment (Settings → Vector mTLS).`,
      );
    } else {
      log.warn(
        `Couldn't reach ${where} from this machine (${probe.detail}) — skipping the mTLS check. The collector may still reach it.`,
      );
    }
    return;
  }

  const probe = await probeNativeTls(uplink.target);
  if (probe.status === "client-cert-required") {
    throw new NanoApiError(
      `${where} rejected the TLS handshake (${probe.detail}) — this deployment requires an mTLS client ` +
        `certificate (mandatory on nano/spool's built-in :6000 listener), and a collector generated without ` +
        `one would buffer forever and never deliver. Mint/download a bundle (Settings → Vector mTLS or ` +
        `POST /api/vector-native/certs) and re-run with --mtls-dir <folder>, or use --transport http.`,
    );
  }
  if (probe.status === "unreachable") {
    log.warn(
      `Couldn't reach ${where} from this machine (${probe.detail}) — can't check whether it requires an ` +
        `mTLS client certificate. nano/spool's :6000 front door enforces mandatory mTLS: pass ` +
        `${pc.cyan("--mtls-dir <bundle-folder>")} or use ${pc.cyan("--transport http")}. Continuing.`,
    );
    return;
  }
  // Handshake succeeded with no client certificate — the port is genuinely open to anyone.
  const warning = unauthenticatedVectorWarning(baseUrl, uplink.target.host, uplink.target.port);
  if (warning) log.warn(warning);
}

export interface ResolveIngestHealthOptions {
  appUrl: string;
  serverVersion?: string;
  ingestUrl?: string;
  ingestBase?: string;
  discoveredEndpoint?: Pick<IngestEndpointResponse, "base_url" | "hec_url"> & { configured?: boolean };
  /** Override the default nano/spool direct ingest port (`18080`), primarily for tests. */
  spoolFallbackPort?: number;
}

export interface ResolvedIngestHealth {
  ingestOrigin: string;
  hecOrigin: string;
  health: IngestHealthReport;
  fellBackToSpoolPort: boolean;
}

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "::1" || h === "[::1]" || h === "0.0.0.0" || h.startsWith("127.");
}

/**
 * Resolve ingest & HEC origins and probe their health. When talking to a `nano/spool` version
 * (`>= 2.5.0-rc.1`) whose `/api/log-sources/ingest-endpoint` reports `base_url == app` with
 * `hec_port == 8088` while `base_url/readyz` does not return `nano/spool` JSON, probes
 * `<host>:18080/readyz` before failing so single-VM / default deployments work seamlessly while
 * keeping full ClickHouse backwards compatibility.
 */
export async function resolveAndProbeIngestHealth(
  opts: ResolveIngestHealthOptions,
): Promise<ResolvedIngestHealth> {
  const appOrigin = originOfUrl(opts.appUrl);
  const hasExplicitIngest = Boolean(opts.ingestUrl || opts.ingestBase);
  let ingestOrigin: string | undefined;
  let hecOrigin: string | undefined;

  if (opts.ingestUrl) {
    ingestOrigin = originOfUrl(opts.ingestUrl);
  } else if (opts.ingestBase) {
    ingestOrigin = originOfUrl(opts.ingestBase);
  }

  let epBaseOrigin: string | undefined;
  let epBasePort: string | undefined;
  let epHecPort: string | undefined;
  if (opts.discoveredEndpoint) {
    const baseUrl = new URL(opts.discoveredEndpoint.base_url);
    const hecUrl = new URL(opts.discoveredEndpoint.hec_url);
    epBaseOrigin = baseUrl.origin;
    epBasePort = baseUrl.port;
    epHecPort = hecUrl.port;
    if (!ingestOrigin) ingestOrigin = epBaseOrigin;
    hecOrigin = opts.ingestBase && epBasePort === epHecPort ? ingestOrigin : hecUrl.origin;
  }

  const appUrlObj = new URL(opts.appUrl);
  const formattedHost =
    appUrlObj.hostname.includes(":") && !appUrlObj.hostname.startsWith("[")
      ? `[${appUrlObj.hostname}]`
      : appUrlObj.hostname;
  const fallbackPort = opts.spoolFallbackPort ?? NANO_SPOOL_INGEST_PORT;
  const spoolFallback = `${appUrlObj.protocol}//${formattedHost}:${fallbackPort}`;

  if (!ingestOrigin) {
    ingestOrigin = isNanoSpoolVersion(opts.serverVersion) ? spoolFallback : appOrigin;
  }
  if (!hecOrigin) hecOrigin = ingestOrigin;

  let health = await probeIngestHealth(ingestOrigin, hecOrigin);
  let fellBackToSpoolPort = false;

  const sameAsApp =
    epBaseOrigin === appOrigin ||
    (opts.discoveredEndpoint?.configured === false &&
      epBaseOrigin !== undefined &&
      isLoopbackHost(new URL(epBaseOrigin).hostname) &&
      isLoopbackHost(appUrlObj.hostname) &&
      epBasePort === appUrlObj.port);

  if (
    !hasExplicitIngest &&
    isNanoSpoolVersion(opts.serverVersion) &&
    !health.isNanoSpool &&
    sameAsApp &&
    epHecPort === "8088" &&
    spoolFallback !== ingestOrigin
  ) {
    const fallbackHealth = await probeIngestHealth(spoolFallback, spoolFallback);
    if (fallbackHealth.isNanoSpool) {
      ingestOrigin = spoolFallback;
      hecOrigin = spoolFallback;
      health = fallbackHealth;
      fellBackToSpoolPort = true;
    }
  }

  return { ingestOrigin, hecOrigin, health, fellBackToSpoolPort };
}

/**
 * Discover the live HTTP `/ingest` URL from a nano instance (handling `nano/spool` dedicated
 * `:18080` / `NANO_INGEST_PUBLIC_BASE_URL` front doors where the UI/API port returns 404 on
 * `/ingest`). Returns `undefined` when discovery is unavailable so callers can fall back cleanly.
 */
export async function discoverHttpIngestUrl(
  client: NanoClient | undefined,
  appUrl: string,
): Promise<string | undefined> {
  if (!client) return undefined;
  let serverVersion: string | undefined;
  let discoveredEndpoint: { base_url: string; hec_url: string; configured?: boolean } | undefined;
  try {
    const caps = await client.capabilities();
    serverVersion = caps.version;
  } catch {
    /* optional */
  }
  try {
    const ep = await client.ingestEndpoint();
    if (ep?.base_url && ep?.hec_url) discoveredEndpoint = ep;
  } catch {
    /* optional */
  }
  if (!serverVersion && !discoveredEndpoint) return undefined;
  try {
    const resolved = await resolveAndProbeIngestHealth({
      appUrl,
      serverVersion,
      discoveredEndpoint,
    });
    if (resolved.ingestOrigin) {
      return `${resolved.ingestOrigin.replace(/\/+$/, "")}/ingest`;
    }
  } catch {
    /* fall back to static candidates */
  }
  return undefined;
}

export interface PreflightCommandOptions {
  url?: string;
  apiKey?: string;
  searchUrl?: string;
  ingestBase?: string;
  ingestUrl?: string;
  envFile?: string;
  transport?: string;
  mtlsDir?: string;
  vectorHost?: string;
  vectorPort?: string;
  syslogHost?: string;
  syslogPort?: string;
  source?: string;
  mode: "health" | "preflight";
}

/**
 * Live health and transport preflight checks against `nano/spool` (and ClickHouse backwards compat).
 * Never assumes ClickHouse or a server-side Vector sidecar.
 */
export async function runPreflightOrHealth(opts: PreflightCommandOptions): Promise<void> {
  const conn = resolveSavedConnection(opts);
  const client = new NanoClient(conn.baseUrl, { apiKey: conn.apiKey, searchUrl: conn.searchUrl });
  const title = opts.mode === "health" ? " nano connect · health " : " nano connect · preflight ";
  intro(pc.inverse(title));

  let failures = 0;

  // 1. Control-plane API + setup + version/edition
  try {
    const setup = await client.setupStatus();
    log.info(`API (${conn.baseUrl}): reachable, initialized=${setup.initialized}`);
    if (!setup.initialized) {
      log.warn("Instance has not completed initial setup yet.");
    }
  } catch (err) {
    failures++;
    log.error(`API (${conn.baseUrl}) unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }

  let serverVersion: string | undefined;
  let edition: string | undefined;
  try {
    const caps = await client.capabilities();
    edition = caps.edition;
    serverVersion = caps.version;
    const parsed = parseSemver(caps.version);
    const verLabel = parsed
      ? `${parsed.raw}${isNanoSpoolVersion(caps.version) ? " (nano/spool)" : ""}`
      : caps.version;
    log.info(`Capabilities: edition=${caps.edition}, version=${verLabel}`);
  } catch {
    log.info(pc.dim("Capabilities endpoint unavailable (older deployment or restricted access)."));
  }

  // 2. Discover ingest endpoints (HTTP, HEC, OTLP)
  let tokenDelivery: string | undefined;
  let discoveredEndpoint: IngestEndpointResponse | undefined;
  if (conn.apiKey) {
    try {
      discoveredEndpoint = await client.ingestEndpoint();
      tokenDelivery = discoveredEndpoint.token_delivery;
      log.info(
        `Ingest endpoint: base=${discoveredEndpoint.base_url}, hec=${discoveredEndpoint.hec_url}, token_delivery=${discoveredEndpoint.token_delivery}`,
      );
    } catch (err) {
      log.warn(
        `Could not read /api/log-sources/ingest-endpoint (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  }

  // 3. Ingest front-door health (/readyz, /health, /services/collector/health) with :18080 nano/spool fallback
  const resolved = await resolveAndProbeIngestHealth({
    appUrl: conn.baseUrl,
    serverVersion,
    ingestUrl: opts.ingestUrl,
    ingestBase: opts.ingestBase,
    discoveredEndpoint,
  });
  const { ingestOrigin, hecOrigin, health: ingestHealth } = resolved;
  if (resolved.fellBackToSpoolPort) {
    log.info(`Detected nano/spool direct ingest at ${ingestOrigin}.`);
  }
  if (ingestHealth.isNanoSpool) {
    const backend = `nano/spool (${ingestHealth.origin})`;
    if (ingestHealth.ready) {
      log.info(
        `Ingest ${backend}: ready (status=${ingestHealth.status}, parsers_loaded=${ingestHealth.parsersLoaded ?? "?"}, paused=${Boolean(ingestHealth.ingestionPaused)}, backpressure=${Boolean(ingestHealth.diskBackpressured)})`,
      );
    } else {
      failures++;
      log.error(
        `Ingest ${backend}: NOT ready (status=${ingestHealth.status}${ingestHealth.detail ? `, ${ingestHealth.detail}` : ""})`,
      );
    }
  } else if (ingestHealth.ready) {
    log.info(`Ingest (${ingestHealth.origin}): reachable (status=${ingestHealth.status})`);
  } else {
    failures++;
    log.error(
      `Ingest (${ingestHealth.origin}): unhealthy (${ingestHealth.status}${ingestHealth.detail ? `: ${ingestHealth.detail}` : ""})`,
    );
  }

  if (ingestHealth.hecHealthy === true) {
    log.info(`Splunk HEC (${hecOrigin}/services/collector/health): healthy (HTTP 200)`);
  } else if (opts.transport === "hec" || ingestHealth.isNanoSpool) {
    failures++;
    log.error(
      `Splunk HEC (${hecOrigin}/services/collector/health): unhealthy (HTTP ${ingestHealth.hecStatusCode ?? "unreachable"})`,
    );
  }

  // 4. OTLP/HTTP endpoint verification (/otlp/v1/{logs,traces,metrics})
  if (opts.transport === "otlp" || opts.mode === "health" || opts.mode === "preflight") {
    const otlp = await probeOtlpEndpoints(ingestOrigin);
    if (otlp.reachable) {
      log.info(
        `OTLP/HTTP (${ingestOrigin}/otlp/v1/*): mounted (logs=${otlp.logsStatus}, traces=${otlp.tracesStatus}, metrics=${otlp.metricsStatus})`,
      );
    } else if (opts.transport === "otlp") {
      failures++;
      log.error(
        `OTLP/HTTP (${ingestOrigin}/otlp/v1/*): unreachable or missing route (logs=${otlp.logsStatus ?? "err"}, traces=${otlp.tracesStatus ?? "err"}, metrics=${otlp.metricsStatus ?? "err"})`,
      );
    }
  }

  // 5. Search service health + OCSF 1.10.0 queryability
  try {
    const sh = await client.searchHealth();
    if (sh.nano_ocsf) {
      log.info(
        `Search (nano/spool): status=${sh.status}, segments=${sh.nano_ocsf.segments ?? "?"}, rows=${sh.nano_ocsf.total_rows ?? "?"}, pressure=${sh.nano_ocsf.pressure ?? "normal"}`,
      );
    } else {
      log.info(`Search health: status=${sh.status}`);
    }
  } catch {
    if (conn.apiKey) {
      const state = await client.validateApiKey();
      if (state === "ok") {
        log.info("Search API: reachable and authenticated.");
      } else {
        failures++;
        log.error(`Search API check failed (${state}).`);
      }
    }
  }

  // 6. Vector Native v2 mTLS (:6000) status & live gRPC/mTLS preflight
  let serverCaPem: string | undefined;
  let detectedPort = 6000;
  if (conn.apiKey) {
    try {
      const vn = await client.vectorNativeStatus();
      if (vn.server_ca_pem) serverCaPem = vn.server_ca_pem;
      if (vn.listen_addr) {
        const m = /:(\d+)$/.exec(vn.listen_addr);
        if (m) detectedPort = Number(m[1]);
      }
      log.info(
        `Vector Native v2 mTLS: enabled=${vn.enabled}, listen=${vn.listen_addr ?? "unset"}, nodes=${vn.ingest_nodes_enabled}/${vn.ingest_nodes_total}, client_cas=${vn.client_ca_count}${vn.server_not_after ? `, server_cert_expires=${vn.server_not_after}` : ""}`,
      );
      if (opts.transport === "native" && !vn.enabled) {
        failures++;
        log.error("Vector Native v2 mTLS listener is disabled on this nano/spool instance.");
      }
    } catch {
      if (opts.transport === "native") {
        log.warn("GET /api/vector-native/status unavailable (legacy deployment or missing log_sources:view).");
      }
    }
  }

  if (opts.transport === "native" || opts.mtlsDir || opts.vectorHost || opts.vectorPort) {
    if (opts.vectorHost) validateHost(opts.vectorHost, "--vector-host");
    const host = opts.vectorHost ?? new URL(ingestOrigin).hostname;
    const port = validatePort(Number(opts.vectorPort ?? detectedPort), "--vector-port");
    const target = { host, port };

    // 6a. Confirm mandatory mTLS enforcement (anonymous client must be rejected)
    const anon = await probeNativeTls(target);
    if (anon.status === "client-cert-required") {
      log.info(`Vector Native ${host}:${port}: mandatory mTLS enforced (rejected anonymous client: ${anon.detail}).`);
    } else if (anon.status === "ok") {
      log.warn(`Vector Native ${host}:${port}: accepted anonymous TLS connection without client certificate.`);
    } else {
      failures++;
      log.error(`Vector Native ${host}:${port}: unreachable (${anon.detail}).`);
    }

    // 6b. If --mtls-dir is supplied, validate certs and verify live mTLS + gRPC HealthCheck
    if (opts.mtlsDir) {
      const mtls = resolveMtls(opts.mtlsDir, host, serverCaPem);
      if (!mtls) {
        failures++;
        log.error(`No mTLS bundle found in ${opts.mtlsDir}.`);
      } else {
        const cert = readFileSync(mtls.source.crt, "utf8");
        const key = readFileSync(mtls.source.key, "utf8");
        const ca = mtls.config.caFile
          ? mtls.source.ca
            ? readFileSync(mtls.source.ca, "utf8")
            : mtls.source.caPem
          : undefined;
        const grpc = await probeVectorGrpcHealth(target, {
          cert,
          key,
          ...(ca ? { ca } : {}),
          verifyServer: true,
        });
        if (grpc.status === "serving") {
          log.info(`Vector Native ${host}:${port}: mTLS + gRPC HealthCheck SERVING (grpc-status=0).`);
        } else {
          failures++;
          log.error(`Vector Native ${host}:${port}: mTLS HealthCheck failed (${grpc.status}: ${grpc.detail}).`);
        }
      }
    } else if (opts.transport === "native") {
      failures++;
      log.error("Pass --mtls-dir <dir> with client.crt, client.key, and ca.crt/server-ca.crt for --transport native.");
    }
  }

  // 7. Native Syslog (:15514 / :514) reachability check when requested
  if (opts.transport === "syslog" || opts.syslogPort || opts.syslogHost) {
    if (opts.syslogHost) validateHost(opts.syslogHost, "--syslog-host");
    const host = opts.syslogHost ?? new URL(ingestOrigin).hostname;
    const port = validatePort(Number(opts.syslogPort ?? 514), "--syslog-port");
    const tcp = await probeTcpPort({ host, port });
    if (tcp.ok) {
      log.info(`Native Syslog TCP ${host}:${port}: reachable.`);
    } else {
      failures++;
      log.error(`Native Syslog TCP ${host}:${port}: unreachable (${tcp.detail ?? "connection failed"}).`);
    }
  }

  // 8. Optional OCSF 1.10.0 source verification check
  if (opts.source && conn.apiKey) {
    const now = Date.now();
    const start = new Date(now - 15 * 60_000).toISOString();
    const end = new Date(now + 60_000).toISOString();
    try {
      const res = await client.search(`metadata.log_source="${opts.source}"`, start, end, 5);
      log.info(`OCSF search check (metadata.log_source="${opts.source}"): ${res.results.length} recent sample(s).`);
    } catch (err) {
      failures++;
      log.error(`OCSF search check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (tokenDelivery === "none") {
    log.warn("Token delivery is 'none' — per-source ingest tokens cannot be issued on this deployment.");
  }

  if (failures > 0) {
    outro(pc.red(`${opts.mode === "health" ? "Health" : "Preflight"} failed (${failures} issue${failures === 1 ? "" : "s"}).`));
    throw new NanoApiError(`${opts.mode} check failed with ${failures} error(s).`);
  }
  const summary = edition ? ` (${edition}${serverVersion ? ` ${serverVersion}` : ""})` : "";
  outro(pc.green(`${opts.mode === "health" ? "Health" : "Preflight"} passed${summary}.`));
}
