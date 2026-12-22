// Storage for attachment bookkeeping. File content lives in R2; these tables track uploads not yet sent and
// one-time upload and download links. A file is deleted from R2 once no message, held message or upload uses it.

import type { Attachment } from "./types";

export const FILE_SCHEMA = `
CREATE TABLE IF NOT EXISTS upload (attachment_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, filename TEXT NOT NULL,
  content_type TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS file_token (token_hash TEXT PRIMARY KEY, agent_id TEXT NOT NULL, attachment_id TEXT,
  expires_at TEXT NOT NULL);`;

/** Uploads not attached to any message within this time are deleted. */
const UPLOAD_TTL_MS = 24 * 3600 * 1000;
export const LINK_TTL_MS = 3600 * 1000;

const now = () => new Date().toISOString();

export function addUpload(sql: SqlStorage, agentId: string, a: Attachment): void {
  sql.exec("INSERT INTO upload (attachment_id, agent_id, filename, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    a.attachment_id, agentId, a.filename, a.content_type, a.size, now());
}

/** A message or held message now uses these files, so they no longer expire as uploads. */
export function claimUploads(sql: SqlStorage, ids: string[]): void {
  sql.exec("DELETE FROM upload WHERE attachment_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
}

/** A file this agent may attach: its own upload, or a file on a message in one of its inboxes. */
export function attachmentFor(sql: SqlStorage, agentId: string, attachmentId: string): Attachment | null {
  const upload = sql.exec("SELECT attachment_id, filename, content_type, size FROM upload WHERE attachment_id = ? AND agent_id = ?",
    attachmentId, agentId).toArray()[0];
  if (upload) return { ...upload, size: Number(upload.size) } as unknown as Attachment;
  const row = sql.exec(
    `SELECT j.value FROM message m JOIN inbox i USING (inbox_id), json_each(m.attachments) j
     WHERE i.owner = ? AND json_extract(j.value, '$.attachment_id') = ? LIMIT 1`, agentId, attachmentId).toArray()[0];
  return row ? JSON.parse(String(row.value)) : null;
}

/** One file on one message, or null. */
export function attachmentOf(sql: SqlStorage, inboxId: string, messageId: string, attachmentId: string): Attachment | null {
  const row = sql.exec(
    `SELECT j.value FROM message m, json_each(m.attachments) j
     WHERE m.inbox_id = ? AND m.message_id = ? AND json_extract(j.value, '$.attachment_id') = ?`, inboxId, messageId, attachmentId).toArray()[0];
  return row ? JSON.parse(String(row.value)) : null;
}

/** A one-time upload link (attachmentId null) or a download link for one file. */
export function createFileToken(sql: SqlStorage, tokenHash: string, agentId: string, attachmentId: string | null): string {
  sql.exec("DELETE FROM file_token WHERE expires_at < ?", now());
  const expiresAt = new Date(Date.now() + LINK_TTL_MS).toISOString();
  sql.exec("INSERT INTO file_token (token_hash, agent_id, attachment_id, expires_at) VALUES (?, ?, ?, ?)", tokenHash, agentId, attachmentId, expiresAt);
  return expiresAt;
}

/** Spends an upload link. Returns the agent it was issued to, or null. */
export function useUploadToken(sql: SqlStorage, tokenHash: string): string | null {
  const row = sql.exec("DELETE FROM file_token WHERE token_hash = ? AND attachment_id IS NULL AND expires_at > ? RETURNING agent_id",
    tokenHash, now()).toArray()[0];
  return row ? String(row.agent_id) : null;
}

/** The file a download link points to, or null. Download links work until they expire. */
export function downloadTarget(sql: SqlStorage, tokenHash: string): string | null {
  const row = sql.exec("SELECT attachment_id FROM file_token WHERE token_hash = ? AND attachment_id IS NOT NULL AND expires_at > ?",
    tokenHash, now()).toArray()[0];
  return row ? String(row.attachment_id) : null;
}

/** Drops stale uploads and expired holds. Returns the files they used, to check with `unreferenced`. */
export function sweep(sql: SqlStorage): string[] {
  const staleUploads = sql.exec("DELETE FROM upload WHERE created_at < ? RETURNING attachment_id",
    new Date(Date.now() - UPLOAD_TTL_MS).toISOString()).toArray().map((r) => String(r.attachment_id));
  const expiredHolds = sql.exec(
    "UPDATE held_message SET status = 'expired' WHERE status = 'held' AND expires_at < ? RETURNING outgoing", now()).toArray()
    .flatMap((r) => (JSON.parse(String(r.outgoing)).attachments ?? []).map((a: Attachment) => a.attachment_id));
  return [...staleUploads, ...expiredHolds];
}

/** The subset of `ids` that no message, waiting held message or upload uses. These can be deleted from R2. */
export function unreferenced(sql: SqlStorage, ids: string[]): string[] {
  if (!ids.length) return [];
  return sql.exec(
    `WITH used(id) AS (
       SELECT json_extract(j.value, '$.attachment_id') FROM message m, json_each(m.attachments) j
       UNION SELECT json_extract(j.value, '$.attachment_id') FROM held_message h, json_each(h.outgoing, '$.attachments') j WHERE h.status = 'held'
       UNION SELECT attachment_id FROM upload)
     SELECT DISTINCT value FROM json_each(?) WHERE value NOT IN (SELECT id FROM used WHERE id IS NOT NULL)`, JSON.stringify(ids))
    .toArray().map((r) => String(r.value));
}
