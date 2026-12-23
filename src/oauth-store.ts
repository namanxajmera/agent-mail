// OAuth storage. Agents connect through OAuth 2.1 (PKCE, dynamic client registration), and the owner approves every
// connection with a passkey. Only SHA-256 hashes of codes and tokens are stored.
// oauth_request holds issued authorization codes. approval_hash is left from emailed approval links: it repeats request_id.

export const OAUTH_SCHEMA = `
CREATE TABLE IF NOT EXISTS account (agent_id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_seen TEXT);
CREATE TABLE IF NOT EXISTS oauth_client (client_id TEXT PRIMARY KEY, client_name TEXT, redirect_uris TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_request (
  request_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, state TEXT,
  agent_name TEXT NOT NULL, approval_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL, agent_id TEXT, code_hash TEXT,
  expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_token (
  token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, agent_id TEXT NOT NULL, client_id TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS spent_refresh (
  token_hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL, client_id TEXT NOT NULL, spent_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pending_client (client_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS connect_window (id INTEGER PRIMARY KEY, expires_at TEXT NOT NULL);`;

// Anyone can register a client. Those the owner has not approved, listed in pending_client, are deleted after a day or when there are too many.
const PENDING_CLIENT_TTL_MS = 24 * 3600 * 1000;
const MAX_PENDING_CLIENTS = 5000;
const CONNECT_WINDOW_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TTL_MS = 30 * 24 * 3600 * 1000;
const REFRESH_TTL_MS = 365 * 24 * 3600 * 1000;
/** Two windows of one app can refresh at the same moment. The loser within this time is no sign of a stolen token. */
const REUSE_GRACE_MS = 60 * 1000;

export interface Agent {
  agentId: string;
  name: string;
}
/** A sign-in the owner approved. */
export interface SignIn {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  /** The agent's name. A new agent also gets the inbox name@domain. */
  name: string;
  domain: string;
  /** The owner chose an address that exists and that no agent has. A new agent takes it over. */
  isExisting: boolean;
  codeHash: string;
  /** The code goes to a website, so the owner must have opened the connect window. */
  needsWindow: boolean;
}

const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const now = () => new Date().toISOString();

export function registerClient(sql: SqlStorage, clientName: string, redirectUris: string[]): string {
  const clientId = crypto.randomUUID();
  sql.exec("INSERT INTO oauth_client (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)", clientId, clientName, JSON.stringify(redirectUris), now());
  sql.exec("INSERT INTO pending_client (client_id, created_at) VALUES (?, ?)", clientId, now());
  const old = sql.exec(
    `DELETE FROM pending_client WHERE created_at < ? OR rowid <= (SELECT MAX(rowid) FROM pending_client) - ${MAX_PENDING_CLIENTS} RETURNING client_id`,
    iso(-PENDING_CLIENT_TTL_MS)).toArray();
  for (const { client_id } of old) sql.exec("DELETE FROM oauth_client WHERE client_id = ?", client_id);
  return clientId;
}

export function getClient(sql: SqlStorage, clientId: string): { clientName: string; redirectUris: string[] } | null {
  const row = sql.exec("SELECT * FROM oauth_client WHERE client_id = ?", clientId).toArray()[0];
  return row ? { clientName: String(row.client_name ?? "An MCP client"), redirectUris: JSON.parse(String(row.redirect_uris)) } : null;
}

/**
 * Records an approved sign-in and its one-time code. A new name creates the agent, its first inbox and its access to
 * that domain. With isExisting, a new agent always gets that inbox, under another name if the name is in use.
 * Changes nothing when the address is not free ("taken"), or when the sign-in needs the connect window and it is not
 * open ("closed"). One window allows one connection.
 */
