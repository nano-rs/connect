/** Resolve the concrete URLs for a nano instance from its base URL. */

export function normalizeBaseUrl(raw: string): string {
  let input = raw.trim();
  if (!/^https?:\/\//i.test(input)) {
    // Default to https for anything without an explicit scheme.
    input = `https://${input}`;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`"${raw}" is not a valid URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`nano URL must be http or https, got "${url.protocol}".`);
  }
  // Reject embedded credentials — we send a Bearer token / API key to this host; userinfo in the
  // URL is both a leak vector and almost always a paste mistake.
  if (url.username || url.password) {
    throw new Error("nano URL must not contain credentials (user:pass@…).");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

/** True if this is plain http to a non-loopback host — sending secrets there is a risk. */
export function isInsecureRemote(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  const host = url.hostname;
  const loopback =
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host.endsWith(".localhost");
  return !loopback;
}

/** Authenticated/REST API base, e.g. https://nano.example.com/api */
export function apiBase(baseUrl: string): string {
  return `${baseUrl}/api`;
}

/** Parsed semantic version, including prereleases like `2.5.0-rc.1`. */
export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
  build?: string;
  raw: string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/** Parse a server version string (including prereleases such as `2.5.0-rc.1`). */
export function parseSemver(raw: string): ParsedSemver | undefined {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4],
    build: m[5],
    raw: raw.trim(),
  };
}

/** Compare two semver values according to SemVer 2.0.0 precedence (prerelease < release). */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const aParts = a.prerelease.split(".");
  const bParts = b.prerelease.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    if (ap === bp) continue;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) return Number(ap) - Number(bp);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ap < bp ? -1 : 1;
  }
  return 0;
}

/** True when a version string is `2.5.0-rc.1` or newer (the nano/spool release line). */
export function isNanoSpoolVersion(raw: string | undefined): boolean {
  if (!raw) return false;
  const parsed = parseSemver(raw);
  if (!parsed) return false;
  return compareSemver(parsed, { major: 2, minor: 5, patch: 0, prerelease: "0", raw: "2.5.0-0" }) >= 0;
}

/** Default nano/spool direct HTTP/HEC/OTLP ingest port. */
export const NANO_SPOOL_INGEST_PORT = 18080;
/** Default nano/spool native syslog port (container/local dev 15514, standard 514). */
export const NANO_SPOOL_SYSLOG_PORT = 514;
export const NANO_SPOOL_LOCAL_SYSLOG_PORT = 15514;

/**
 * Candidate HTTP ingest endpoints to try, in order. Real deployments differ:
 *   - unified edge / HTTPS: `/ingest/` or `/ingest` on the base domain
 *   - dedicated ingest frontend: a separate ingest host (`https://ingest-<sub>.<domain>`)
 *   - nano/spool direct front door (single-VM / local dev): `host:18080/ingest`
 *   - legacy ClickHouse open-core (Vector sidecar): `host:8080/`
 * An explicit override short-circuits the list; the spine probes the rest and uses the first that
 * accepts an event.
 */
export function ingestCandidates(baseUrl: string, explicit?: string): string[] {
  if (explicit) return [explicit];
  // The trailing slash matters: managed compose boxes serve `location /ingest/` and 301 the bare
  // path, and the spine treats any redirect as "wrong endpoint". Keep the bare path as a fallback
  // for proxies that only match `/ingest` exactly (nano/spool accepts both `/ingest` and `/ingest/`).
  const candidates = [`${baseUrl}/ingest/`, `${baseUrl}/ingest`];
  try {
    const u = new URL(baseUrl);
    const host = u.hostname;
    const isIp = /^\d+(\.\d+){3}$/.test(host) || host.includes(":");
    const labels = host.split(".");
    // Dedicated ingest host: acme.nano.rs -> ingest-acme.nano.rs (only for real subdomains).
    if (!isIp && labels.length >= 3) {
      const dedicated = host.replace(/^[^.]+/, (first) => `ingest-${first}`);
      candidates.push(`${u.protocol}//${dedicated}/ingest`, `${u.protocol}//${dedicated}`);
    }
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    // nano/spool direct ingest front door (:18080) — zero external Vector sidecar required.
    candidates.push(`${u.protocol}//${formattedHost}:${NANO_SPOOL_INGEST_PORT}/ingest`);
    // Legacy ClickHouse open-core direct Vector port (:8080).
    candidates.push(`${u.protocol}//${formattedHost}:8080/`);
  } catch {
    /* baseUrl already normalized; the /ingest candidates stand */
  }
  return candidates;
}

/** Extract `scheme://host[:port]` origin from any HTTP(S) URL. */
export function originOfUrl(raw: string): string {
  const u = new URL(raw);
  return u.origin;
}

/** Splunk HEC endpoints derived from an ingest/HEC origin (works on nano/spool :18080 and ClickHouse :8088). */
export function hecEndpoints(origin: string): { base: string; event: string; health: string } {
  const base = origin.replace(/\/+$/, "");
  return {
    base,
    event: `${base}/services/collector/event`,
    health: `${base}/services/collector/health`,
  };
}

/** OTLP/HTTP endpoints derived from an ingest origin (`nano/spool` :18080 or edge HTTPS). */
export function otlpEndpoints(origin: string): {
  base: string;
  logs: string;
  traces: string;
  metrics: string;
} {
  const clean = origin.replace(/\/+$/, "").replace(/\/otlp$/, "");
  return {
    base: `${clean}/otlp`,
    logs: `${clean}/otlp/v1/logs`,
    traces: `${clean}/otlp/v1/traces`,
    metrics: `${clean}/otlp/v1/metrics`,
  };
}

/** Health and readiness probe URLs for a nano/spool ingest front door. */
export function ingestHealthUrls(origin: string): {
  readyz: string;
  health: string;
  hecHealth: string;
} {
  const base = origin.replace(/\/+$/, "");
  return {
    readyz: `${base}/readyz`,
    health: `${base}/health`,
    hecHealth: `${base}/services/collector/health`,
  };
}
