import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createSecureServer } from "node:http2";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveAndProbeIngestHealth } from "../preflight.js";
import { writeArtifacts } from "./artifacts.js";
import {
  compareSemver,
  hecEndpoints,
  ingestCandidates,
  ingestHealthUrls,
  isNanoSpoolVersion,
  otlpEndpoints,
  parseSemver,
} from "./endpoints.js";
import { probeIngestHealth, probeOtlpEndpoints, sendHecTestEvent } from "./ingest.js";
import {
  decodeGrpcHealthStatus,
  probeNativeTls,
  probeTcpPort,
  probeVectorGrpcHealth,
} from "./tlsProbe.js";
import { MTLS_SECRET_FILES, mtlsArtifacts, resolveMtls, validateClientCertPair } from "./uplink.js";
import { vectorSink } from "./vector.js";

function generateTestPki(dir: string): {
  serverCaCrt: string;
  serverCrt: string;
  serverKey: string;
  clientCaCrt: string;
  clientCrt: string;
  clientKey: string;
  otherClientCrt: string;
  otherClientKey: string;
} {
  const run = (args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
  const extServer = join(dir, "server.ext");
  const extClient = join(dir, "client.ext");
  const extCa = join(dir, "ca.ext");
  writeFileSync(extCa, "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n");
  writeFileSync(
    extServer,
    "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n",
  );
  writeFileSync(extClient, "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n");

  const makeCa = (prefix: string, cn: string) => {
    const key = join(dir, `${prefix}.key`);
    const crt = join(dir, `${prefix}.crt`);
    run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key]);
    run([
      "req", "-x509", "-new", "-key", key, "-days", "2",
      "-subj", `/O=nano/CN=${cn}`,
      "-addext", "basicConstraints=critical,CA:TRUE",
      "-addext", "keyUsage=critical,keyCertSign,cRLSign",
      "-out", crt,
    ]);
    return { key, crt };
  };

  const sign = (prefix: string, subj: string, ca: { key: string; crt: string }, extFile: string, days = "2") => {
    const key = join(dir, `${prefix}.key`);
    const csr = join(dir, `${prefix}.csr`);
    const crt = join(dir, `${prefix}.crt`);
    const srl = join(dir, `${prefix}.srl`);
    run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key]);
    run(["req", "-new", "-key", key, "-subj", subj, "-out", csr]);
    run([
      "x509", "-req", "-in", csr, "-CA", ca.crt, "-CAkey", ca.key,
      "-CAcreateserial", "-CAserial", srl, "-days", days, "-extfile", extFile, "-out", crt,
    ]);
    return { key, crt };
  };

  const serverCa = makeCa("server-ca", "nano-spool-server-ca");
  const server = sign("server", "/CN=127.0.0.1", serverCa, extServer);
  const clientCa = makeCa("client-ca", "nano-vector-client-ca:edge-1");
  const client = sign("client", "/O=nano vector-native sender/CN=edge-1", clientCa, extClient);
  const otherCa = makeCa("other-ca", "nano-vector-client-ca:untrusted");
  const otherClient = sign("other-client", "/O=nano vector-native sender/CN=untrusted", otherCa, extClient);

  return {
    serverCaCrt: serverCa.crt,
    serverCrt: server.crt,
    serverKey: server.key,
    clientCaCrt: clientCa.crt,
    clientCrt: client.crt,
    clientKey: client.key,
    otherClientCrt: otherClient.crt,
    otherClientKey: otherClient.key,
  };
}

test("parseSemver & isNanoSpoolVersion handle 2.5.0-rc.1 and ClickHouse 2.0.x", () => {
  const rc = parseSemver("2.5.0-rc.1");
  assert.deepEqual(rc, { major: 2, minor: 5, patch: 0, prerelease: "rc.1", build: undefined, raw: "2.5.0-rc.1" });
  assert.equal(isNanoSpoolVersion("2.5.0-rc.1"), true);
  assert.equal(isNanoSpoolVersion("v2.5.0-rc.2"), true);
  assert.equal(isNanoSpoolVersion("2.5.0"), true);
  assert.equal(isNanoSpoolVersion("2.6.0"), true);
  assert.equal(isNanoSpoolVersion("2.0.38"), false);
  assert.equal(isNanoSpoolVersion("2.1.0"), false);
  assert.equal(isNanoSpoolVersion(undefined), false);
  assert.equal(parseSemver("not-a-version"), undefined);

  const ga = parseSemver("2.5.0")!;
  const rc2 = parseSemver("2.5.0-rc.2")!;
  assert.ok(compareSemver(rc!, rc2) < 0);
  assert.ok(compareSemver(rc2, ga) < 0);
});

