// Storage for the owner's safety controls: which outside addresses each agent may email, messages held
// for the owner's approval, a daily outside-send counter, which domains each agent may create inboxes on, and
// actions that wait for the owner (OwnerAction), and the domains where the owner chose whether every outside email waits. The approval_hash columns are left from emailed approval links:
// they repeat the row's ID.

import { appsByAgent } from "./oauth-store";

export const GUARD_SCHEMA = `
CREATE TABLE IF NOT EXISTS allowed_recipient (agent_id TEXT NOT NULL, address TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, address));
CREATE TABLE IF NOT EXISTS held_message (hold_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, outgoing TEXT NOT NULL,
  new_recipients TEXT NOT NULL, approval_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS send_log (agent_id TEXT NOT NULL, sent_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS send_log_by_agent ON send_log (agent_id, sent_at);
CREATE TABLE IF NOT EXISTS domain_access (agent_id TEXT NOT NULL, domain TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, domain));
CREATE TABLE IF NOT EXISTS owner_request (request_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, action TEXT NOT NULL,
  approval_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS domain_approval (domain TEXT PRIMARY KEY, every_send INTEGER NOT NULL, changed_at TEXT NOT NULL);`;

const HOLD_TTL_MS = 7 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

const now = () => new Date().toISOString();

/** The subset of `addresses` this agent has not been allowed to email yet. */
export function notAllowed(sql: SqlStorage, agentId: string, addresses: string[]): string[] {
  const allowed = new Set(
    sql.exec("SELECT address FROM allowed_recipient WHERE agent_id = ?", agentId).toArray().map((r) => String(r.address)),
  );
  return [...new Set(addresses)].filter((a) => !allowed.has(a));
}

export function allow(sql: SqlStorage, agentId: string, addresses: string[]): void {
  for (const a of addresses) sql.exec("INSERT OR IGNORE INTO allowed_recipient (agent_id, address, created_at) VALUES (?, ?, ?)", agentId, a, now());
}

/** The agent's next email to this address waits for the owner again. */
export function disallow(sql: SqlStorage, agentId: string, address: string): void {
  sql.exec("DELETE FROM allowed_recipient WHERE agent_id = ? AND address = ?", agentId, address);
}

/** The owner's choice per domain: true when every outside email waits. A domain the owner never set is not in here. */
export function approvalChoices(sql: SqlStorage): Record<string, boolean> {
  return Object.fromEntries(sql.exec("SELECT domain, every_send FROM domain_approval").toArray().map((r) => [String(r.domain), !!r.every_send]));
}

export function chooseApproval(sql: SqlStorage, domain: string, isEverySend: boolean): void {
  sql.exec("INSERT OR REPLACE INTO domain_approval (domain, every_send, changed_at) VALUES (?, ?, ?)", domain, isEverySend ? 1 : 0, now());
}

export function hold(sql: SqlStorage, agentId: string, outgoing: object, newRecipients: string[]): string {
  const holdId = crypto.randomUUID();
  sql.exec(
    "INSERT INTO held_message (hold_id, agent_id, outgoing, new_recipients, approval_hash, status, expires_at) VALUES (?1, ?2, ?3, ?4, ?1, 'held', ?5)",
    holdId, agentId, JSON.stringify(outgoing), JSON.stringify(newRecipients), new Date(Date.now() + HOLD_TTL_MS).toISOString(),
  );
  return holdId;
}

/** Emails waiting for the owner, oldest first. */
export function heldMessages(sql: SqlStorage) {
  return sql
    .exec("SELECT h.*, a.name FROM held_message h JOIN account a USING (agent_id) WHERE h.status = 'held' AND h.expires_at > ? ORDER BY h.expires_at", now())
    .toArray()
    .map((row) => ({
      holdId: String(row.hold_id),
      agentId: String(row.agent_id),
      agentName: String(row.name),
      outgoingJson: String(row.outgoing),
      newRecipients: JSON.parse(String(row.new_recipients)) as string[],
    }));
}

/** Moves a hold from one status to another. False when it was not in `from`, so two presses cannot send twice. */
export function moveHold(sql: SqlStorage, holdId: string, from: "held" | "sent", to: "held" | "sent" | "blocked"): boolean {
  return sql.exec("UPDATE held_message SET status = ? WHERE hold_id = ? AND status = ? RETURNING 1", to, holdId, from).toArray().length > 0;
}

