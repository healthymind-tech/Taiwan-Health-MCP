/**
 * "Sign in with Claude" — Anthropic's Claude Pro / Max / Ultra / Team subscription
 * OAuth flow, as used by Claude Code (not a published API; the constants below
 * are implementation details that can change without notice).
 *
 * Flow: PKCE authorization against claude.com with Claude Code's public client
 * id, the manual-redirect page as the redirect target (https://platform.claude.com
 * /oauth/code/callback) — the only redirect kind this server can see, because
 * the server is remote and a loopback redirect cannot reach it. The operator
 * opens the sign-in link, signs in, copies the `code#state` the manual page
 * shows and pastes it back; we finish the exchange here.
 *
 * Tokens live in admin.llm_providers.oauth and never leave the server. Access
 * tokens expire in an hour; refresh tokens ROTATE and a reused one revokes the
 * whole sign-in, so refreshes are serialized with a row lock — the app and the
 * worker are separate processes and may both need a fresh token at once.
 *
 * Policy: Anthropic's terms do not permit third-party apps to offer claude.ai
 * login or to route requests through subscription credentials; third-party use
 * is billed per token as extra usage, outside plan limits. The UI surfaces this
 * to the operator before signing in.
 */

import crypto from "node:crypto";
import { query, withTransaction } from "../db.js";
import { logInfo, logWarning } from "../logger.js";
import { invalidateRoutingCache } from "./llmRouting.js";
import { ProfileValidationError } from "./llmProfiles.js";

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
/** The manual redirect: this server is remote, so the operator pastes the result back. */
const REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
const SCOPES = "user:profile user:inference user:sessions:claude_code";
const PENDING_TTL_MS = 15 * 60_000;
/** Treat a token this close to expiry as expired (Claude's client uses the same 5 minutes). */
const REFRESH_SKEW_MS = 300_000;

export const CLAUDE_PROVIDER_ID = "claude_subscription";

export interface ClaudeCredential {
  client_id: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  /** Refresh-token deadline in epoch ms (Anthropic-reported lifetime), if known. */
  refresh_token_expires_at?: number;
  scope: string;
  email: string;
  account_uuid?: string;
  connected_by: string;
  connected_at: string;
  /** "ok" | "reauth_required" */
  status: string;
  last_error?: string;
}

// ── helpers ──────────────────────────────────────────────────────────────────

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomNonce(): string {
  return b64url(crypto.randomBytes(32));
}

async function postJson(url: string, body: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* non-JSON error page */
  }
  if (!r.ok) {
    const err = new Error(`${String(json.error ?? `http_${r.status}`)}: ${String(json.error_description ?? text.slice(0, 200))}`) as Error & { code?: string };
    err.code = String(json.error ?? `http_${r.status}`);
    throw err;
  }
  return json;
}

// ── sign-in ──────────────────────────────────────────────────────────────────

interface Pending {
  verifier: string;
  name: string;
  accountId: number | null;
  allowRoleUse: boolean;
  user: string;
  createdAt: number;
}

const pending = new Map<string, Pending>();

function prunePending(): void {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.createdAt > PENDING_TTL_MS) pending.delete(k);
}

async function loadCredential(accountId: number): Promise<ClaudeCredential | null> {
  const r = await query<{ oauth: ClaudeCredential | null; provider: string }>("SELECT oauth, provider FROM admin.llm_providers WHERE id = $1", [accountId]);
  if (!r.rows[0] || r.rows[0].provider !== CLAUDE_PROVIDER_ID) return null;
  const c = r.rows[0].oauth;
  return c && c.access_token ? c : null;
}

/**
 * The refresh-token deadline from a token response, in epoch ms. Anthropic
 * reports it as `refresh_token_expires_in` (seconds, number or numeric
 * string); anything missing, malformed or non-positive is ignored. Refresh
 * responses may omit it — callers then keep the previously recorded deadline.
 */
export function parseRefreshTokenExpiry(tokens: Record<string, unknown>, now = Date.now()): number | undefined {
  const raw = tokens.refresh_token_expires_in;
  const seconds = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return now + Math.floor(seconds) * 1000;
}

/**
 * The credential to store after a successful refresh: rotated tokens, a fresh
 * access-token deadline, and — only when the endpoint reports it — a fresh
 * refresh-token deadline. Absent fields keep the previously stored values;
 * the previous refresh-token deadline is kept when the endpoint omits it (the
 * real deadline is known since sign-in, so an omission never erases it).
 */
