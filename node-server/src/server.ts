/**
 * HTTP entry point (B1 + B2 stub).
 *
 * - `GET /health`            -> 200 liveness (B1 acceptance criterion)
 * - `POST|GET|DELETE /mcp`   -> MCP streamable-http transport (B2)
 *
 * Startup mirrors the Python `server.py` lifespan's graceful degradation: a
 * failing DB or Redis does not abort boot — services simply report unavailable.
 */

import { startEventLoopWatchdog } from "./eventLoopWatchdog.js";
import { dbTerminologyNames } from "./groundingTools.js";
import type { DbTerminologyNames } from "./grounding/terminologyDb.js";
import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { config, adminReady, type AppConfig } from "./config.js";
import { configureLogLevel, logError, logInfo, logWarning } from "./logger.js";
import { finalErrorHandler } from "./httpErrors.js";
import { WebSocketServer } from "ws";
import { parseCookieHeader, parseAdminSessionToken, SESSION_COOKIE_NAME } from "./adminAuth.js";
import { initBroadcast, startWsRelay, handleAdminWsConnection } from "./admin/adminWs.js";
import { initPool, getPool, closePool } from "./db.js";
import { monitor as dbHealthMonitor } from "./dbHealth.js";
import { initClient, closeClient } from "./cache.js";
import { countOpenSessionsWith, reportHeapAlertWith, reportLagAlertWith, startDbStatsCollector, startMetricsServer } from "./metrics.js";
import { buildMcpServer, buildOpenApiSpec, invokeRegisteredTool, toolRegistryReady } from "./mcp.js";
import { toolErrorFields } from "./toolErrors.js";
import { seedIfEmpty } from "./admin/adminSettings.js";
import { seedAdminCredential } from "./admin/adminCredentials.js";
import { ensureDrugExplorerIndexes } from "./admin/adminDrugExplorer.js";
import { ensureImportJobsRetrySchema, reconcileJobStepTerminalState } from "./admin/adminJobs.js";
import { ensureProfileStatsSchema } from "./admin/llmProfileStats.js";
import { ensureLlmCallLogSchema } from "./admin/llmCallLog.js";
import { adminHandler } from "./admin/adminApp.js";
import { getFhirServerJwks, fhirServerSecretKey } from "./admin/adminFhirServers.js";
import { completeAuthorization, OAuthError } from "./admin/fhirOauthService.js";
import * as minioService from "./minioService.js";
import { allowedCorsOrigin, bearerTokenMatches, publicOrigin } from "./publicToolsSecurity.js";
import { runWithRawRequest } from "./requestContext.js";
import { SessionRegistry, sessionLimitsFromEnv } from "./mcpSessions.js";
import { Drain, HeapWatch, LagWatch, ROTATE_EXIT_CODE, heapWatchOptionsFromEnv, lagAlertMsFromEnv } from "./heapWatch.js";
import { heapUsedRatio, onMajorGc } from "./toolConcurrency.js";
import { officialValidator } from "./officialValidator.js";
import { shedTrackedCaches } from "./memSize.js";
import { initPacks } from "./packs/loader.js";

/** express.json keeps the raw body bytes here (`verify`), so a tool can re-read an argument losslessly (requestContext.ts). */
type RawBodyRequest = Request & { rawBody?: Buffer };

const OAUTH_CALLBACK_PATH = "/fhir-oauth/callback";

/**
 * Say out loud which admin state this process booted into.
 *
 * The three states are indistinguishable from the outside until someone tries to
 * log in, and two of them answer with a status code that reads like a different
 * problem: disabled is a 404 (looks like the feature does not exist) and
 * not-configured is a 503. Neither used to leave anything in the log, so the
 * first signal an operator got was a login page that would not let them in.
 */