/** Counts an outside send before it goes out, so sends at the same moment cannot pass the limit together. Null when the limit is reached. */
export function reserveExternalSend(sql: SqlStorage, agentId: string, limit: number | null): number | null {
  sql.exec("DELETE FROM send_log WHERE sent_at < ?", new Date(Date.now() - DAY_MS).toISOString());
  if (limit !== null && externalSendsToday(sql, agentId) >= limit) return null;
  return Number(sql.exec("INSERT INTO send_log (agent_id, sent_at) VALUES (?, ?) RETURNING rowid AS id", agentId, now()).one().id);
}

/** Gives back the count of a send that failed. */
export function releaseExternalSend(sql: SqlStorage, id: number): void {
  sql.exec("DELETE FROM send_log WHERE rowid = ?", id);
}

export function externalSendsToday(sql: SqlStorage, agentId: string): number {
  const since = new Date(Date.now() - DAY_MS).toISOString();
  return Number(sql.exec("SELECT COUNT(*) AS n FROM send_log WHERE agent_id = ? AND sent_at > ?", agentId, since).one().n);
}

/**
 * True when the agent may create inboxes on this domain: the owner granted it, or the agent already has an inbox
 * there. The second case covers agents from before grants existed.
 */
export function hasDomain(sql: SqlStorage, agentId: string, domain: string): boolean {
  return sql.exec(
    `SELECT 1 FROM domain_access WHERE agent_id = ?1 AND domain = ?2
     UNION SELECT 1 FROM inbox WHERE owner = ?1 AND substr(inbox_id, instr(inbox_id, '@') + 1) = ?2`, agentId, domain).toArray().length > 0;
}

export function grantDomain(sql: SqlStorage, agentId: string, domain: string): void {
  sql.exec("INSERT OR IGNORE INTO domain_access (agent_id, domain, created_at) VALUES (?, ?, ?)", agentId, domain, now());
}

/**
 * Ends what an agent still has from an inbox it lost: webhooks, emails waiting to be sent, and the right to add inboxes
 * on a domain it has none left on.
 */
export function cutAccess(sql: SqlStorage, agentId: string, inboxId: string): void {
  sql.exec(
    `UPDATE webhook SET inbox_ids = (SELECT json_group_array(value) FROM json_each(inbox_ids) WHERE value != ?1)
     WHERE inbox_ids LIKE '%' || ?1 || '%'`, inboxId);
  sql.exec("DELETE FROM webhook WHERE inbox_ids = '[]'");
  sql.exec("UPDATE held_message SET status = 'blocked' WHERE status = 'held' AND agent_id = ? AND json_extract(outgoing, '$.inbox_id') = ?", agentId, inboxId);
  sql.exec(
    `DELETE FROM domain_access WHERE agent_id = ?1 AND domain = ?2
     AND NOT EXISTS (SELECT 1 FROM inbox WHERE owner = ?1 AND substr(inbox_id, instr(inbox_id, '@') + 1) = ?2)`, agentId, inboxId.split("@")[1]);
}

/** Something an agent may do only with the owner's approval. */
export type OwnerAction =
  | { kind: "create_inbox"; inboxId: string; displayName?: string }
  | { kind: "delete_inbox"; inboxId: string }
  | { kind: "create_webhook"; url: string; inboxIds: string[]; headers?: Record<string, string> };

const MAX_OPEN_REQUESTS = 5;

/** Records a request for the owner. Refuses a repeat of one still open, and more than 5 open per agent, so an agent cannot flood the owner. */
export function requestAction(sql: SqlStorage, agentId: string, action: OwnerAction): string {
  const open = sql.exec("SELECT action FROM owner_request WHERE agent_id = ? AND status = 'waiting' AND expires_at > ?", agentId, now())
    .toArray().map((r) => String(r.action));
  const json = JSON.stringify(action);
  if (open.includes(json)) throw new Error("You already asked for this. Wait for the owner's decision; it arrives as an email from agent-mail.");
  if (open.length >= MAX_OPEN_REQUESTS) throw new Error(`${MAX_OPEN_REQUESTS} of your requests wait for the owner. Wait for decisions before you ask again.`);
  const requestId = crypto.randomUUID();
  sql.exec(
    "INSERT INTO owner_request (request_id, agent_id, action, approval_hash, status, expires_at) VALUES (?1, ?2, ?3, ?1, 'waiting', ?4)",
    requestId, agentId, json, new Date(Date.now() + HOLD_TTL_MS).toISOString(),
  );
  return requestId;
}