export function approveSignIn(sql: SqlStorage, s: SignIn): "ok" | "taken" | "closed" {
  if (s.needsWindow && !sql.exec("SELECT 1 FROM connect_window WHERE expires_at > ?", now()).toArray().length) return "closed";
  const agentNamed = (n: string) => sql.exec("SELECT agent_id FROM account WHERE name = ?", n).toArray()[0]?.agent_id;
  let name = s.name;
  if (s.isExisting) for (let i = 2; agentNamed(name); i++) name = `${s.name.slice(0, 60)}-${i}`;
  let agentId = agentNamed(name);
  if (!agentId) {
    const inboxId = `${s.name}@${s.domain}`;
    const inbox = sql.exec("SELECT owner FROM inbox WHERE inbox_id = ?", inboxId).toArray()[0];
    if (inbox && (inbox.owner || !s.isExisting)) return "taken";
    agentId = crypto.randomUUID();
    sql.exec("INSERT INTO account (agent_id, name, created_at) VALUES (?, ?, ?)", agentId, name, now());
    sql.exec("INSERT INTO inbox (inbox_id, display_name, created_at, owner) VALUES (?, ?, ?, ?) ON CONFLICT (inbox_id) DO UPDATE SET owner = excluded.owner", inboxId, name, now(), agentId);
    sql.exec("INSERT OR IGNORE INTO domain_access (agent_id, domain, created_at) VALUES (?, ?, ?)", agentId, s.domain, now());
  }
  if (s.needsWindow) sql.exec("DELETE FROM connect_window");
  sql.exec("DELETE FROM pending_client WHERE client_id = ?", s.clientId);
  const requestId = crypto.randomUUID();
  sql.exec("DELETE FROM oauth_request WHERE expires_at < ?", now());
  sql.exec(
    `INSERT INTO oauth_request (request_id, client_id, redirect_uri, code_challenge, agent_name, approval_hash, status, agent_id, code_hash, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?1, 'issued', ?6, ?7, ?8)`,
    requestId, s.clientId, s.redirectUri, s.codeChallenge, name, agentId, s.codeHash, iso(CODE_TTL_MS));
  return "ok";
}

/** Changes only the name. Everything an agent has hangs on its ID, so its inboxes, apps and mail stay. False when another agent has the name. */
export function renameAgent(sql: SqlStorage, agentId: string, name: string): boolean {
  if (sql.exec("SELECT 1 FROM account WHERE name = ? AND agent_id != ?", name, agentId).toArray().length) return false;
  if (!sql.exec("UPDATE account SET name = ? WHERE agent_id = ? RETURNING 1", name, agentId).toArray().length) throw new Error("This agent no longer exists.");
  return true;
}

/** Lets the owner approve one sign-in from a website in the next 10 minutes. */
export function openConnectWindow(sql: SqlStorage): void {
  sql.exec("INSERT OR REPLACE INTO connect_window (id, expires_at) VALUES (1, ?)", iso(CONNECT_WINDOW_MS));
}

/** Redeems an authorization code. Returns what the token endpoint must still verify (PKCE, redirect). */
export function redeemCode(sql: SqlStorage, codeHash: string) {
  const row = sql
    .exec("SELECT * FROM oauth_request WHERE code_hash = ? AND status = 'issued' AND expires_at > ?", codeHash, now())
    .toArray()[0];
  if (!row) return null;
  sql.exec("UPDATE oauth_request SET status = 'used' WHERE request_id = ?", row.request_id);
  return {
    clientId: String(row.client_id), redirectUri: String(row.redirect_uri), codeChallenge: String(row.code_challenge), agentId: String(row.agent_id),
  };
}

export function storeTokens(sql: SqlStorage, agentId: string, clientId: string, accessHash: string, refreshHash: string): number {
  sql.exec("INSERT INTO oauth_token (token_hash, kind, agent_id, client_id, expires_at) VALUES (?, 'access', ?, ?, ?)", accessHash, agentId, clientId, iso(ACCESS_TTL_MS));
  sql.exec("INSERT INTO oauth_token (token_hash, kind, agent_id, client_id, expires_at) VALUES (?, 'refresh', ?, ?, ?)", refreshHash, agentId, clientId, iso(REFRESH_TTL_MS));
  sql.exec("DELETE FROM oauth_token WHERE expires_at < ?", now());
  return ACCESS_TTL_MS / 1000;
}

