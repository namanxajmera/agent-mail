// What the owner's mail UI reads. Nothing here changes a message, so an agent's unread mail stays unread.

import { NOTICE } from "./notices";
import { bothParts, UNOWNED } from "./older-mail";

const PAGE_SIZE = 50;

export interface Query {
  /** An address. Finds the mail in its inbox and the mail only the owner has. */
  inbox?: string;
  domain?: string;
  label?: "sent" | "received";
  text?: string;
  offset: number;
}

/** Every address with an inbox or stored mail. agent is null when only the owner reads it, and isOpen is false when it has no inbox. */
export function mailboxes(sql: SqlStorage) {
  return sql
    .exec(`SELECT inbox_id AS address, 1 AS is_open, a.name AS agent FROM inbox LEFT JOIN account a ON a.agent_id = owner
      UNION ALL SELECT DISTINCT substr(inbox_id, ${UNOWNED.length + 1}), 0, NULL FROM message m WHERE substr(inbox_id, 1, ${UNOWNED.length}) = '${UNOWNED}'
        AND NOT EXISTS (SELECT 1 FROM inbox WHERE inbox_id = substr(m.inbox_id, ${UNOWNED.length + 1})) ORDER BY 1`)
    .toArray()
    .map((r) => ({ address: String(r.address), isOpen: !!r.is_open, agent: r.agent ? String(r.agent) : null }));
}

/**
 * One page of conversations, newest first. Each row is the newest matching message, with the `count` of all emails in the
 * conversation, without notices, and the subject of the first one as `title`.
 * A conversation that went on after the owner took the address back from an agent is one row too.
 * Mail between two inboxes here is stored in both. `root`, the first message's ID, joins the copies into one row.
 */
export function findThreads(sql: SqlStorage, q: Query) {
  return sql
    .exec(
      `WITH hit AS (
         SELECT rowid AS id, timestamp, replace(inbox_id, '${UNOWNED}', '') AS address, thread_id,
           ROW_NUMBER() OVER (PARTITION BY replace(inbox_id, '${UNOWNED}', ''), thread_id ORDER BY timestamp DESC) AS place
         FROM message WHERE (?1 IS NULL OR inbox_id IN (?1, '${UNOWNED}' || ?1))
           AND (?2 IS NULL OR substr(inbox_id, instr(inbox_id, '@') + 1) = ?2)
           AND (?3 IS NULL OR instr(labels, '"' || ?3 || '"'))
           AND (?4 IS NULL OR instr(lower(subject || ' ' || from_addr || ' ' || to_addrs || ' ' || cc_addrs || ' ' || ifnull(bcc_addrs, '') || ' ' || text), lower(?4)))
           -- A notice shows inside its conversation. It gets a row only when it has none.
           AND NOT (instr(labels, '"${NOTICE}"') AND EXISTS (SELECT 1 FROM message about WHERE about.thread_id = message.thread_id
             AND about.inbox_id IN (replace(message.inbox_id, '${UNOWNED}', ''), '${UNOWNED}' || replace(message.inbox_id, '${UNOWNED}', ''))
             AND NOT instr(about.labels, '"${NOTICE}"')))),
       conversation AS (
         SELECT id, timestamp, address, thread_id, (SELECT message_id FROM message first WHERE first.inbox_id IN (hit.address, '${UNOWNED}' || hit.address)
           AND first.thread_id = hit.thread_id
           ORDER BY first.timestamp LIMIT 1) AS root FROM hit WHERE place = 1)
       SELECT m.*, (SELECT MAX(COUNT(*), 1) FROM message c WHERE c.inbox_id IN (page.address, '${UNOWNED}' || page.address)
         AND c.thread_id = page.thread_id AND NOT instr(c.labels, '"${NOTICE}"')) AS count,
         (SELECT subject FROM message t WHERE t.inbox_id IN (page.address, '${UNOWNED}' || page.address) AND t.thread_id = page.thread_id
           AND NOT instr(t.labels, '"${NOTICE}"') ORDER BY t.timestamp LIMIT 1) AS title FROM (
         SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY root ORDER BY timestamp DESC) AS copy FROM conversation) WHERE copy = 1
         ORDER BY timestamp DESC LIMIT ${PAGE_SIZE} OFFSET ?5) page
       JOIN message m ON m.rowid = page.id ORDER BY m.timestamp DESC`,
      q.inbox ?? null, q.domain ?? null, q.label ?? null, q.text ?? null, q.offset)
    .toArray();
}

/** sent_bcc: only the sender's copy says who got a blind copy, but the owner may be reading a recipient's. */
export function threadRows(sql: SqlStorage, inboxId: string, threadId: string) {
  return sql.exec(
    `SELECT *, (SELECT bcc_addrs FROM message sent WHERE sent.inbox_id IN (m.from_addr, '${UNOWNED}' || m.from_addr)
    AND sent.message_id = m.message_id AND bcc_addrs IS NOT NULL) AS sent_bcc
    FROM message m WHERE inbox_id IN (?, ?) AND thread_id = ? ORDER BY timestamp`,
    ...bothParts(inboxId), threadId).toArray();
}
