import { intro, log, note, outro, spinner } from "@clack/prompts";
import pc from "picocolors";
import { NanoClient } from "./core/api.js";
import { writeArtifacts } from "./core/artifacts.js";
import { resolveSavedConnection } from "./core/connection.js";
import { selectSyslogSources } from "./selectSources.js";
import { buildIngestEnvFile, MTLS_SECRET_FILES, mtlsArtifacts, resolveUplink } from "./core/uplink.js";
import { validateHost, validatePort } from "./core/target.js";
import { discoverHttpIngestUrl, preflightNativeUplink } from "./preflight.js";
import {
  buildDockerCompose,
  buildReadme,
  buildSystemdUnit,
  buildVectorToml,
  COLLECTOR_CONTAINER,
  type SyslogPlan,
} from "./core/syslog.js";
import { DEFAULT_IMAGE } from "./core/vector.js";
import { maybeRunHere, type RunHereOutcome } from "./runHere.js";
import { reviewParsers } from "./reviewParsers.js";

export interface AddSourceOptions {
  url?: string;
  apiKey?: string;
  searchUrl?: string;
  envFile?: string;
  vectorHost?: string;
  vectorPort?: string;
  outDir?: string;
  /** native | http — how this collector reaches nano. */
  transport?: string;
  /** Directory with ca.crt/client.crt/client.key from the deployment's mTLS bundle. */
  mtlsDir?: string;
  /** Override the ingest endpoint for --transport http. */
  ingestUrl?: string;
  /** Ingest token for --transport http (otherwise from the saved connection). */
  ingestToken?: string;
  /** Comma-separated source_types to collect (lets non-interactive runs be precise). */
  sources?: string;
  /** Pull the image and start the collector here after generating. */
  run?: boolean;
  /** Auto-deploy available community parsers without prompting. */
  deployParsers?: boolean;
  nonInteractive?: boolean;
}

const DEFAULT_VECTOR_PORT = 6000;
const DEFAULT_BUFFER_BYTES = 536_870_912; // 512 MB