/**
 * Spends a refresh token (they rotate on every use). A spent one that comes back later means that two parties hold it, and
 * one may have stolen it. So the app is signed out of that agent, and the owner must approve it again.
 */
export function useRefreshToken(sql: SqlStorage, refreshHash: string, clientId: string): string | null {
  const row = sql
    .exec("SELECT agent_id, expires_at FROM oauth_token WHERE token_hash = ? AND kind = 'refresh' AND client_id = ? AND expires_at > ?", refreshHash, clientId, now())
    .toArray()[0];
  if (!row) {
    const spent = sql.exec("SELECT agent_id, client_id FROM spent_refresh WHERE token_hash = ? AND spent_at < ?", refreshHash, iso(-REUSE_GRACE_MS)).toArray()[0];
    if (spent) {
      console.warn("spent refresh token came back, app signed out", { agent_id: spent.agent_id, client_id: spent.client_id });
      sql.exec("DELETE FROM oauth_token WHERE agent_id = ? AND client_id = ?", spent.agent_id, spent.client_id);
      // Once is enough: the app may sign in again under the same client ID.
      sql.exec("DELETE FROM spent_refresh WHERE agent_id = ? AND client_id = ?", spent.agent_id, spent.client_id);
    }
    return null;
  }
  sql.exec("DELETE FROM oauth_token WHERE token_hash = ?", refreshHash);
  sql.exec("DELETE FROM spent_refresh WHERE expires_at < ?", now());
  sql.exec("INSERT INTO spent_refresh (token_hash, agent_id, client_id, spent_at, expires_at) VALUES (?, ?, ?, ?, ?)", refreshHash, row.agent_id, clientId, now(), row.expires_at);
  return String(row.agent_id);
}

/** An app signed in as an agent. The app chose its own name. Codes went to one of `sites`, so a website there is better proof. */
export interface App {
  clientId: string;
  name: string;
  sites: string[];
  /** When it last signed in or renewed its access. */
  renewedAt: string;
}

/** The apps signed in as each agent, the last renewed first. */
export function appsByAgent(sql: SqlStorage): Map<string, App[]> {
  const apps = new Map<string, App[]>();
  const rows = sql.exec(
    `SELECT t.agent_id, t.client_id, MAX(t.expires_at) AS expires_at, c.client_name, c.redirect_uris
     FROM oauth_token t LEFT JOIN oauth_client c USING (client_id) WHERE t.kind = 'refresh' AND t.expires_at > ?
     GROUP BY t.agent_id, t.client_id ORDER BY expires_at DESC`, now());
  for (const r of rows.toArray()) {
    const uris = JSON.parse(String(r.redirect_uris ?? "[]")) as string[];
    const app = {
      clientId: String(r.client_id), name: String(r.client_name || "An MCP client"), sites: [...new Set(uris.map((u) => new URL(u).hostname))],
      renewedAt: new Date(Date.parse(String(r.expires_at)) - REFRESH_TTL_MS).toISOString(),
    };
    apps.set(String(r.agent_id), [...(apps.get(String(r.agent_id)) ?? []), app]);
  }
  return apps;
}

/** Signs one app out of an agent. It can only come back through a sign-in the owner approves. */
export function disconnectApp(sql: SqlStorage, agentId: string, clientId: string): void {
  for (const table of ["oauth_token", "oauth_request", "spent_refresh"]) sql.exec(`DELETE FROM ${table} WHERE agent_id = ? AND client_id = ?`, agentId, clientId);
}

export function agentByAccessToken(sql: SqlStorage, accessHash: string): Agent | null {
  const row = sql
    .exec(
      `SELECT a.agent_id, a.name FROM oauth_token t JOIN account a USING (agent_id)
       WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > ?`, accessHash, now())
    .toArray()[0];
  if (!row) return null;
  sql.exec("UPDATE account SET last_seen = ? WHERE agent_id = ?", now(), row.agent_id);
  return { agentId: String(row.agent_id), name: String(row.name) };
}
