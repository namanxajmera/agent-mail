// Which conversation a message belongs to. A reply names the emails it answers. When it does not, or none of them is
// here, the subject and the person decide, as in Gmail.

import { normalizeAddress } from "./inbound";
import { bothParts } from "./older-mail";
import type { NewMessage } from "./types";

export type Reply = Pick<NewMessage, "message_id" | "inbox_id" | "from" | "to" | "subject" | "labels" | "in_reply_to" | "references" | "sender_auth"> & { timestamp: string };

/** Raise this when the rules below change, so that stored mail is joined again. */
export const RULES = 2;

const REPLY_PREFIX = /^\s*((re|aw|sv|antw)(\[\d+\])?\s*:\s*)+/i;
/** A reply without a link to the conversation joins it only this long after the last email with that person. */
const WINDOW_MS = 30 * 24 * 3600_000;

/** The thread of the first of these messages that is stored, also in the mail only the owner can read. */
export function threadOf(sql: SqlStorage, inboxId: string, ids: (string | undefined)[]): string | null {
  for (const id of ids) {
    if (!id) continue;
    const row = sql.exec("SELECT thread_id FROM message WHERE inbox_id IN (?, ?) AND message_id = ?", ...bothParts(inboxId), id).toArray()[0];
    if (row) return String(row.thread_id);
  }
  return null;
}

/** The conversation a new message goes on with, or null when it starts one. */
export function conversationOf(sql: SqlStorage, m: Reply): string | null {
  return threadOf(sql, m.inbox_id, [m.in_reply_to, ...(m.references ?? [])]) ?? threadBySubject(sql, m);
}

/**
 * Newsletters and receipts repeat a subject, so only a "Re:" counts, and only with the same person. A sender must be
 * verified, or a forged one could slip into a conversation. An email sent from here also joins one with an unverified
 * sender, because the reply was meant for it, but a verified one with the same subject and address goes first.
 */
export function threadBySubject(sql: SqlStorage, m: Reply): string | null {
  const subject = m.subject.replace(REPLY_PREFIX, "").trim();
  if (!subject || !REPLY_PREFIX.test(m.subject)) return null;
  const people = new Set((isSent(m.labels) ? m.to : isVerified(m.sender_auth ?? "internal") ? [m.from] : []).map(normalizeAddress));
  if (!people.size) return null;
  const earlier = sql.exec(
    `SELECT thread_id, subject, labels, from_addr, to_addrs, cc_addrs, sender_auth FROM message
     WHERE inbox_id IN (?, ?) AND timestamp BETWEEN ? AND ? AND message_id != ? AND substr(subject, -length(?6)) = ?6 ORDER BY timestamp DESC`,
    ...bothParts(m.inbox_id), new Date(Date.parse(m.timestamp) - WINDOW_MS).toISOString(), m.timestamp, m.message_id, subject);
  let unverified: string | null = null;
  for (const e of earlier) {
    if (String(e.subject).replace(REPLY_PREFIX, "").trim() !== subject) continue;
    const wasSent = isSent(JSON.parse(String(e.labels)));
    // Someone in CC can answer an email, but a new one to them does not go on with an email to somebody else.
    const others: string[] = wasSent ? [...JSON.parse(String(e.to_addrs)), ...(isSent(m.labels) ? [] : JSON.parse(String(e.cc_addrs)))] : [String(e.from_addr)];
    if (!others.some((a) => people.has(normalizeAddress(a)))) continue;
    if (wasSent || isVerified(e.sender_auth)) return String(e.thread_id);
    if (isSent(m.labels)) unverified ??= String(e.thread_id);
  }
  return unverified;
}

const isSent = (labels: string[]) => labels.includes("sent");
const isVerified = (auth: unknown) => auth === "internal" || auth === "pass";

/** Joins stored conversations of one address that belong together but were split. */
export function joinThreads(sql: SqlStorage, inboxId: string): void {
  const parts = bothParts(inboxId);
  const rows = sql.exec(
    `SELECT message_id, labels, timestamp, from_addr, to_addrs, subject, in_reply_to, refs, sender_auth FROM message
     WHERE inbox_id IN (?, ?) ORDER BY timestamp`, ...parts).toArray();
  for (const r of rows) {
    const id = String(r.message_id);
    const thread = conversationOf(sql, {
      inbox_id: inboxId, message_id: id, labels: JSON.parse(String(r.labels)), timestamp: String(r.timestamp), from: String(r.from_addr),
      to: JSON.parse(String(r.to_addrs)), subject: String(r.subject), in_reply_to: r.in_reply_to ? String(r.in_reply_to) : undefined,
      references: JSON.parse(String(r.refs)), sender_auth: (r.sender_auth ?? "none") as NewMessage["sender_auth"],
    });
    const current = threadOf(sql, inboxId, [id]);
    if (thread && thread !== current) sql.exec("UPDATE message SET thread_id = ? WHERE inbox_id IN (?, ?) AND thread_id = ?", thread, ...parts, current);
  }
}

/** Does that for every address. */
export function joinAllThreads(sql: SqlStorage): void {
  const addresses = new Set(sql.exec("SELECT DISTINCT inbox_id FROM message").toArray().map((r) => bothParts(String(r.inbox_id))[0]));
  for (const address of addresses) joinThreads(sql, address);
}