test("ingestCandidates includes nano/spool :18080/ingest and keeps ClickHouse :8080/ fallback", () => {
  const cands = ingestCandidates("http://127.0.0.1:3000");
  assert.equal(cands[0], "http://127.0.0.1:3000/ingest/");
  assert.equal(cands[1], "http://127.0.0.1:3000/ingest");
  const idxSpool = cands.indexOf("http://127.0.0.1:18080/ingest");
  const idxLegacy = cands.indexOf("http://127.0.0.1:8080/");
  assert.ok(idxSpool > 0, "expected nano/spool :18080/ingest candidate");
  assert.ok(idxLegacy > idxSpool, "expected ClickHouse :8080/ fallback after :18080/ingest");

  assert.deepEqual(hecEndpoints("http://127.0.0.1:18080/"), {
    base: "http://127.0.0.1:18080",
    event: "http://127.0.0.1:18080/services/collector/event",
    health: "http://127.0.0.1:18080/services/collector/health",
  });
  assert.deepEqual(otlpEndpoints("http://127.0.0.1:18080"), {
    base: "http://127.0.0.1:18080/otlp",
    logs: "http://127.0.0.1:18080/otlp/v1/logs",
    traces: "http://127.0.0.1:18080/otlp/v1/traces",
    metrics: "http://127.0.0.1:18080/otlp/v1/metrics",
  });
  assert.deepEqual(ingestHealthUrls("http://127.0.0.1:18080/"), {
    readyz: "http://127.0.0.1:18080/readyz",
    health: "http://127.0.0.1:18080/health",
    hecHealth: "http://127.0.0.1:18080/services/collector/health",
  });
});

test("decodeGrpcHealthStatus parses SERVING (1) and NOT_SERVING (2)", () => {
  assert.equal(decodeGrpcHealthStatus(Buffer.from("00000000020801", "hex")), 1);
  assert.equal(decodeGrpcHealthStatus(Buffer.from("00000000020802", "hex")), 2);
  assert.equal(decodeGrpcHealthStatus(Buffer.from("0000000000", "hex")), 0);
  assert.equal(decodeGrpcHealthStatus(Buffer.from("0001", "hex")), undefined);
});

test("vectorSink emits version = \"2\" and ca_file when server CA is configured", () => {
  const toml = vectorSink({
    name: "nano_vector",
    inputs: ["cisco_asa_tag"],
    target: { host: "127.0.0.1", port: 6000 },
    acknowledgements: false,
    bufferBytes: 268_435_488,
    tls: {
      enabled: true,
      mtls: {
        caFile: "/etc/vector/tls/ca.crt",
        crtFile: "/etc/vector/tls/client.crt",
        keyFile: "/etc/vector/tls/client.key",
      },
    },
  });
  assert.match(toml, /version = "2"/);
  assert.match(toml, /ca_file = "\/etc\/vector\/tls\/ca\.crt"/);
  assert.match(toml, /crt_file = "\/etc\/vector\/tls\/client\.crt"/);
  assert.match(toml, /key_file = "\/etc\/vector\/tls\/client\.key"/);
});

