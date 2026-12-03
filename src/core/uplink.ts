import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { ingestCandidates } from "./endpoints.js";
import { NanoApiError } from "./types.js";
import { INGEST_TOKEN_ENV, type MtlsPaths, type SinkTls, type Target, type Transport } from "./vector.js";

/**
 * How a generated collector reaches nano.
 *
 * Two transports, both first-class:
 *   • `native` — Vector v2 gRPC/protobuf on :6000. On `nano/spool`, `:6000` is a built-in
 *     mandatory-mTLS gRPC front door (zero external Vector sidecar required). Acks + backpressure +
 *     disk buffer. Always TLS-wrapped.
 *   • `http`   — HTTP JSON/text to nano's `/ingest` (on `nano/spool` `:18080/ingest` or edge HTTPS
 *     `/ingest`). Authenticated with the ingest token, and works when :6000 isn't reachable.
 */
export interface NanoUplink {
  transport: Transport;
  /** native only — nano's Vector-native listener (`:6000`). */
  target: Target;
  /** http only — the resolved ingest endpoint. */
  ingestUrl: string;
  /** native only. */
  tls: SinkTls;
  /** http only — written to a 0600 .env beside the config, never inlined into vector.toml. */
  ingestToken?: string;
  /**
   * Where the operator's cert files live right now, so the generator can COPY them into the
   * artifact directory. We never reference the source location from the config: the realistic
   * --mtls-dir is a download folder, and mounting that into a container would expose everything
   * else in it.
   */
  mtlsSource?: { ca?: string; caPem?: string; crt: string; key: string };
  /** Where the bundle was found, so the CLI can say so (it may have been auto-detected). */
  mtlsDir?: string;
}

/**
 * Path the generated configs read certificates from. Fixed and absolute so ONE config works
 * both in the container (bind-mounted there by docker-compose) and on bare metal (the systemd
 * instructions copy the `tls/` folder to this path).
 */
export const MTLS_CONFIG_DIR = "/etc/vector/tls";

export interface UplinkInputs {
  transport?: string;
  /**
   * Where to look for the mTLS bundle. Defaults to the working directory — the console's
   * "Download bundle" or `nano/spool` Vector mTLS issuer saves `ca.crt` (or `server-ca.crt`),
   * `client.crt` (or `<sender>.crt`), and `client.key` (or `<sender>.key`).
   */
  mtlsDir?: string;
  /** Optional server CA PEM fetched live from `GET /api/vector-native/status` on nano/spool. */
  serverCaPem?: string;
  /** Explicit ingest endpoint, when the saved/probed one isn't right. */
  ingestUrl?: string;
}

export function parseTransport(raw: string | undefined, fallback: Transport = "native"): Transport {
  if (raw === undefined) return fallback;
  const t = raw.trim().toLowerCase();
  if (t === "native" || t === "http") return t;
  throw new NanoApiError(`Invalid --transport "${raw}" (expected: native | http).`);
}

/** Standard bundle filenames. */
const BUNDLE_FILES = { ca: "ca.crt", serverCa: "server-ca.crt", crt: "client.crt", key: "client.key" } as const;
const RESERVED_CERT_NAMES = new Set(["ca.crt", "server-ca.crt", "client-ca.crt", "server.crt"]);

/** Subject CN of a PEM certificate, e.g. "vector-client@org.nano.rs" or "edge-sender-1". */
function certCommonName(x509: X509Certificate): string | undefined {
  return /CN=([^\n,]+)/.exec(x509.subject)?.[1]?.trim();
}

/** True when a CA certificate is a nano/spool per-sender client CA, not a server CA. */
function isClientCaCert(x509: X509Certificate): boolean {
  const cn = certCommonName(x509) ?? "";
  return cn.startsWith("nano-vector-client-ca:") || x509.subject.includes("nano-vector-client-ca:");
}

/**
 * Validate client certificate and private key PEM contents: parseable, currently within validity
 * window (`notBefore <= now < notAfter`), and public keys match so mismatched pairs fail at
 * onboarding time instead of buffering forever.
 */
