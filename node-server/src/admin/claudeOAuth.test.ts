/**
 * Sign in with Claude: authorize-URL shape and pasted-input parsing (pure).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAuthorizeUrl, parsePastedInput, parseRefreshTokenExpiry, applyRefreshResponse, type ClaudeCredential } from "./claudeOAuth.js";
import { credentialSummary } from "./oauthCredentials.js";

test("authorize URL: PKCE S256, Claude Code's client id, manual redirect, required scopes", () => {
  const url = new URL(buildAuthorizeUrl({ redirectUri: "https://platform.claude.com/oauth/code/callback", state: "st", challenge: "ch" }));
  assert.equal(url.origin + url.pathname, "https://claude.com/cai/oauth/authorize");
  const q = url.searchParams;
  assert.equal(q.get("client_id"), "9d1c250a-e61b-44d9-88ed-5944d1962f5e");
  assert.equal(q.get("code"), "true");
  assert.equal(q.get("response_type"), "code");
  assert.equal(q.get("redirect_uri"), "https://platform.claude.com/oauth/code/callback");
  assert.equal(q.get("code_challenge"), "ch");
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("state"), "st");
  const scopes = (q.get("scope") ?? "").split(/\s+/);
  assert.deepEqual(scopes, ["user:profile", "user:inference", "user:sessions:claude_code"]);
});

test("pasted input: full redirect URL, code#state pair, and bare code", () => {
  const fromUrl = parsePastedInput("https://platform.claude.com/oauth/code/callback?code=abc&state=st");
  assert.equal(fromUrl.code, "abc");
  assert.equal(fromUrl.state, "st");
  const fromPair = parsePastedInput("abc#st");
  assert.equal(fromPair.code, "abc");
  assert.equal(fromPair.state, "st");
  const bare = parsePastedInput("abc");
  assert.equal(bare.code, "abc");
  assert.equal(bare.state, undefined);
});

test("pasted input: sign-in link and empty input are rejected", () => {
  assert.throws(() => parsePastedInput("https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=st"), /sign-in link/);
  assert.throws(() => parsePastedInput("https://claude.com/cai/oauth/authorize?code=true&client_id=x"), /sign-in link/);
  const empty = parsePastedInput("   ");
  assert.equal(empty.code, undefined);
});

test("pasted input: error param and whitespace/quote wrapping", () => {
  const err = parsePastedInput("https://platform.claude.com/oauth/code/callback?error=access_denied&error_description=nope");
  assert.match(err.failure ?? "", /access_denied/);
  const wrapped = parsePastedInput("  “abc#st”  ");
  assert.equal(wrapped.code, "abc");
  assert.equal(wrapped.state, "st");
});

test("credential summary: never leaks tokens", () => {
  const s = credentialSummary({
    client_id: "c",
    access_token: "secret-a",
    refresh_token: "secret-r",
    expires_at: Date.now() + 3600_000,
    email: "a@b.c",
    connected_by: "admin",
    connected_at: "2026-11-30T00:00:00Z",
    status: "ok",
  });
  assert.ok(s);
  assert.equal(s.email, "a@b.c");
  assert.equal(s.status, "ok");
  assert.ok(!("access_token" in s) && !("refresh_token" in s));
  assert.equal(credentialSummary(null), null);
  assert.equal(credentialSummary({}), null);
});

test("refresh-token deadline: number, numeric string, missing/malformed/non-positive", () => {
  const now = 1_800_000_000_000;
  assert.equal(parseRefreshTokenExpiry({ refresh_token_expires_in: 28 * 24 * 3600 }, now), now + 28 * 24 * 3600 * 1000);
  assert.equal(parseRefreshTokenExpiry({ refresh_token_expires_in: "2592000" }, now), now + 2592000 * 1000);
  assert.equal(parseRefreshTokenExpiry({ refresh_token_expires_in: 0 }, now), undefined);
  assert.equal(parseRefreshTokenExpiry({ refresh_token_expires_in: -5 }, now), undefined);
  assert.equal(parseRefreshTokenExpiry({ refresh_token_expires_in: "nope" }, now), undefined);
  assert.equal(parseRefreshTokenExpiry({ refresh_token_expires_in: "" }, now), undefined);
  assert.equal(parseRefreshTokenExpiry({}, now), undefined);
});

test("applyRefreshResponse: endpoint omits the deadline → keep the previous one", () => {
  const prev: ClaudeCredential = {
    client_id: "c", access_token: "old-at", refresh_token: "old-rt", expires_at: 0,
    refresh_token_expires_at: 1_900_000_000_000, scope: "s", email: "old@b.c",
    connected_by: "admin", connected_at: "2026-11-30T00:00:00Z", status: "ok",
  };
  const next = applyRefreshResponse(prev, { access_token: "new-at", refresh_token: "new-rt", expires_in: 3600 }, 1_800_000_000_000);
  assert.equal(next.access_token, "new-at");
  assert.equal(next.refresh_token, "new-rt");
  assert.equal(next.refresh_token_expires_at, 1_900_000_000_000, "the previous deadline is kept, never erased");
  assert.equal(next.email, "old@b.c", "email falls back when the response has no account");
  assert.equal(next.status, "ok");
});

test("applyRefreshResponse: endpoint reports a deadline → override; account updates when present", () => {
  const prev: ClaudeCredential = {
    client_id: "c", access_token: "old-at", refresh_token: "old-rt", expires_at: 0,
    refresh_token_expires_at: 1_900_000_000_000, scope: "s", email: "old@b.c",
    connected_by: "admin", connected_at: "2026-11-30T00:00:00Z", status: "ok",
  };
  const now = 1_800_000_000_000;
  const next = applyRefreshResponse(prev, {
    access_token: "new-at", refresh_token: "new-rt", expires_in: 3600,
    refresh_token_expires_in: "2592000",
    account: { email_address: "new@b.c", uuid: "u-1" },
  }, now);
  assert.equal(next.refresh_token_expires_at, now + 2592000 * 1000);
  assert.equal(next.email, "new@b.c");
  assert.equal(next.account_uuid, "u-1");
});

test("credential summary: exposes the refresh deadline, never the tokens", () => {
  const s = credentialSummary({
    client_id: "c",
    access_token: "secret-a",
    refresh_token: "secret-r",
    expires_at: Date.now() + 3600_000,
    refresh_token_expires_at: Date.now() + 28 * 24 * 3600_000,
    email: "a@b.c",
    connected_by: "admin",
    connected_at: "2026-11-30T00:00:00Z",
    status: "ok",
  });
  assert.ok(s);
  assert.ok(typeof s.refresh_expires_at === "string" && s.refresh_expires_at.length > 0);
  assert.ok(!("access_token" in s) && !("refresh_token" in s));
  assert.ok(!("refresh_token_expires_at" in s), "the raw stored key is never exposed as-is");
});