export async function runAddSource(opts: AddSourceOptions): Promise<void> {
  if (!process.stdin.isTTY) opts = { ...opts, nonInteractive: true };

  const conn = resolveSavedConnection(opts);

  intro(pc.inverse(" nano connect · add syslog source "));

  // Which devices to enable now (the rest ship commented-out for later). The catalog is built
  // from the instance's parser registry, so an imported source_type is selectable by name.
  const client = conn.apiKey
    ? new NanoClient(conn.baseUrl, { apiKey: conn.apiKey, searchUrl: conn.searchUrl })
    : undefined;
  const { catalog, selected, ctx } = await selectSyslogSources({
    sources: opts.sources,
    nonInteractive: opts.nonInteractive,
    client,
    defaultWhenNonInteractive: "curated",
    promptMessage: "Which devices will send syslog? (the rest ship commented-out to enable later)",
  });

  // Fetch server CA PEM from nano/spool when using native mTLS, so private server CAs work out of the box.
  let serverCaPem: string | undefined;
  let detectedVectorPort = DEFAULT_VECTOR_PORT;
  if (client && (opts.transport ?? "native").toLowerCase() === "native") {
    try {
      const vn = await client.vectorNativeStatus();
      if (vn.server_ca_pem) serverCaPem = vn.server_ca_pem;
      const m = vn.listen_addr ? /:(\d+)$/.exec(vn.listen_addr) : null;
      if (m) detectedVectorPort = Number(m[1]);
    } catch {
      /* optional: older deployments or keys without log_sources:view */
    }
  }

  // nano's Vector-native target. URL-derived hostname is already sanitized; a raw --vector-host
  // is interpolated into the generated TOML, so validate it can't break out of the string.
  if (opts.vectorHost !== undefined) validateHost(opts.vectorHost, "--vector-host");
  const nanoHost = opts.vectorHost ?? new URL(conn.baseUrl).hostname;
  const nanoPort = validatePort(Number(opts.vectorPort ?? detectedVectorPort), "--vector-port");

  const discoveredIngestUrl =
    !opts.ingestUrl && !conn.ingestUrl && (opts.transport ?? "native").toLowerCase() === "http"
      ? await discoverHttpIngestUrl(client, conn.baseUrl)
      : undefined;

  const uplink = resolveUplink({
    baseUrl: conn.baseUrl,
    target: { host: nanoHost, port: nanoPort },
    opts: { ...opts, serverCaPem },
    savedIngestUrl: conn.ingestUrl ?? discoveredIngestUrl,
    ingestToken: opts.ingestToken ?? conn.ingestToken,
  });

  if (uplink.transport === "native") {
    log.info(
      `Transport: Vector-native + TLS → ${nanoHost}:${nanoPort}${
        uplink.tls.mtls ? ` (client certificate from ${uplink.mtlsDir})` : ""
      }. Use ${pc.cyan("--transport http")} for a token-authenticated uplink.`,
    );
    await preflightNativeUplink(uplink, conn.baseUrl);
  } else {
    log.info(`Transport: HTTPS → ${uplink.ingestUrl} (authenticated with your ingest token).`);
  }

  const plan: SyslogPlan = {
    catalog,
    selected,
    uplink,
    bufferBytes: DEFAULT_BUFFER_BYTES,
    image: DEFAULT_IMAGE,
  };

  const generatedAt = new Date().toISOString();
  const dir = opts.outDir ?? "./onboarding/syslog";
  const s = spinner();
  s.start("Generating collector config");
  const paths = writeArtifacts(
    dir,
    {
      "vector.toml": buildVectorToml(plan, generatedAt),
      "docker-compose.yml": buildDockerCompose(plan),
      "nano-collector.service": buildSystemdUnit(Boolean(uplink.tls.mtls)),
      "README.md": buildReadme(plan, generatedAt),
      // Keeps the ingest token out of vector.toml and out of the compose file.
      ...(uplink.transport === "http" && uplink.ingestToken
        ? { ".env": buildIngestEnvFile(uplink.ingestToken) }
        : {}),
      ...mtlsArtifacts(uplink),
    },
    { secretFiles: [".env", ...MTLS_SECRET_FILES] },
  );
  s.stop(pc.green(`Wrote ${paths.length} files to ${dir}`));

  // Device-pointing table.
  if (selected.length > 0) {
    const table = selected
      .map((d) => `  ${d.label.padEnd(38)} → ${pc.cyan(`<collector-ip>:${d.port}/${d.mode}`)}  (source_type ${pc.dim(d.sourceType)})`)
      .join("\n");
    note(
      `Point each device's syslog at THIS collector's IP:\n\n${table}`,
      "Where to send logs",
    );
  } else {
    log.warn(
      `No devices enabled — every listener ships commented out. To enable one: uncomment its block in ${dir}/vector.toml AND its port (plus the \`ports:\` key) in docker-compose.yml, then \`docker compose up -d\`.`,
    );
  }

  // Tell them which source_types nano already parses / offer to deploy a community parser.
  if (client) {
    await reviewParsers(client, selected.map((d) => d.sourceType), {
      deployParsers: opts.deployParsers,
      nonInteractive: opts.nonInteractive,
      ctx,
    });
  }

  // Offer to pull the image and start it right here — with no listeners enabled there's nothing
  // to run yet, so skip the offer instead of starting a collector that listens on nothing.
  let outcome: RunHereOutcome = "not-started";
  if (selected.length > 0) {
    outcome = await maybeRunHere({ dir, container: COLLECTOR_CONTAINER, run: opts.run, nonInteractive: opts.nonInteractive });
  } else if (opts.run) {
    log.info("Ignoring --run — no listeners are enabled yet (see the warning above).");
  }

  const next =
    selected.length > 0
      ? [
          `• Point devices     (table above) at this machine's IP`,
          `• Confirm flow:      ${pc.cyan("npx @nano-rs/connect verify --source " + selected[0]!.sourceType)}`,
          `• (Re)start/stop:    ${pc.cyan("docker compose up -d")} / ${pc.cyan("down")} in ${dir}`,
        ]
      : [
          `• Enable a device:   uncomment it in ${dir}/vector.toml AND its port in docker-compose.yml`,
          `• Start:             ${pc.cyan("docker compose up -d")} in ${dir}`,
          `• Confirm flow:      ${pc.cyan("npx @nano-rs/connect verify --source <source_type>")}`,
        ];
  note(next.join("\n"), "Next");

  if (outcome === "start-failed") {
    outro(pc.yellow("Config written, but the collector didn't start — see the compose error above."));
  } else if (selected.length === 0) {
    outro(pc.yellow("Config written — enable a device (see Next) to start collecting."));
  } else {
    outro(pc.green("Collector ready."));
  }
}