test("resolveMtls supports nano/spool per-sender certs, server-ca.crt, and rejects mismatched keys", () => {
  const work = mkdtempSync(join(tmpdir(), "connect-mtls-unit-"));
  try {
    const pki = generateTestPki(work);
    // 1. nano/spool layout: server-ca.crt + client.crt (CN=edge-1, no @) + client.key
    const bundleDir = join(work, "bundle");
    mkdirSync(bundleDir);
    writeFileSync(join(bundleDir, "server-ca.crt"), readFileSync(pki.serverCaCrt));
    writeFileSync(join(bundleDir, "client.crt"), readFileSync(pki.clientCrt));
    writeFileSync(join(bundleDir, "client.key"), readFileSync(pki.clientKey));

    const resolved = resolveMtls(bundleDir, "127.0.0.1");
    assert.ok(resolved);
    assert.equal(resolved.config.caFile, "/etc/vector/tls/ca.crt");
    assert.equal(resolved.config.crtFile, "/etc/vector/tls/client.crt");
    assert.equal(resolved.config.keyFile, "/etc/vector/tls/client.key");

    const artifacts = mtlsArtifacts({
      transport: "native",
      target: { host: "127.0.0.1", port: 6000 },
      ingestUrl: "",
      tls: { enabled: true, mtls: resolved.config },
      mtlsSource: resolved.source,
    });
    assert.ok(artifacts["tls/ca.crt"]?.includes("BEGIN CERTIFICATE"));
    assert.ok(artifacts["tls/client.crt"]?.includes("BEGIN CERTIFICATE"));
    assert.ok(artifacts["tls/client.key"]?.includes("BEGIN"));

    // 2. Named sender pair (<sender>.crt + <sender>.key) + serverCaPem from API
    const namedDir = join(work, "named");
    mkdirSync(namedDir);
    writeFileSync(join(namedDir, "edge-1.crt"), readFileSync(pki.clientCrt));
    writeFileSync(join(namedDir, "edge-1.key"), readFileSync(pki.clientKey));
    const namedRes = resolveMtls(namedDir, "127.0.0.1", readFileSync(pki.serverCaCrt, "utf8"));
    assert.ok(namedRes);
    assert.equal(namedRes.config.caFile, "/etc/vector/tls/ca.crt");

    // 3. Mismatched cert & key must fail closed
    const badDir = join(work, "bad");
    mkdirSync(badDir);
    writeFileSync(join(badDir, "ca.crt"), readFileSync(pki.serverCaCrt));
    writeFileSync(join(badDir, "client.crt"), readFileSync(pki.clientCrt));
    writeFileSync(join(badDir, "client.key"), readFileSync(pki.otherClientKey));
    assert.throws(() => resolveMtls(badDir, "127.0.0.1"), /do not match/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("probeNativeTls & probeVectorGrpcHealth validate mandatory mTLS and SERVING on a mock :6000 server", async () => {
  const work = mkdtempSync(join(tmpdir(), "connect-h2-unit-"));
  const pki = generateTestPki(work);
  const server = createSecureServer({
    cert: readFileSync(pki.serverCrt),
    key: readFileSync(pki.serverKey),
    ca: readFileSync(pki.clientCaCrt),
    requestCert: true,
    rejectUnauthorized: true,
  });

  server.on("stream", (stream, headers) => {
    if (headers[":path"] === "/vector.Vector/HealthCheck") {
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => {
        stream.sendTrailers({ "grpc-status": "0" });
      });
      stream.end(Buffer.from("00000000020801", "hex"));
    } else {
      stream.respond({ ":status": 404 });
      stream.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    // Anonymous handshake must be classified as client-cert-required
    const anon = await probeNativeTls({ host: "127.0.0.1", port });
    assert.equal(anon.status, "client-cert-required");

    // Valid client cert + server CA answers SERVING
    const ok = await probeVectorGrpcHealth(
      { host: "127.0.0.1", port },
      {
        cert: readFileSync(pki.clientCrt, "utf8"),
        key: readFileSync(pki.clientKey, "utf8"),
        ca: readFileSync(pki.serverCaCrt, "utf8"),
        verifyServer: true,
      },
    );
    assert.equal(ok.status, "serving");
    assert.equal(ok.grpcStatus, 0);
    assert.equal(ok.servingStatus, 1);

    // Wrong server CA surfaces server-ca-mismatch
    const wrongCa = await probeVectorGrpcHealth(
      { host: "127.0.0.1", port },
      {
        cert: readFileSync(pki.clientCrt, "utf8"),
        key: readFileSync(pki.clientKey, "utf8"),
        ca: readFileSync(pki.clientCaCrt, "utf8"),
        verifyServer: true,
      },
    );
    assert.equal(wrongCa.status, "server-ca-mismatch");

    // Untrusted client cert surfaces client-cert-required
    const wrongClient = await probeVectorGrpcHealth(
      { host: "127.0.0.1", port },
      {
        cert: readFileSync(pki.otherClientCrt, "utf8"),
        key: readFileSync(pki.otherClientKey, "utf8"),
        ca: readFileSync(pki.serverCaCrt, "utf8"),
        verifyServer: true,
      },
    );
    assert.equal(wrongClient.status, "client-cert-required");

    // [P0-A4] Authenticated mTLS probe MUST NEVER use rejectUnauthorized: false:
    // omitting `ca` against a private-CA server verifies against system CAs and fails closed!
    const noCaGrpc = await probeVectorGrpcHealth(
      { host: "127.0.0.1", port },
      {
        cert: readFileSync(pki.clientCrt, "utf8"),
        key: readFileSync(pki.clientKey, "utf8"),
      },
    );
    assert.equal(noCaGrpc.status, "server-ca-mismatch");

    const forcedFalseGrpc = await probeVectorGrpcHealth(
      { host: "127.0.0.1", port },
      {
        cert: readFileSync(pki.clientCrt, "utf8"),
        key: readFileSync(pki.clientKey, "utf8"),
        verifyServer: false,
      },
    );
    assert.equal(forcedFalseGrpc.status, "server-ca-mismatch");

    const noCaTls = await probeNativeTls(
      { host: "127.0.0.1", port },
      {
        cert: readFileSync(pki.clientCrt, "utf8"),
        key: readFileSync(pki.clientKey, "utf8"),
      },
    );
    assert.equal(noCaTls.status, "server-ca-mismatch");

    const forcedFalseTls = await probeNativeTls(
      { host: "127.0.0.1", port },
      {
        cert: readFileSync(pki.clientCrt, "utf8"),
        key: readFileSync(pki.clientKey, "utf8"),
        verifyServer: false,
      },
    );
    assert.equal(forcedFalseTls.status, "server-ca-mismatch");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(work, { recursive: true, force: true });
  }
});

test("[P1-A6] resolveMtls server CA priority: never lets client-CA ca.crt shadow serverCaPem or leak into tls/ca.crt", () => {
  const work = mkdtempSync(join(tmpdir(), "connect-ca-prio-"));
  try {
    const pki = generateTestPki(work);
    const serverCaPem = readFileSync(pki.serverCaCrt, "utf8");
    const clientCaPem = readFileSync(pki.clientCaCrt, "utf8");

    // 1. Client-CA ca.crt (CN=nano-vector-client-ca:edge-1) + live serverCaPem -> picks serverCaPem
    const clientCaWithApi = join(work, "client-ca-with-api");
    mkdirSync(clientCaWithApi);
    writeFileSync(join(clientCaWithApi, "ca.crt"), clientCaPem);
    writeFileSync(join(clientCaWithApi, "client.crt"), readFileSync(pki.clientCrt));
    writeFileSync(join(clientCaWithApi, "client.key"), readFileSync(pki.clientKey));

    const resWithApi = resolveMtls(clientCaWithApi, "127.0.0.1", serverCaPem);
    assert.ok(resWithApi);
    assert.equal(resWithApi.config.caFile, "/etc/vector/tls/ca.crt");
    assert.equal(resWithApi.source.ca, undefined);
    assert.equal(resWithApi.source.caPem, serverCaPem);
    const artWithApi = mtlsArtifacts({
      transport: "native",
      target: { host: "127.0.0.1", port: 6000 },
      ingestUrl: "",
      tls: { enabled: true, mtls: resWithApi.config },
      mtlsSource: resWithApi.source,
    });
    assert.equal(artWithApi["tls/ca.crt"], serverCaPem);
    assert.notEqual(artWithApi["tls/ca.crt"], clientCaPem);

    // 2. Client-CA ca.crt WITHOUT serverCaPem -> caFile undefined, never writes client-CA as tls/ca.crt
    const resNoApi = resolveMtls(clientCaWithApi, "127.0.0.1");
    assert.ok(resNoApi);
    assert.equal(resNoApi.config.caFile, undefined);
    assert.equal(resNoApi.source.ca, undefined);
    assert.equal(resNoApi.source.caPem, undefined);
    const artNoApi = mtlsArtifacts({
      transport: "native",
      target: { host: "127.0.0.1", port: 6000 },
      ingestUrl: "",
      tls: { enabled: true, mtls: resNoApi.config },
      mtlsSource: resNoApi.source,
    });
    assert.equal(artNoApi["tls/ca.crt"], undefined);

    // 3. Priority: server-ca.crt > non-client-CA ca.crt > live serverCaPem
    const nonClientCaDir = join(work, "non-client-ca");
    mkdirSync(nonClientCaDir);
    writeFileSync(join(nonClientCaDir, "ca.crt"), serverCaPem);
    writeFileSync(join(nonClientCaDir, "client.crt"), readFileSync(pki.clientCrt));
    writeFileSync(join(nonClientCaDir, "client.key"), readFileSync(pki.clientKey));
    const resNonClientCa = resolveMtls(nonClientCaDir, "127.0.0.1", clientCaPem);
    assert.ok(resNonClientCa);
    assert.equal(resNonClientCa.source.ca, join(nonClientCaDir, "ca.crt"));
    assert.equal(resNonClientCa.source.caPem, undefined);

    // 4. Legacy SaaS bundle (CN=vector-client@org.nano.rs + client-CA ca.crt, no serverCaPem)
    //    -> caFile undefined, uses system CA, never writes client-CA as tls/ca.crt.
    const run = (args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
    const legacyDir = join(work, "legacy-saas");
    mkdirSync(legacyDir);
    const legCaKey = join(work, "leg-ca.key");
    const legCaCrt = join(legacyDir, "ca.crt");
    const legCliKey = join(legacyDir, "client.key");
    const legCliCsr = join(work, "leg-cli.csr");
    const legCliCrt = join(legacyDir, "client.crt");
    run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", legCaKey]);
    run(["req", "-x509", "-new", "-key", legCaKey, "-days", "2", "-subj", "/O=nano/CN=nano-saas-client-ca", "-out", legCaCrt]);
    run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", legCliKey]);
    run(["req", "-new", "-key", legCliKey, "-subj", "/CN=vector-client@org.nano.rs", "-out", legCliCsr]);
    run(["x509", "-req", "-in", legCliCsr, "-CA", legCaCrt, "-CAkey", legCaKey, "-CAcreateserial", "-CAserial", join(work, "leg.srl"), "-days", "2", "-out", legCliCrt]);

    const resLegacy = resolveMtls(legacyDir, "org.nano.rs");
    assert.ok(resLegacy);
    assert.equal(resLegacy.config.caFile, undefined);
    assert.equal(resLegacy.source.ca, undefined);
    assert.equal(resLegacy.source.caPem, undefined);
    const artLegacy = mtlsArtifacts({
      transport: "native",
      target: { host: "org.nano.rs", port: 6000 },
      ingestUrl: "",
      tls: { enabled: true, mtls: resLegacy.config },
      mtlsSource: resLegacy.source,
    });
    assert.equal(artLegacy["tls/ca.crt"], undefined);
    assert.throws(() => resolveMtls(legacyDir, "wrong.nano.rs"), /belongs to a different deployment/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("[P2-A5] writeArtifacts sets tls/ to 0700 and validateClientCertPair rejects notBefore in the future", () => {
  const work = mkdtempSync(join(tmpdir(), "connect-hygiene-"));
  try {
    const outDir = join(work, "out");
    const tlsDir = join(outDir, "tls");
    // Pre-create with loose mode to ensure writeArtifacts tightens existing directories too.
    mkdirSync(tlsDir, { recursive: true, mode: 0o755 });
    chmodSync(tlsDir, 0o755);

    writeArtifacts(
      outDir,
      {
        "vector.toml": "# test\n",
        "tls/client.crt": "cert",
        "tls/client.key": "secret-key",
      },
      { secretFiles: MTLS_SECRET_FILES },
    );
    assert.equal(statSync(tlsDir).mode & 0o777, 0o700);
    assert.equal(statSync(join(tlsDir, "client.key")).mode & 0o777, 0o600);

    // Future notBefore certificate (clock skew / not-yet-valid) must fail closed
    const run = (args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
    const futureKey = join(work, "future.key");
    const futureCrt = join(work, "future.crt");
    run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", futureKey]);
    run([
      "req", "-x509", "-new", "-key", futureKey,
      "-subj", "/CN=future-sender",
      "-not_before", "20990101000000Z",
      "-not_after", "20990102000000Z",
      "-out", futureCrt,
    ]);
    assert.throws(
      () => validateClientCertPair(readFileSync(futureCrt, "utf8"), readFileSync(futureKey, "utf8"), "future.crt"),
      /not valid until/i,
    );

    // Expired certificate must also fail closed
    const expiredKey = join(work, "expired.key");
    const expiredCrt = join(work, "expired.crt");
    run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", expiredKey]);
    run([
      "req", "-x509", "-new", "-key", expiredKey,
      "-subj", "/CN=expired-sender",
      "-not_before", "20200101000000Z",
      "-not_after", "20200102000000Z",
      "-out", expiredCrt,
    ]);
    assert.throws(
      () => validateClientCertPair(readFileSync(expiredCrt, "utf8"), readFileSync(expiredKey, "utf8"), "expired.crt"),
      /expired/i,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("[P0-A5] resolveAndProbeIngestHealth falls back to nano/spool :18080/readyz when ingest-endpoint advertises :8088", async () => {
  // Mock API server (e.g. :3000): /readyz is 404, /health returns plain {"status":"ok"} (not nano/spool JSON)
  const appServer = createHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Mock nano/spool direct ingest server (standing in for :18080)
  const spoolServer = createHttpServer((req, res) => {
    if (req.url === "/readyz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ready", ready: true, ingestion_paused: false, disk_backpressured: false, parsers_loaded: 69 }));
      return;
    }
    if (req.url === "/services/collector/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 17, text: "HEC is healthy" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await Promise.all([
    new Promise<void>((r) => appServer.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => spoolServer.listen(0, "127.0.0.1", () => r())),
  ]);
  const appPort = (appServer.address() as AddressInfo).port;
  const spoolPort = (spoolServer.address() as AddressInfo).port;
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const spoolOrigin = `http://127.0.0.1:${spoolPort}`;

  try {
    // 1. nano/spool 2.5.0-rc.1 with base_url == app and hec_port == 8088 -> falls back to spoolPort
    const res = await resolveAndProbeIngestHealth({
      appUrl: appOrigin,
      serverVersion: "2.5.0-rc.1",
      discoveredEndpoint: {
        base_url: appOrigin,
        hec_url: "http://127.0.0.1:8088",
        configured: false,
      },
      spoolFallbackPort: spoolPort,
    });
    assert.equal(res.fellBackToSpoolPort, true);
    assert.equal(res.ingestOrigin, spoolOrigin);
    assert.equal(res.hecOrigin, spoolOrigin);
    assert.equal(res.health.isNanoSpool, true);
    assert.equal(res.health.ready, true);
    assert.equal(res.health.hecHealthy, true);

    // 2. ClickHouse 2.0.38 with base_url == app and hec_port == 8088 -> NEVER falls back (full compat)
    const chRes = await resolveAndProbeIngestHealth({
      appUrl: appOrigin,
      serverVersion: "2.0.38",
      discoveredEndpoint: {
        base_url: appOrigin,
        hec_url: "http://127.0.0.1:8088",
        configured: false,
      },
      spoolFallbackPort: spoolPort,
    });
    assert.equal(chRes.fellBackToSpoolPort, false);
    assert.equal(chRes.ingestOrigin, appOrigin);
    assert.equal(chRes.hecOrigin, "http://127.0.0.1:8088");

    // 3. When base_url/readyz ALREADY returns nano/spool JSON (edge proxy), do NOT fall back
    const edgeRes = await resolveAndProbeIngestHealth({
      appUrl: spoolOrigin,
      serverVersion: "2.5.0-rc.1",
      discoveredEndpoint: {
        base_url: spoolOrigin,
        hec_url: "http://127.0.0.1:8088",
        configured: false,
      },
      spoolFallbackPort: appPort,
    });
    assert.equal(edgeRes.fellBackToSpoolPort, false);
    assert.equal(edgeRes.ingestOrigin, spoolOrigin);
    assert.equal(edgeRes.health.isNanoSpool, true);
  } finally {
    await Promise.all([
      new Promise<void>((r) => appServer.close(() => r())),
      new Promise<void>((r) => spoolServer.close(() => r())),
    ]);
  }
});

test("probeIngestHealth, probeOtlpEndpoints, sendHecTestEvent & probeTcpPort cover nano/spool and ClickHouse", async () => {
  // Mock nano/spool HTTP front door (:18080)
  const spoolServer = createHttpServer((req, res) => {
    if (req.url === "/readyz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ready", ready: true, ingestion_paused: false, disk_backpressured: false, parsers_loaded: 69 }));
      return;
    }
    if (req.url === "/services/collector/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 17, text: "HEC is healthy" }));
      return;
    }
    if (req.url === "/services/collector/event" && req.method === "POST") {
      if (req.headers.authorization === "Splunk test-hec-tok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "Success", code: 0 }));
      } else {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "Invalid token", code: 4 }));
      }
      return;
    }
    if (req.url?.startsWith("/otlp/v1/")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Mock legacy ClickHouse HEC-only endpoint (no /readyz or /health)
  const legacyServer = createHttpServer((req, res) => {
    if (req.url === "/services/collector/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "HEC is healthy", code: 17 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Mock native Syslog TCP port
  const syslogServer = createTcpServer((sock) => sock.end());

  await Promise.all([
    new Promise<void>((r) => spoolServer.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => legacyServer.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => syslogServer.listen(0, "127.0.0.1", () => r())),
  ]);

  const spoolPort = (spoolServer.address() as AddressInfo).port;
  const legacyPort = (legacyServer.address() as AddressInfo).port;
  const syslogPort = (syslogServer.address() as AddressInfo).port;
  const spoolOrigin = `http://127.0.0.1:${spoolPort}`;
  const legacyOrigin = `http://127.0.0.1:${legacyPort}`;

  try {
    const spoolHealth = await probeIngestHealth(spoolOrigin);
    assert.equal(spoolHealth.isNanoSpool, true);
    assert.equal(spoolHealth.ready, true);
    assert.equal(spoolHealth.parsersLoaded, 69);
    assert.equal(spoolHealth.hecHealthy, true);

    const legacyHealth = await probeIngestHealth(legacyOrigin);
    assert.equal(legacyHealth.isNanoSpool, false);
    assert.equal(legacyHealth.ready, true);
    assert.equal(legacyHealth.hecHealthy, true);

    const otlp = await probeOtlpEndpoints(spoolOrigin);
    assert.equal(otlp.reachable, true);
    assert.equal(otlp.logsStatus, 401);
    assert.equal(otlp.tracesStatus, 401);
    assert.equal(otlp.metricsStatus, 401);

    const hec = await sendHecTestEvent(spoolOrigin, "test-hec-tok", "cisco_asa");
    assert.equal(hec.endpoint, `${spoolOrigin}/services/collector/event`);
    assert.match(hec.marker, /^nano-connect-/);

    const tcpOk = await probeTcpPort({ host: "127.0.0.1", port: syslogPort });
    assert.equal(tcpOk.ok, true);
  } finally {
    await Promise.all([
      new Promise<void>((r) => spoolServer.close(() => r())),
      new Promise<void>((r) => legacyServer.close(() => r())),
      new Promise<void>((r) => syslogServer.close(() => r())),
    ]);
  }
});

test("discoverHttpIngestUrl resolves nano/spool ingest endpoint instead of UI/API port", async () => {
  const { discoverHttpIngestUrl } = await import("../preflight.js");
  const { NanoClient } = await import("./api.js");
  const spoolIngest = createHttpServer((req, res) => {
    if (req.url === "/readyz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ready", ready: true, parsers_loaded: 64 }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => spoolIngest.listen(0, "127.0.0.1", () => r()));
  const ingestPort = (spoolIngest.address() as AddressInfo).port;
  const ingestOrigin = `http://127.0.0.1:${ingestPort}`;

  const appServer = createHttpServer((req, res) => {
    if (req.url === "/api/capabilities") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ edition: "enterprise", version: "2.6.0", capabilities: {} }));
      return;
    }
    if (req.url === "/api/log-sources/ingest-endpoint") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ base_url: ingestOrigin, hec_url: ingestOrigin, configured: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => appServer.listen(0, "127.0.0.1", () => r()));
  const appPort = (appServer.address() as AddressInfo).port;
  const appOrigin = `http://127.0.0.1:${appPort}`;

  try {
    const client = new NanoClient(appOrigin, { apiKey: "test-key" });
    const discovered = await discoverHttpIngestUrl(client, appOrigin);
    assert.equal(discovered, `${ingestOrigin}/ingest`);
  } finally {
    await Promise.all([
      new Promise<void>((r) => spoolIngest.close(() => r())),
      new Promise<void>((r) => appServer.close(() => r())),
    ]);
  }
});