function logAdminConsoleState(cfg: AppConfig): void {
  if (!cfg.adminEnabled) {
    logInfo("Admin console disabled (ADMIN_ENABLED=false) — /admin and /admin/api/* return 404");
    return;
  }
  if (!adminReady(cfg)) {
    const missing: string[] = [];
    if (!cfg.adminUsername) missing.push("ADMIN_USERNAME");
    if (!cfg.adminPasswordHash && !cfg.adminInitialPassword) {
      missing.push("ADMIN_INITIAL_PASSWORD (or ADMIN_PASSWORD_HASH)");
    }
    if (!cfg.adminSessionSecret) missing.push("ADMIN_SESSION_SECRET");
    logWarning("Admin console enabled but not fully configured — /admin/api/* returns 503", {
      missing: missing.join(", "),
    });
    return;
  }
  logInfo("Admin console enabled", { username: cfg.adminUsername });
}

async function bootstrapResources(): Promise<void> {
  const cfg = config();
  configureLogLevel(cfg.logLevel);
  logAdminConsoleState(cfg);

  // Country packs (phase 2 shell): read packs/<id>/pack.yaml for PACKS (default tw).
  // Nothing reads the result for behaviour yet. Throws only when PACKS was set
  // explicitly and a pack failed to load — that must stop startup.
  initPacks();

  try {
    initPool();
    startDbStatsCollector(() => getPool());
    logInfo("Database pool initialized");
  } catch (err) {
    logError("Database pool init failed — continuing degraded", {
      error: String((err as Error).message),
    });
  }

  // Start the DB health monitor (mirrors Python lifespan db_health.monitor().start()).
  // Idempotent; runs regardless of pool init so `monitoring` reflects a live probe loop.
  dbHealthMonitor().start();

  // Seed admin.app_settings from env/defaults on first boot (mirrors Python
  // lifespan seed_if_empty). Idempotent; must run before services read settings
  // (MinIO/embedding). Fail-open — a seed error degrades to env-only behavior.
  try {
    await seedIfEmpty();
  } catch (err) {
    logError("Settings seed skipped", { error: String((err as Error).message) });
  }

  // ADMIN_PASSWORD_HASH is bootstrap-only: persist it once, then authenticate
  // exclusively against the DB-backed credential managed from Privacy.
  try {
    await seedAdminCredential();
  } catch (err) {
    logError("Admin credential seed skipped", { error: String((err as Error).message) });
  }

  // Drug Explorer contains-search indexes (pg_trgm GIN). Idempotent; fail-open —
  // a missing index just means the explorer falls back to a slower scan.
  try {
    await ensureDrugExplorerIndexes();
  } catch (err) {
    logError("Drug explorer index migration skipped", { error: String((err as Error).message) });
  }

  // `next_retry_at` on admin.import_jobs (auto-resume gate for `llm_unavailable`
  // pauses). Idempotent; fail-open — without it the worker simply never
  // auto-resumes a paused job and old manual-resume behaviour applies.
  try {
    await ensureImportJobsRetrySchema();
  } catch (err) {
    logError("Import-jobs retry schema migration skipped", { error: String((err as Error).message) });
  }

  // Older runners forgot to mark the main batch step terminal, so a success job
  // could show a step stuck "running". Reconcile once at boot; new runs are fine.
  try {
    await reconcileJobStepTerminalState();
  } catch (err) {
    logError("Job-step terminal-state reconciliation skipped", { error: String((err as Error).message) });
  }

  // `admin.llm_profile_stats` (per-profile Analysis LM call stats). Idempotent;
  // fail-open — without it stats recording is a no-op that just logs warnings.
  try {
    await ensureProfileStatsSchema();
  } catch (err) {
    logError("LLM profile stats schema migration skipped", { error: String((err as Error).message) });
  }

  // `admin.llm_call_log` (per-call prompt → reply audit, keyed by drug license).
  // Idempotent; fail-open — recording failures are logged and swallowed.
  try {
    await ensureLlmCallLogSchema();
  } catch (err) {
    logError("LLM call log schema migration skipped", { error: String((err as Error).message) });
  }

  try {
    await initClient();
    logInfo("Redis client initialized");
  } catch (err) {
    logError("Redis init failed — continuing without cache", {
      error: String((err as Error).message),
    });
  }

  // MinIO probe (mirrors Python lifespan MinioService init). Fail-open — a
  // missing/unreachable MinIO leaves the service disabled, never aborts startup.
  try {
    await minioService.initialize();
  } catch (err) {
    logError("MinIO init failed — continuing without object storage", {
      error: String((err as Error).message),
    });
  }

  startMetricsServer();

  // Background (never awaited): load the IG designation table of the SNOMED Chinese names used by the validating tools'
  // code-grounding comparison (grounding/snomedChinese.ts), so the first validate call rarely waits for it. Fail-open.
  try {
    void (dbTerminologyNames() as Partial<DbTerminologyNames>).warmSnomedChinese?.();
  } catch (err) {
    logError("SNOMED Chinese-name warm-up skipped", { error: String((err as Error).message) });
  }

  // Warm the OpenAPI tool registry (mirrors Python registering tools at startup),
  // so GET /openapi.json + POST /tools/<name> work before the first MCP session.
  try {
    await buildMcpServer();
  } catch (err) {
    logError("Tool registry warm-up skipped", { error: String((err as Error).message) });
  }
}