/** Agent requests waiting for the owner, oldest first. */
export function ownerRequests(sql: SqlStorage) {
  return sql
    .exec(`SELECT r.*, a.name FROM owner_request r JOIN account a USING (agent_id)
       WHERE r.status = 'waiting' AND r.expires_at > ? ORDER BY r.expires_at`, now())
    .toArray()
    .map((row) => ({ requestId: String(row.request_id), agentId: String(row.agent_id), agentName: String(row.name), action: JSON.parse(String(row.action)) as OwnerAction }));
}

/** False when the request was already closed. */
export function closeOwnerRequest(sql: SqlStorage, requestId: string, status: "approved" | "denied"): boolean {
  return sql.exec("UPDATE owner_request SET status = ? WHERE request_id = ? AND status = 'waiting' RETURNING 1", status, requestId).toArray().length > 0;
}

/** Agents with their inboxes and the apps signed in as them, for the owner's agents page. */
export function agentOverview(sql: SqlStorage) {
  const apps = appsByAgent(sql);
  return sql
    .exec(
      `SELECT a.agent_id, a.name, a.last_seen,
        (SELECT json_group_array(inbox_id) FROM inbox WHERE owner = a.agent_id) AS inboxes,
        (SELECT json_group_array(address) FROM (SELECT address FROM allowed_recipient WHERE agent_id = a.agent_id ORDER BY address)) AS allowed,
        (SELECT COUNT(*) FROM message m JOIN inbox i USING (inbox_id) WHERE i.owner = a.agent_id AND m.labels LIKE '%"unread"%') AS unread,
        (SELECT MAX(m.timestamp) FROM message m JOIN inbox i USING (inbox_id) WHERE i.owner = a.agent_id AND m.labels LIKE '%"received"%') AS last_received,
        (SELECT MAX(m.timestamp) FROM message m JOIN inbox i USING (inbox_id) WHERE i.owner = a.agent_id AND m.labels LIKE '%"sent"%') AS last_sent,
        (SELECT json_group_array(json_object('url', w.url, 'status', w.last_status, 'at', w.last_at)) FROM webhook w WHERE w.owner = a.agent_id) AS webhooks
       FROM account a ORDER BY a.name`)
    .toArray()
    .map((r) => ({
      agentId: String(r.agent_id),
      name: String(r.name),
      inboxes: JSON.parse(String(r.inboxes)) as string[],
      allowed: JSON.parse(String(r.allowed)) as string[],
      apps: apps.get(String(r.agent_id)) ?? [],
      lastSeen: r.last_seen ? String(r.last_seen) : null,
      unread: Number(r.unread),
      lastReceived: r.last_received ? String(r.last_received) : null,
      lastSent: r.last_sent ? String(r.last_sent) : null,
      webhooks: JSON.parse(String(r.webhooks)) as { url: string; status: number | null; at: string | null }[],
    }));
}

/** Signs the agent out of every app, and ends its unused sign-in codes and file links. It can only come back through a sign-in the owner approves. */
export function disconnectAgent(sql: SqlStorage, agentId: string): void {
  sql.exec("DELETE FROM oauth_token WHERE agent_id = ?", agentId);
  sql.exec("DELETE FROM oauth_request WHERE agent_id = ?", agentId);
  sql.exec("DELETE FROM file_token WHERE agent_id = ?", agentId);
}

/** Deletes an agent that has no inboxes left, with all it was allowed to do and all it waits for. */
export function deleteAgent(sql: SqlStorage, agentId: string): void {
  disconnectAgent(sql, agentId);
  sql.exec("UPDATE held_message SET status = 'blocked' WHERE status = 'held' AND agent_id = ?", agentId);
  sql.exec("DELETE FROM webhook WHERE owner = ?", agentId);
  for (const table of ["owner_request", "allowed_recipient", "domain_access", "account"]) sql.exec(`DELETE FROM ${table} WHERE agent_id = ?`, agentId);
}