export function applyRefreshResponse(c: ClaudeCredential, t: Record<string, unknown>, now = Date.now()): ClaudeCredential {
  const rotated = typeof t.refresh_token === "string" && t.refresh_token ? t.refresh_token : c.refresh_token;
  const expiresIn = Number(t.expires_in) > 0 ? Number(t.expires_in) : 3600;
  const refreshExpiry = parseRefreshTokenExpiry(t, now);
  const account = (t.account ?? {}) as Record<string, unknown>;
  return {
    ...c,
    access_token: typeof t.access_token === "string" ? t.access_token.trim() : c.access_token,
    refresh_token: rotated,
    expires_at: now + expiresIn * 1000,
    ...(refreshExpiry !== undefined ? { refresh_token_expires_at: refreshExpiry } : {}),
    email: typeof account.email_address === "string" && account.email_address ? account.email_address : c.email,
    account_uuid: typeof account.uuid === "string" && account.uuid ? account.uuid : c.account_uuid,
    status: "ok",
    last_error: undefined,
  };
}

/** The sign-in link to open in the operator's browser. */
export function buildAuthorizeUrl(params: { redirectUri: string; state: string; challenge: string }): string {
  const q = new URLSearchParams({
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: params.redirectUri,
    scope: SCOPES,
    code_challenge: params.challenge,
    code_challenge_method: "S256",
    state: params.state,
  });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

/** Begin a sign-in: returns the URL to open in the operator's browser. */
export async function startClaudeLogin(opts: { name: string; accountId?: number | null; allowRoleUse?: boolean; user: string }): Promise<{ authorize_url: string; state: string; redirect_uri: string }> {
  prunePending();
  const name = String(opts.name ?? "").trim();
  if (!name && !opts.accountId) throw new ProfileValidationError("Account name is required.");
  const verifier = randomNonce();
  const state = randomNonce();
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  pending.set(state, {
    verifier,
    name,
    accountId: opts.accountId ?? null,
    allowRoleUse: Boolean(opts.allowRoleUse),
    user: opts.user,
    createdAt: Date.now(),
  });
  return { authorize_url: buildAuthorizeUrl({ redirectUri: REDIRECT_URI, state, challenge }), state, redirect_uri: REDIRECT_URI };
}

export interface PastedInput {
  code?: string;
  state?: string;
  failure?: string;
}

/**
 * The operator pastes either the manual-redirect URL (or any URL whose query
 * carries the code), a `code#state` pair, or a bare code. Anything that looks
 * like the sign-in link itself is rejected.
 */
export function parsePastedInput(input: string): PastedInput {
  const value = String(input ?? "")
    .trim()
    .replace(/\s+/g, "")
    .replace(/^["'<>`“”‘’«»「」『』]+|["'<>`“”‘’«»「」『』]+$/g, "");
  if (!value) return {};
  if (/\/oauth\/authorize/.test(value) || (value.startsWith("http") && /client_id=/.test(value))) {
    throw new ProfileValidationError("That is the sign-in link. Paste the address you land on after signing in (it starts with https://platform.claude.com/oauth/code/callback), or the code#state the page shows.");
  }
  const queryStart = value.indexOf("?");
  if (queryStart !== -1 || /(^|&)(code|error)=/.test(value)) {
    const path = queryStart === -1 ? "" : value.slice(0, queryStart);
    const queryPart = queryStart === -1 ? value : value.slice(queryStart + 1);
    const [query = ""] = queryPart.split("#", 1);
    const params = new URLSearchParams(query);
    if (path.endsWith("/oauth/authorize") || params.has("client_id")) {
      throw new ProfileValidationError("That is the sign-in link. Paste the address you land on after signing in (it starts with https://platform.claude.com/oauth/code/callback), or the code#state the page shows.");
    }
    const err = params.get("error");
    return {
      code: params.get("code") ?? undefined,
      state: params.get("state") ?? undefined,
      failure: err ? `Claude sign-in was not completed: ${err} ${params.get("error_description") ?? ""}`.trim() : undefined,
    };
  }
  if (value.includes("#")) {
    const [code, state] = value.split("#", 2);
    return { code: code || undefined, state: state || undefined };
  }
  return { code: value };
}

/** Finish a sign-in from the pasted code / redirect URL; creates or updates the account. */
export async function completeClaudeLogin(opts: { callbackUrl: string; user: string }): Promise<{ account_id: number; email: string }> {
  prunePending();
  const parsed = parsePastedInput(opts.callbackUrl);
  if (parsed.failure) throw new ProfileValidationError(parsed.failure);
  if (!parsed.code) throw new ProfileValidationError("The pasted text has no authorization code. Paste the code#state the manual page shows, or the full address from the browser after signing in.");

  let p: Pending | undefined;
  let matchedState: string | undefined;
  if (parsed.state) {
    p = pending.get(parsed.state);
    if (!p) throw new ProfileValidationError("This sign-in link has expired or was already used. Start the Claude sign-in again.");
    matchedState = parsed.state;
  } else {
    // Bare code: only the operator's most recent sign-in can own it.
    let latest: { state: string; pending: Pending } | null = null;
    for (const [state, pend] of pending) {
      if (pend.user !== opts.user) continue;
      if (!latest || pend.createdAt > latest.pending.createdAt) latest = { state, pending: pend };
    }
    if (!latest) throw new ProfileValidationError("This sign-in link has expired or was already used. Start the Claude sign-in again.");
    p = latest.pending;
    matchedState = latest.state;
  }
  pending.delete(matchedState!);

  let tokens: Record<string, unknown>;
  try {
    tokens = await postJson(TOKEN_URL, {
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code: parsed.code,
      state: matchedState!,
      redirect_uri: REDIRECT_URI,
      code_verifier: p.verifier,
    });
  } catch (exc) {
    throw new ProfileValidationError(`Claude token exchange failed: ${(exc as Error).message}. Start the sign-in again.`);
  }
  const accessToken = String(tokens.access_token ?? "").trim();
  const refreshToken = String(tokens.refresh_token ?? "").trim();
  if (!accessToken || !refreshToken) throw new ProfileValidationError("Claude returned no usable tokens.");
  const expiresIn = Number(tokens.expires_in) > 0 ? Number(tokens.expires_in) : 3600;

  const account = (tokens.account ?? {}) as Record<string, unknown>;
  const email = typeof account.email_address === "string" ? account.email_address : "";
  const accountUuid = typeof account.uuid === "string" ? account.uuid : "";

  const cred: ClaudeCredential = {
    client_id: CLIENT_ID,
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: Date.now() + expiresIn * 1000,
    refresh_token_expires_at: parseRefreshTokenExpiry(tokens),
    scope: SCOPES,
    email,
    account_uuid: accountUuid || undefined,
    connected_by: p.user,
    connected_at: new Date().toISOString(),
    status: "ok",
  };

  let accountId = p.accountId;
  if (accountId) {
    const r = await query<{ provider: string }>("SELECT provider FROM admin.llm_providers WHERE id = $1", [accountId]);
    if (!r.rows[0] || r.rows[0].provider !== CLAUDE_PROVIDER_ID) throw new ProfileValidationError("This account is not a Claude Subscription account.");
    await query("UPDATE admin.llm_providers SET oauth = $2::jsonb, auth_type = 'oauth', updated_at = NOW() WHERE id = $1", [accountId, JSON.stringify(cred)]);
  } else {
    try {
      const r = await query<{ id: string }>(
        `INSERT INTO admin.llm_providers (name, provider, base_url, auth_type, api_key, oauth, enabled, params)
         VALUES ($1, $2, $3, 'oauth', '', $4::jsonb, TRUE, $5::jsonb) RETURNING id`,
        [p.name, CLAUDE_PROVIDER_ID, "https://api.anthropic.com", JSON.stringify(cred), JSON.stringify({ allow_role_use: p.allowRoleUse })],
      );
      accountId = Number(r.rows[0].id);
    } catch (exc) {
      if ((exc as { code?: string }).code === "23505") throw new ProfileValidationError(`An account named '${p.name}' already exists.`);
      throw exc;
    }
  }
  await query(
    `INSERT INTO admin.admin_audit_log (admin_user, action, target_type, target_id, payload_json) VALUES ($1, 'claude_sign_in', 'llm_provider', $2, $3::jsonb)`,
    [p.user, String(accountId), JSON.stringify({ email: cred.email })],
  );
  invalidateRoutingCache();
  logInfo("claude_sign_in", { account_id: accountId, by: p.user });
  return { account_id: accountId!, email: cred.email };
}

// ── access tokens for calls ──────────────────────────────────────────────────

const TERMINAL = ["invalid_grant", "invalid_client", "invalid_refresh_token", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"];

/** Refresh-token POST timeout: the row lock (and a pooled connection) is held meanwhile. */
const REFRESH_TIMEOUT_MS = 15_000;
/** How long to wait for another process's refresh row lock before re-reading. */
const REFRESH_LOCK_TIMEOUT = "3s";
/** Total time to keep re-reading while another process holds the refresh lock. */
const REFRESH_LOCK_WAIT_MS = REFRESH_TIMEOUT_MS + 5_000;

/** In-process single flight: concurrent callers share one refresh per account. */
const refreshing = new Map<number, Promise<string>>();

type RefreshOutcome =
  | { kind: "token"; token: string }
  | { kind: "terminal"; code: string }
  | { kind: "no_access_token" };

/**
 * A valid access token for the account, refreshing (and persisting the rotated
 * refresh token) when it is about to expire.
 *
 * Refreshes are single-flighted inside the process and serialized across
 * processes by a row lock taken with a short `lock_timeout`; a process that
 * cannot get the lock re-reads the credential (the holder is refreshing it)
 * instead of queueing a pooled connection behind a slow HTTP call.
 */
export async function getClaudeAccessToken(accountId: number): Promise<string> {
  const cur = await loadCredential(accountId);
  if (!cur) throw new Error("This Claude account is not signed in.");
  if (cur.status === "reauth_required") throw new Error("Claude sign-in expired or was revoked; sign in again from Provider accounts.");
  if (cur.access_token && cur.expires_at - REFRESH_SKEW_MS > Date.now()) return cur.access_token;

  let inflight = refreshing.get(accountId);
  if (!inflight) {
    inflight = refreshWithLock(accountId).finally(() => refreshing.delete(accountId));
    refreshing.set(accountId, inflight);
  }
  return inflight;
}

function isLockTimeout(exc: unknown): boolean {
  return (exc as { code?: string } | null)?.code === "55P03";
}

async function refreshWithLock(accountId: number): Promise<string> {
  const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
  for (;;) {
    let outcome: RefreshOutcome;
    try {
      outcome = await refreshOnce(accountId);
    } catch (exc) {
      if (!isLockTimeout(exc) || Date.now() > deadline) throw exc;
      // Another process holds the lock while it refreshes: see whether it has
      // finished before trying for the lock again.
      const c = await loadCredential(accountId);
      if (c?.status === "reauth_required") throw new Error("Claude sign-in expired or was revoked; sign in again from Provider accounts.");
      if (c?.access_token && c.expires_at - REFRESH_SKEW_MS > Date.now()) return c.access_token;
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    // Errors are raised only after the transaction committed, so the status
    // written alongside them is kept.
    if (outcome.kind === "token") return outcome.token;
    if (outcome.kind === "terminal") {
      logWarning("claude_reauth_required", { account_id: accountId, error: outcome.code });
      throw new Error(`Claude sign-in is no longer valid (${outcome.code}); sign in again from Provider accounts.`);
    }
    logWarning("claude_refresh_without_access_token", { account_id: accountId });
    throw new Error("Claude token refresh returned no access token; try again shortly.");
  }
}

async function refreshOnce(accountId: number): Promise<RefreshOutcome> {
  return withTransaction(async (client): Promise<RefreshOutcome> => {
    await client.query(`SET LOCAL lock_timeout = '${REFRESH_LOCK_TIMEOUT}'`);
    const r = await client.query<{ oauth: ClaudeCredential }>("SELECT oauth FROM admin.llm_providers WHERE id = $1 FOR UPDATE", [accountId]);
    const c = r.rows[0]?.oauth;
    if (!c?.refresh_token) throw new Error("This Claude account is not signed in.");
    if (c.status === "reauth_required") return { kind: "terminal", code: c.last_error || "reauth_required" };
    // Another process may have refreshed while we waited for the lock.
    if (c.access_token && c.expires_at - REFRESH_SKEW_MS > Date.now()) return { kind: "token", token: c.access_token };
    let t: Record<string, unknown>;
    try {
      t = await postJson(
        TOKEN_URL,
        { grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: c.refresh_token },
        REFRESH_TIMEOUT_MS,
      );
    } catch (exc) {
      const code = (exc as { code?: string }).code ?? "";
      if (TERMINAL.includes(code)) {
        // Persisted by returning (COMMIT), not by throwing (ROLLBACK).
        await client.query("UPDATE admin.llm_providers SET oauth = $2::jsonb WHERE id = $1", [accountId, JSON.stringify({ ...c, status: "reauth_required", last_error: code })]);
        return { kind: "terminal", code };
      }
      // Network / transient: keep the credential (Anthropic: never erase on temporary failures).
      throw exc;
    }
    const accessToken = typeof t.access_token === "string" ? t.access_token.trim() : "";
    const rotated = typeof t.refresh_token === "string" && t.refresh_token ? t.refresh_token : c.refresh_token;
    if (!accessToken) {
      // Keep a rotated refresh token (the old one is now spent — reusing it
      // would revoke the sign-in) but never store or hand out an empty bearer:
      // the credential stays expired so the next call refreshes again.
      await client.query("UPDATE admin.llm_providers SET oauth = $2::jsonb WHERE id = $1", [
        accountId,
        JSON.stringify({ ...c, refresh_token: rotated, expires_at: 0, last_error: "refresh_without_access_token" }),
      ]);
      return { kind: "no_access_token" };
    }
    const next = applyRefreshResponse(c, t);
    await client.query("UPDATE admin.llm_providers SET oauth = $2::jsonb WHERE id = $1", [accountId, JSON.stringify(next)]);
    return { kind: "token", token: next.access_token };
  });
}
