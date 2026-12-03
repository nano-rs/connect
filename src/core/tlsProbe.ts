import { connect as http2Connect } from "node:http2";
import { createConnection, isIP } from "node:net";
import { connect, type TLSSocket } from "node:tls";
import type { Target } from "./vector.js";

export type NativeTlsProbeResult =
  | { status: "ok"; alpn?: string; serverCertVerified?: boolean }
  | { status: "client-cert-required"; detail: string }
  | { status: "server-ca-mismatch"; detail: string }
  | { status: "unreachable"; detail: string };

export type VectorGrpcHealthResult =
  | { status: "serving"; grpcStatus: number; servingStatus: number }
  | { status: "not-serving"; grpcStatus: number; servingStatus?: number; detail: string }
  | { status: "client-cert-required"; detail: string }
  | { status: "server-ca-mismatch"; detail: string }
  | { status: "unreachable"; detail: string };

export interface NativeTlsProbeOptions {
  cert?: string;
  key?: string;
  /** Optional server CA PEM (for nano/spool private PKI on :6000). */
  ca?: string;
  /**
   * Verify the server certificate chain (`rejectUnauthorized`).
   * Always enforced (`true`) whenever client `cert`/`key` are provided (using `ca` if given,
   * otherwise the system CA bundle); defaults to `Boolean(ca)` for anonymous probes.
   */
  verifyServer?: boolean;
  /** Probe timeout in ms (defaults to 5000). */
  timeoutMs?: number;
}

const PROBE_TIMEOUT_MS = 5000;
/**
 * A TLS 1.3 server that wants a client certificate can abort AFTER the handshake looks complete
 * from our side (certificate_required arrives as a post-handshake alert), so a successful
 * handshake only counts once this grace window passes without an alert.
 */
const POST_HANDSHAKE_GRACE_MS = 700;

/** Empty 5-byte gRPC frame (`compressed=0`, `length=0`) for `vector.HealthCheckRequest {}`. */
const GRPC_EMPTY_FRAME = Buffer.from([0, 0, 0, 0, 0]);

function classifyTlsError(
  err: NodeJS.ErrnoException,
  verifyServer: boolean,
): { kind: "client-cert-required" | "server-ca-mismatch" | "unreachable"; detail: string } {
  const code = err.code ?? "";
  const raw = (err.message || String(err)).replace(/\s+/g, " ").trim();
  const detail = code.startsWith("ERR_SSL") ? (raw.split(":").pop()?.trim() ?? raw) : raw;
  if (
    verifyServer &&
    (code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
      code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" ||
      code === "UNABLE_TO_GET_ISSUER_CERT" ||
      code === "SELF_SIGNED_CERT_IN_CHAIN" ||
      code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
      code === "CERT_HAS_EXPIRED" ||
      code === "CERT_NOT_YET_VALID" ||
      code === "ERR_TLS_CERT_ALTNAME_INVALID" ||
      /unable to verify|unable to get local issuer|self[- ]signed|hostname\/ip does not match|certificate verify failed|not yet valid/i.test(
        raw,
      ))
  ) {
    return { kind: "server-ca-mismatch", detail };
  }
  if (
    code.startsWith("ERR_SSL") ||
    code === "ECONNRESET" ||
    /alert|handshake|certificate required|unknown ca|bad certificate|tlsv13/i.test(raw)
  ) {
    return { kind: "client-cert-required", detail };
  }
  return { kind: "unreachable", detail };
}

/**
 * Handshake a Vector-native TLS port (`:6000`) to learn whether the deployment enforces mTLS and
 * negotiates HTTP/2 (`h2`) for Vector v2 gRPC.
 *
 * Works against both `nano/spool`'s built-in Rustls mTLS front door (zero external Vector sidecar)
 * and legacy Vector-native listeners. Pass `cert` + `key` (and optionally `ca`) to verify the
 * operator's bundle.
 */