export function validateClientCertPair(crtPem: string, keyPem: string, label = "client.crt"): X509Certificate {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(crtPem);
  } catch (err) {
    throw new NanoApiError(
      `Invalid client certificate ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const now = Date.now();
  const notBefore = Date.parse(cert.validFrom);
  if (Number.isFinite(notBefore) && notBefore > now) {
    throw new NanoApiError(
      `Client certificate ${label} is not valid until ${cert.validFrom} (check host clock skew).`,
    );
  }
  const notAfter = Date.parse(cert.validTo);
  if (Number.isFinite(notAfter) && notAfter <= now) {
    throw new NanoApiError(
      `Client certificate ${label} expired on ${cert.validTo}. Renew or mint a new certificate before deploying.`,
    );
  }
  try {
    const privKey = createPrivateKey(keyPem);
    const derivedPub = createPublicKey(privKey).export({ type: "spki", format: "der" });
    const certPub = cert.publicKey.export({ type: "spki", format: "der" });
    if (!derivedPub.equals(certPub)) {
      throw new NanoApiError(
        `Client certificate ${label} and private key do not match. Ensure both files come from the same issuance.`,
      );
    }
  } catch (err) {
    if (err instanceof NanoApiError) throw err;
    throw new NanoApiError(
      `Invalid client private key for ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return cert;
}

/** Locate client cert/key files in `dir`: exact `client.crt`/`client.key`, else single `<sender>.crt`+`.key` pair. */
function findClientPair(dir: string): { crt?: string; key?: string } {
  const exactCrt = join(dir, BUNDLE_FILES.crt);
  const exactKey = join(dir, BUNDLE_FILES.key);
  if (existsSync(exactCrt) || existsSync(exactKey)) {
    return {
      crt: existsSync(exactCrt) ? exactCrt : undefined,
      key: existsSync(exactKey) ? exactKey : undefined,
    };
  }
  // Support `nano/spool` per-sender downloads (`<name>.crt` + `<name>.key`) when unambiguous.
  const entries = readdirSync(dir);
  const senderCrts = entries.filter((f) => f.endsWith(".crt") && !RESERVED_CERT_NAMES.has(f));
  if (senderCrts.length === 1) {
    const stem = senderCrts[0]!.slice(0, -4);
    const pairKey = join(dir, `${stem}.key`);
    if (existsSync(pairKey)) {
      return { crt: join(dir, senderCrts[0]!), key: pairKey };
    }
  }
  return {};
}

/**
 * Resolve the mTLS bundle from a directory — by default the one you're running in.
 *
 * Supports both:
 *   • `nano/spool` per-sender PKI bundles (`ca.crt` or `server-ca.crt` + `client.crt`/`client.key`
 *     or `<sender>.crt`/`<sender>.key`, plus optional live `serverCaPem` from `/api/vector-native/status`).
 *   • Legacy SaaS bundles (`ca.crt` + `client.crt` with `CN=…@<host>` + `client.key`, where the
 *     server presents a public Let's Encrypt cert so `ca_file` stays unset).
 */
export function resolveMtls(
  explicitDir: string | undefined,
  expectedHost?: string,
  serverCaPem?: string,
): { source: { ca?: string; caPem?: string; crt: string; key: string }; config: MtlsPaths; dir: string } | undefined {
  const dir = resolve(explicitDir ?? process.cwd());
  if (!existsSync(dir)) {
    throw new NanoApiError(`--mtls-dir "${dir}" does not exist.`);
  }
  const serverCaPath = join(dir, BUNDLE_FILES.serverCa);
  const caPath = join(dir, BUNDLE_FILES.ca);
  const hasServerCaFile = existsSync(serverCaPath);
  const hasCaFile = existsSync(caPath);
  const pair = findClientPair(dir);

  const hint =
    `Mint or download a Vector mTLS bundle from Settings → Vector mTLS (or POST /api/vector-native/certs), ` +
    `then place ${BUNDLE_FILES.crt}, ${BUNDLE_FILES.key}, and ${BUNDLE_FILES.ca} (or ${BUNDLE_FILES.serverCa}) in "${dir}".`;

  const hasAny = Boolean(hasServerCaFile || hasCaFile || pair.crt || pair.key);
  if (!hasAny) {
    if (explicitDir) throw new NanoApiError(`No mTLS bundle in "${dir}". ${hint}`);
    return undefined;
  }
  if (!pair.crt || !pair.key) {
    const missing: string[] = [];
    if (!pair.crt) missing.push(BUNDLE_FILES.crt);
    if (!pair.key) missing.push(BUNDLE_FILES.key);
    if (!hasServerCaFile && !hasCaFile && !serverCaPem) missing.push(BUNDLE_FILES.ca);
    throw new NanoApiError(`Incomplete mTLS bundle in "${dir}" — missing ${missing.join(", ")}. ${hint}`);
  }

  const crtPem = readFileSync(pair.crt, "utf8");
  const keyPem = readFileSync(pair.key, "utf8");
  const cert = validateClientCertPair(crtPem, keyPem, basename(pair.crt));
  const cn = certCommonName(cert);

  // Legacy SaaS bundles encode the tenant hostname in CN (`vector-client@org.nano.rs`); guard
  // against cross-tenant mixups there. nano/spool per-sender PKI certs carry the sender slug
  // (`CN=<sender_name>`, no `@`), so never reject those on host mismatch.
  const isLegacyTenantCert = Boolean(cn && cn.includes("@"));
  if (expectedHost && isLegacyTenantCert && cn && !cn.endsWith(`@${expectedHost}`)) {
    throw new NanoApiError(
      `The mTLS bundle in "${dir}" belongs to a different deployment: ${basename(pair.crt)} is ` +
        `"${cn}", but this collector ships to ${expectedHost}. Use that deployment's bundle.`,
    );
  }

  // Resolve server CA in strict priority:
  //   1. `server-ca.crt` (explicit server CA)
  //   2. Non-client-CA `ca.crt` (skip if subject matches `nano-vector-client-ca:` or legacy SaaS
  //      tenant bundle where the server presents a public Let's Encrypt cert)
  //   3. Live API `serverCaPem` (from `GET /api/vector-native/status`)
  //   4. None (verify against system CA bundle; `caFile` omitted and no `tls/ca.crt` written)
  // Never let a client-CA `ca.crt` shadow `serverCaPem` or be emitted as `tls/ca.crt`.
  let serverCaFile: string | undefined;
  let serverCaPemResolved: string | undefined;

  if (hasServerCaFile) {
    try {
      new X509Certificate(readFileSync(serverCaPath, "utf8"));
    } catch (err) {
      throw new NanoApiError(
        `Invalid CA certificate ${BUNDLE_FILES.serverCa}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    serverCaFile = serverCaPath;
  } else if (hasCaFile) {
    let caCert: X509Certificate;
    try {
      caCert = new X509Certificate(readFileSync(caPath, "utf8"));
    } catch (err) {
      throw new NanoApiError(
        `Invalid CA certificate ${BUNDLE_FILES.ca}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isClientCaCert(caCert) && !isLegacyTenantCert) {
      serverCaFile = caPath;
    }
  }

  if (!serverCaFile && serverCaPem) {
    try {
      new X509Certificate(serverCaPem);
    } catch (err) {
      throw new NanoApiError(
        `Invalid server CA certificate from API: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    serverCaPemResolved = serverCaPem;
  }

  const useCaFile = Boolean(serverCaFile || serverCaPemResolved);
  return {
    dir,
    source: {
      ...(serverCaFile ? { ca: serverCaFile } : {}),
      ...(serverCaPemResolved ? { caPem: serverCaPemResolved } : {}),
      crt: pair.crt,
      key: pair.key,
    },
    config: {
      ...(useCaFile ? { caFile: `${MTLS_CONFIG_DIR}/${BUNDLE_FILES.ca}` } : {}),
      crtFile: `${MTLS_CONFIG_DIR}/${BUNDLE_FILES.crt}`,
      keyFile: `${MTLS_CONFIG_DIR}/${BUNDLE_FILES.key}`,
    },
  };
}

export interface ResolveUplinkArgs {
  baseUrl: string;
  /** native target — already validated by the caller. */
  target: Target;
  opts: UplinkInputs;
  /** Saved ingest endpoint from the profile (the one `connect` proved), if any. */
  savedIngestUrl?: string;
  ingestToken?: string;
  /** Default transport when --transport isn't passed. */
  fallback?: Transport;
}

export function resolveUplink(args: ResolveUplinkArgs): NanoUplink {
  const transport = parseTransport(args.opts.transport, args.fallback ?? "native");
  // Client certificates only mean something on the native uplink. Resolving them for HTTP would
  // copy a private key into an artifact that never reads it — and auto-detection means a bundle
  // simply sitting in the working directory would trigger that.
  const mtls =
    transport === "native"
      ? resolveMtls(args.opts.mtlsDir, args.target.host, args.opts.serverCaPem)
      : undefined;
  if (transport === "http" && args.opts.mtlsDir) {
    throw new NanoApiError(
      "--mtls-dir applies to --transport native. The HTTP uplink authenticates with the ingest " +
        "token instead, so drop --mtls-dir (or switch to --transport native).",
    );
  }

  const ingestUrl =
    args.opts.ingestUrl ??
    args.savedIngestUrl ??
    ingestCandidates(args.baseUrl)[0] ??
    `${args.baseUrl}/ingest/`;

  if (transport === "http" && !args.ingestToken) {
    throw new NanoApiError(
      `--transport http needs an ingest token (NANO_INGEST_TOKEN, per-source nit_… token, or ${INGEST_TOKEN_ENV}). Run \`connect\` ` +
        `first so it's saved, or pass --ingest-token.`,
    );
  }

  return {
    transport,
    target: args.target,
    ingestUrl,
    // Every uplink to nano is TLS. There is no opt-out flag on purpose.
    tls: { enabled: true, mtls: mtls?.config },
    ingestToken: args.ingestToken,
    mtlsSource: mtls?.source,
    mtlsDir: mtls?.dir,
  };
}

/** The `.env` written beside an HTTP-transport config so the token stays out of vector.toml. */
export function buildIngestEnvFile(token: string): string {
  return `# Ingest token for nano — read by vector.toml as \${${INGEST_TOKEN_ENV}}.
# Keep this file 0600 and out of version control.
${INGEST_TOKEN_ENV}=${token}
`;
}

/** Extra docker-compose service lines an uplink needs (env file, cert mount). */
export function composeUplinkLines(uplink: NanoUplink): { env: string; volumes: string } {
  const env = uplink.transport === "http" ? "    env_file:\n      - ./.env\n" : "";
  // Mounts the copied bundle, never the operator's download folder.
  const volumes = uplink.tls.mtls ? `      - ./tls:${MTLS_CONFIG_DIR}:ro\n` : "";
  return { env, volumes };
}

/** The bundle files to write into the artifact dir, keyed by their path within it. */
export function mtlsArtifacts(uplink: NanoUplink): Record<string, string> {
  if (!uplink.mtlsSource) return {};
  const caContent = uplink.tls.mtls?.caFile
    ? uplink.mtlsSource.ca
      ? readFileSync(uplink.mtlsSource.ca, "utf8")
      : uplink.mtlsSource.caPem
    : undefined;
  return {
    ...(caContent ? { "tls/ca.crt": caContent } : {}),
    "tls/client.crt": readFileSync(uplink.mtlsSource.crt, "utf8"),
    "tls/client.key": readFileSync(uplink.mtlsSource.key, "utf8"),
  };
}

/** Bundle files that must land 0600 (the private key). */
export const MTLS_SECRET_FILES = ["tls/client.key"];