/** Public calls in flight; drained before a heap rotation or a shutdown (heapWatch.ts). */
const drain = new Drain();
const RETRY_AFTER_S = 10;

function envMs(name: string, fallback: number): number {
  const v = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function buildApp(): express.Express {
  const cfg = config();
  const app = express();
  app.use(
    express.json({
      limit: "4mb",
      verify: (req, _res, buf) => {
        (req as RawBodyRequest).rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: false, limit: "4mb" }));

  // B1: liveness probe.
  app.get("/health", (_req: Request, res: Response) => {
    if (drain.isDraining) res.status(503).json({ status: "draining" });
    else res.status(200).json({ status: "ok" });
  });

  // ── OpenAPI bridge (for OpenAPI tool clients, e.g. Open WebUI) ───────────────
  // GET /openapi.json → spec of the registered tools; POST /tools/<name> → invoke.
  // Mirrors the Python ASGI dispatcher's openapi/tools handling, incl. CORS.
  const ensureRegistryWarm = async (): Promise<void> => {
    // buildMcpServer runs per MCP session; warm the registry on demand so the
    // bridge works before any /mcp session exists. Idempotent (registry cleared+rebuilt).
    if (!toolRegistryReady()) await buildMcpServer();
  };
  const originFrom = (req: Request): string => publicOrigin(cfg.publicBaseUrl, req.headers, req.protocol);

  const publicPaths = [cfg.path, "/openapi.json", "/tools"];
  app.use(publicPaths, (req: Request, res: Response, next) => {
    const requestOrigin = String(req.headers.origin ?? "");
    if (requestOrigin) {
      const normalizedRequestOrigin = requestOrigin.trim().replace(/\/+$/, "");
      const sameOrigin = normalizedRequestOrigin === originFrom(req).replace(/\/+$/, "");
      const allowedOrigin = sameOrigin
        ? normalizedRequestOrigin
        : allowedCorsOrigin(requestOrigin, cfg.publicToolsCorsOrigins);
      if (allowedOrigin === null) {
        res.status(403).json({ error: "cors_origin_denied" });
        return;
      }
      res.set("access-control-allow-origin", allowedOrigin);
      if (allowedOrigin !== "*") res.vary("Origin");
      // A browser can only read CORS-safelisted response headers unless they are
      // named here. mcp-session-id is where the streamable-http transport returns
      // the session, so without this a cross-origin client reads null, sends the
      // next request without it, and gets "Bad Request: no valid session" — the
      // protocol looks broken when only the header exposure is missing.
      res.set("access-control-expose-headers", "mcp-session-id, Mcp-Session-Id");
    }
    if (req.method === "OPTIONS" || cfg.publicToolsAuthMode === "none") {
      next();
      return;
    }
    if (!bearerTokenMatches(req.headers.authorization, cfg.publicToolsBearerToken)) {
      res
        .status(401)
        .set("www-authenticate", 'Bearer realm="taiwan-health-mcp"')
        .json({ error: "unauthorized" });
      return;
    }
    next();
  });

  app.options(cfg.path, (_req: Request, res: Response) => {
    res
      .status(204)
      .set({
        "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
        "access-control-allow-headers":
          "authorization, content-type, accept, mcp-session-id, mcp-protocol-version",
        "access-control-max-age": "86400",
      })
      .end();
  });

  app.options("/openapi.json", (_req: Request, res: Response) => {
    res
      .status(204)
      .set({
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      })
      .end();
  });
  app.get("/openapi.json", (req: Request, res: Response) => {
    void (async () => {
      try {
        await ensureRegistryWarm();
        const spec = buildOpenApiSpec(originFrom(req), cfg.publicToolsAuthMode === "bearer");
        res.json(spec);
      } catch (exc) {
        res.status(500).json({ error: "openapi_unavailable", detail: String((exc as Error).message) });
      }
    })();
  });

  app.options("/tools/:name", (_req: Request, res: Response) => {
    res
      .status(204)
      .set({
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      })
      .end();
  });
  // While the process drains (heap rotation / shutdown) new calls and sessions are refused with 503 + Retry-After;
  // the POSTs in flight are counted so the drain knows when they are done. A GET (the session's event stream) is
  // not counted — it stays open for the session's life — but a new one is refused while draining.
  app.use(["/tools", cfg.path], (req: Request, res: Response, next) => {
    const refuse = (): void => {
      res.status(503).set("retry-after", String(RETRY_AFTER_S));
      const message = `The server is restarting to free memory; retry in ${RETRY_AFTER_S} s (a new MCP session may be needed).`;
      if (req.baseUrl === cfg.path || req.path === cfg.path) res.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
      else res.json({ error: "server_restarting", retryable: true, retry_after_s: RETRY_AFTER_S, message });
    };
    if (req.method !== "POST") {
      if (drain.isDraining && req.method === "GET") return refuse();
      return next();
    }
    if (!drain.enter()) return refuse();
    res.once("close", () => drain.leave());
    next();
  });

  app.post("/tools/:name", (req: Request, res: Response) => {
    void (async () => {
      const args = req.body;
      if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
        res.status(400).json({ error: "body_must_be_a_json_object" });
        return;
      }
      try {
        await ensureRegistryWarm();
      } catch (exc) {
        res.status(503).json({ error: "server_not_ready", detail: String((exc as Error).message) });
        return;
      }
      try {
        const text = await runWithRawRequest(
          "tools",
          (req as RawBodyRequest).rawBody,
          () => invokeRegisteredTool(req.params.name, (args ?? {}) as Record<string, unknown>),
          res,
        );
        // The tool's JSON text is sent verbatim (not re-serialised), so number spellings the tool
        // preserved (10.0, 1e3 — losslessJson.ts) reach the client as the tool wrote them.
        let valid = true;
        try {
          JSON.parse(text);
        } catch {
          valid = false;
        }
        if (valid) res.status(200).set("content-type", "application/json; charset=utf-8").send(text);
        else res.json({ result: text });
      } catch (exc) {
        // `error` / `tool` / `detail` are unchanged; code / message / hint (+ argument details) tell an LLM client
        // what went wrong and what to do next.
        res.status(400).json({
          error: "tool_call_failed",
          tool: req.params.name,
          detail: String((exc as Error).message),
          ...toolErrorFields(req.params.name, exc),
        });
      }
    })();
  });

  // Public per-server JWKS (private_key_jwt). Server-to-server, no admin session;
  // the server-id UUID is the capability and only public keys are exposed.
  app.get("/fhir-client/:id/jwks.json", (req: Request, res: Response) => {
    void (async () => {
      try {
        const jwks = await getFhirServerJwks(req.params.id);
        if (jwks === null) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.status(200).json(jwks);
      } catch {
        res.status(503).json({ error: "jwks_unavailable" });
      }
    })();
  });

  // Public OAuth2 Authorization Code callback. No admin session — the single-use
  // unguessable `state` nonce is the capability. Redirects back to the admin SPA.
  app.get(OAUTH_CALLBACK_PATH, (req: Request, res: Response) => {
    void (async () => {
      const fhirTab = "/admin/fhir-servers";
      const err = String(req.query.error ?? "");
      if (err) {
        const reason = encodeURIComponent(String(req.query.error_description || err).slice(0, 200));
        res.redirect(303, `${fhirTab}?oauth=error&reason=${reason}`);
        return;
      }
      try {
        const result = await completeAuthorization({
          code: String(req.query.code ?? ""),
          state: String(req.query.state ?? ""),
          secretKey: fhirServerSecretKey(config().adminSessionSecret),
        });
        const serverKey = encodeURIComponent(String(result.server_key ?? ""));
        res.redirect(303, `${fhirTab}?oauth=success&server=${serverKey}`);
      } catch (exc) {
        if (exc instanceof OAuthError) {
          res.redirect(303, `${fhirTab}?oauth=error&reason=${encodeURIComponent(exc.message.slice(0, 200))}`);
        } else {
          res.redirect(303, `${fhirTab}?oauth=error&reason=token_exchange_failed`);
        }
      }
    })();
  });

  // Admin console gate + REST (mirrors the inline /admin dispatcher in server.py).
  app.use((req, res, next) => {
    void runWithRawRequest("admin", (req as RawBodyRequest).rawBody, () => adminHandler(req, res, next), res);
  });

  // B2: MCP streamable-http with per-session transports, closed when idle (mcpSessions.ts).
  const transports = new SessionRegistry<StreamableHTTPServerTransport>(sessionLimitsFromEnv());
  countOpenSessionsWith(() => transports.size);
  setInterval(() => {
    const closed = transports.sweep();
    if (closed) logInfo("MCP sessions closed after idling", { closed, open: transports.size });
  }, 60_000).unref();
  const mcpPath = cfg.path;

  app.post(mcpPath, async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport = sessionId ? transports.get(sessionId) : undefined;

    if (!transport && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid: string) => {
          transports.add(sid, transport as StreamableHTTPServerTransport);
        },
      });
      transport.onclose = () => {
        if (transport?.sessionId) transports.delete(transport.sessionId);
      };
      const server = await buildMcpServer();
      await server.connect(transport);
    }

    if (!transport) {
      // an unknown / closed session id is 404, so the client starts a new session (MCP streamable-http)
      res.status(sessionId ? 404 : 400).json({
        jsonrpc: "2.0",
        error: { code: sessionId ? -32001 : -32000, message: sessionId ? "Session not found: initialize a new session" : "Bad Request: no valid session" },
        id: null,
      });
      return;
    }

    const t = transport;
    await runWithRawRequest("mcp", (req as RawBodyRequest).rawBody, () => t.handleRequest(req, res, req.body), res);
  });

  const handleSessionRequest = async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      res.status(sessionId ? 404 : 400).send(sessionId ? "Session not found" : "Invalid or missing session ID");
      return;
    }
    await transport.handleRequest(req, res);
  };

  app.get(mcpPath, handleSessionRequest);
  app.delete(mcpPath, handleSessionRequest);

  // Last: body-parser failures and unhandled errors, without echoing request bodies to the logs.
  app.use(finalErrorHandler);

  return app;
}