export function probeNativeTls(
  target: Target,
  clientCert?: NativeTlsProbeOptions,
): Promise<NativeTlsProbeResult> {
  const timeoutMs = clientCert?.timeoutMs ?? PROBE_TIMEOUT_MS;
  const hasClientAuth = Boolean(clientCert?.cert || clientCert?.key);
  const verifyServer = hasClientAuth ? true : (clientCert?.verifyServer ?? Boolean(clientCert?.ca));

  return new Promise((resolve) => {
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => done({ status: "unreachable", detail: "timed out" }), timeoutMs);
    function done(result: NativeTlsProbeResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      socket.destroy();
      resolve(result);
    }
    let socket: TLSSocket;
    try {
      socket = connect({
        host: target.host,
        port: target.port,
        // SNI is forbidden for IP literals (node throws on it).
        ...(isIP(target.host) === 0 ? { servername: target.host } : {}),
        ALPNProtocols: ["h2"],
        rejectUnauthorized: verifyServer,
        ...(clientCert?.ca ? { ca: clientCert.ca } : {}),
        ...(clientCert?.cert && clientCert?.key
          ? { cert: clientCert.cert, key: clientCert.key }
          : {}),
      });
    } catch (err) {
      clearTimeout(timer);
      resolve({ status: "unreachable", detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    socket.on("secureConnect", () => {
      const alpn = typeof socket.alpnProtocol === "string" ? socket.alpnProtocol : undefined;
      const verified = socket.authorized;
      grace = setTimeout(
        () => done({ status: "ok", alpn, serverCertVerified: verified }),
        POST_HANDSHAKE_GRACE_MS,
      );
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      const classified = classifyTlsError(err, verifyServer);
      if (classified.kind === "server-ca-mismatch") {
        done({ status: "server-ca-mismatch", detail: classified.detail });
      } else if (classified.kind === "client-cert-required") {
        done({ status: "client-cert-required", detail: classified.detail });
      } else {
        done({ status: "unreachable", detail: classified.detail });
      }
    });
    socket.on("close", () => done({ status: "unreachable", detail: "connection closed during handshake" }));
  });
}

/**
 * Decode a `vector.HealthCheckResponse` protobuf message (`field 1: varint status`, where `1 = SERVING`).
 * Strips the 5-byte gRPC length-prefixed frame header first.
 */
export function decodeGrpcHealthStatus(frame: Buffer): number | undefined {
  if (frame.length < 5) return undefined;
  const compressed = frame[0];
  if (compressed !== 0) return undefined;
  const msgLen = frame.readUInt32BE(1);
  if (frame.length < 5 + msgLen) return undefined;
  const payload = frame.subarray(5, 5 + msgLen);
  if (payload.length === 0) return 0; // proto3 default Unknown = 0
  let idx = 0;
  while (idx < payload.length) {
    const tag = payload[idx++]!;
    const fieldNum = tag >> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      // varint
      let value = 0;
      let shift = 0;
      while (idx < payload.length) {
        const b = payload[idx++]!;
        value |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      if (fieldNum === 1) return value;
    } else if (wireType === 2) {
      let len = 0;
      let shift = 0;
      while (idx < payload.length) {
        const b = payload[idx++]!;
        len |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      idx += len;
    } else {
      return undefined;
    }
  }
  return 0;
}

/**
 * Perform a full Vector v2 gRPC `POST /vector.Vector/HealthCheck` over mTLS HTTP/2 against
 * `nano/spool`'s built-in `:6000` front door (or any Vector v2 gRPC server).
 */
export function probeVectorGrpcHealth(
  target: Target,
  opts: NativeTlsProbeOptions,
): Promise<VectorGrpcHealthResult> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const hasClientAuth = Boolean(opts.cert || opts.key);
  const verifyServer = hasClientAuth ? true : (opts.verifyServer ?? Boolean(opts.ca));
  const hostForUrl = target.host.includes(":") && !target.host.startsWith("[")
    ? `[${target.host}]`
    : target.host;
  const authority = `https://${hostForUrl}:${target.port}`;

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => finish({ status: "unreachable", detail: "timed out" }), timeoutMs);

    let session: ReturnType<typeof http2Connect> | undefined;
    function finish(result: VectorGrpcHealthResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        session?.close();
        session?.destroy();
      } catch {
        /* ignore cleanup errors */
      }
      resolve(result);
    }

    try {
      session = http2Connect(authority, {
        ...(isIP(target.host) === 0 ? { servername: target.host } : {}),
        rejectUnauthorized: verifyServer,
        ...(opts.ca ? { ca: opts.ca } : {}),
        ...(opts.cert && opts.key ? { cert: opts.cert, key: opts.key } : {}),
      });
    } catch (err) {
      finish({ status: "unreachable", detail: err instanceof Error ? err.message : String(err) });
      return;
    }

    let connected = false;
    session.on("connect", () => {
      connected = true;
    });
    session.on("error", (err: NodeJS.ErrnoException) => {
      const classified = classifyTlsError(err, verifyServer);
      if (classified.kind === "server-ca-mismatch") {
        finish({ status: "server-ca-mismatch", detail: classified.detail });
      } else if (classified.kind === "client-cert-required") {
        finish({ status: "client-cert-required", detail: classified.detail });
      } else {
        finish({ status: "unreachable", detail: classified.detail });
      }
    });
    session.on("close", () => {
      if (!settled) {
        if (connected) {
          finish({ status: "client-cert-required", detail: "session closed immediately after TLS handshake (client cert rejected)" });
        } else {
          finish({ status: "unreachable", detail: "connection closed during handshake" });
        }
      }
    });

    const req = session.request({
      ":method": "POST",
      ":path": "/vector.Vector/HealthCheck",
      "content-type": "application/grpc",
      te: "trailers",
    });

    const chunks: Buffer[] = [];
    let gotResponse = false;
    let httpStatus = 0;
    let grpcStatusHeader: string | undefined;
    let grpcMessageHeader: string | undefined;

    req.on("response", (headers) => {
      gotResponse = true;
      httpStatus = Number(headers[":status"] ?? 0);
      if (headers["grpc-status"] !== undefined) {
        grpcStatusHeader = String(headers["grpc-status"]);
      }
      if (headers["grpc-message"] !== undefined) {
        grpcMessageHeader = String(headers["grpc-message"]);
      }
    });
    req.on("trailers", (headers) => {
      if (headers["grpc-status"] !== undefined) {
        grpcStatusHeader = String(headers["grpc-status"]);
      }
      if (headers["grpc-message"] !== undefined) {
        grpcMessageHeader = String(headers["grpc-message"]);
      }
    });
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", (err: NodeJS.ErrnoException) => {
      const classified = classifyTlsError(err, verifyServer);
      if (classified.kind === "server-ca-mismatch") {
        finish({ status: "server-ca-mismatch", detail: classified.detail });
      } else if (classified.kind === "client-cert-required") {
        finish({ status: "client-cert-required", detail: classified.detail });
      } else {
        finish({ status: "unreachable", detail: classified.detail });
      }
    });
    req.on("end", () => {
      if (!gotResponse) return; // wait for session error/close to report TLS rejection accurately
      const grpcStatus = grpcStatusHeader !== undefined ? Number(grpcStatusHeader) : (httpStatus === 200 ? 0 : -1);
      const body = Buffer.concat(chunks);
      const servingStatus = decodeGrpcHealthStatus(body);
      if (httpStatus === 200 && grpcStatus === 0 && servingStatus === 1) {
        finish({ status: "serving", grpcStatus, servingStatus });
      } else {
        finish({
          status: "not-serving",
          grpcStatus,
          servingStatus,
          detail: grpcMessageHeader ?? `HTTP ${httpStatus}, grpc-status=${grpcStatus}, serving=${servingStatus ?? "unknown"}`,
        });
      }
    });

    req.end(GRPC_EMPTY_FRAME);
  });
}

/** Check raw TCP reachability for native Syslog (`:15514` / `:514`) preflight/health checks. */
export function probeTcpPort(
  target: Target,
  timeoutMs = 3000,
): Promise<{ ok: boolean; detail?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const sock = createConnection({ host: target.host, port: target.port });
    const timer = setTimeout(() => finish({ ok: false, detail: "timed out" }), timeoutMs);
    function finish(res: { ok: boolean; detail?: string }): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(res);
    }
    sock.on("connect", () => finish({ ok: true }));
    sock.on("error", (err: NodeJS.ErrnoException) => finish({ ok: false, detail: err.message || err.code }));
  });
}
