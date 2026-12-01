/**
 * Shared shape of a stored subscription sign-in credential.
 *
 * Tokens live in `admin.llm_providers.oauth` (jsonb) and never leave the
 * server. The `credentialSummary` half is what the admin console may see: who
 * signed in, when, and whether the sign-in still works — never the tokens.
 */

export interface StoredOauthCredential {
  client_id?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  /** When the refresh token (the sign-in itself) expires — an estimate or a provider-reported lifetime. */
  refresh_token_expires_at?: number;
  scope?: string;
  email?: string;
  connected_by?: string;
  connected_at?: string;
  /** "ok" | "reauth_required" */
  status?: string;
  last_error?: string;
  [key: string]: unknown;
}

/** What the admin UI may see about a sign-in — never the tokens. */
export function credentialSummary(raw: unknown): Record<string, unknown> | null {
  const c = raw as Partial<StoredOauthCredential> | null;
  if (!c || !c.client_id) return null;
  return {
    email: c.email ?? "",
    status: c.status ?? "ok",
    expires_at: c.expires_at ? new Date(c.expires_at).toISOString() : null,
    refresh_expires_at: c.refresh_token_expires_at ? new Date(c.refresh_token_expires_at).toISOString() : null,
    connected_by: c.connected_by ?? "",
    connected_at: c.connected_at ?? null,
    last_error: c.last_error ?? null,
  };
}