async function main(): Promise<void> {
  const cfg = config();
  await bootstrapResources();
  // A request that blocks the event loop must not leave the service hung (2026-10-30): exit so the container restarts.
  startEventLoopWatchdog();

  const app = buildApp();
  const server = app.listen(cfg.port, cfg.host, () => {
    logInfo(`Node MCP server listening on http://${cfg.host}:${cfg.port}${cfg.path}`);
  });

  // ── Admin WebSocket (/admin/ws) ────────────────────────────────────────────
  // Mirror server.py: init the Redis publisher + start the pub/sub relay, then
  // gate the upgrade on admin-enabled + admin-ready + a valid session cookie.
  initBroadcast(cfg.redisUrl);
  void startWsRelay(cfg.redisUrl);
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "", "http://localhost").pathname;
    } catch {
      pathname = req.url ?? "";
    }
    if (pathname !== "/admin/ws") {
      socket.destroy();
      return;
    }
    // Auth gate mirrors the Python /admin/ws handler (reject ⇒ close 1008).
    const cookies = parseCookieHeader(req.headers.cookie);
    const username = adminReady(cfg)
      ? parseAdminSessionToken(cookies[SESSION_COOKIE_NAME], cfg.adminSessionSecret)
      : null;
    if (!adminReady(cfg) || !username) {
      // Mirror the Python /admin/ws gate: a pre-accept reject surfaces to the
      // client as an HTTP 403 during the upgrade handshake.
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleAdminWsConnection(ws);
    });
  });

  // v22 G3: heap alert + graceful self-rotation (heapWatch.ts)
  // Close without resetting anyone: requests that arrive right after the last call finished still get their 503
  // (MCP_ROTATE_LINGER_MS), then the listener closes (a new connection is refused, which clients retry) and the
  // process waits for the open connections to finish (idle keep-alive ones are closed at once) before it exits.
  // Exiting the moment the drain ended reset a request sent in that millisecond (local soak 2026-11-15).
  const closeServer = (boundMs: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, boundMs);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      server.closeIdleConnections();
    });
  const exitAfterDrain = async (reason: string, boundMs: number, code: number): Promise<void> => {
    drain.startDrain();
    const drained = await drain.drained(boundMs);
    await new Promise((r) => setTimeout(r, envMs("MCP_ROTATE_LINGER_MS", 3_000)));
    logWarning("draining done; exiting", { reason, drained, in_flight: drain.active, exit_code: code });
    await closeServer(5_000);
    dbHealthMonitor().stop();
    await Promise.allSettled([closePool(), closeClient()]);
    process.exit(code);
  };
  const watch = new HeapWatch(heapWatchOptionsFromEnv(), () => {
    shedTrackedCaches(1); // every cached value goes: the calls being drained need the room
    void exitAfterDrain("heap rotation", envMs("MCP_ROTATE_DRAIN_MS", 330_000), ROTATE_EXIT_CODE);
  });
  reportHeapAlertWith(() => watch.alert);
  const lag = new LagWatch(lagAlertMsFromEnv());
  reportLagAlertWith(() => lag.alert);
  setInterval(() => lag.sample(), envMs("MCP_HEAP_WATCH_INTERVAL_MS", 30_000)).unref();
  officialValidator().startKeepalive();
  onMajorGc((ratio) => watch.sample(ratio, Date.now()));
  setInterval(() => watch.sample(heapUsedRatio(), Date.now()), envMs("MCP_HEAP_WATCH_INTERVAL_MS", 30_000)).unref();

  const shutdown = async (signal: string) => {
    logInfo(`Received ${signal}, shutting down`);
    // the calls in flight finish first, within docker's stop grace period (default 10 s)
    drain.startDrain();
    await drain.drained(envMs("MCP_SHUTDOWN_DRAIN_MS", 8_000));
    await closeServer(1_000);
    dbHealthMonitor().stop();
    await Promise.allSettled([closePool(), closeClient()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  logError("Fatal startup error", { error: String((err as Error).message) });
  process.exit(1);
});
