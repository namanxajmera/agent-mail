// What the owner's mail UI reads. Nothing here changes a message, so an agent's unread mail stays unread.

/**
 * Mail to an address no agent owns is stored under this prefix plus the address. An agent that later gets the
 * address therefore starts with an empty inbox and cannot read the owner's older mail.
 */
export const UNOWNED = "unowned:";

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
 * One page of conversations, newest first. Each row is the newest matching message, with `count` matching ones.
 * Mail between two inboxes here is stored in both. `root`, the first message's ID, joins the copies into one row.
 */
export function findThreads(sql: SqlStorage, q: Query) {
  return sql
    .exec(
      `WITH hit AS (
         SELECT rowid AS id, timestamp, inbox_id, thread_id, COUNT(*) OVER thread AS count,
           ROW_NUMBER() OVER (thread ORDER BY timestamp DESC) AS place
         FROM message WHERE (?1 IS NULL OR inbox_id IN (?1, '${UNOWNED}' || ?1))
           AND (?2 IS NULL OR substr(inbox_id, instr(inbox_id, '@') + 1) = ?2)
           AND (?3 IS NULL OR instr(labels, '"' || ?3 || '"'))
           AND (?4 IS NULL OR instr(lower(subject || ' ' || from_addr || ' ' || to_addrs || ' ' || text), lower(?4)))
         WINDOW thread AS (PARTITION BY inbox_id, thread_id)),
       conversation AS (
         SELECT id, timestamp, count, (SELECT message_id FROM message first WHERE first.inbox_id = hit.inbox_id AND first.thread_id = hit.thread_id
           ORDER BY first.timestamp LIMIT 1) AS root FROM hit WHERE place = 1)
       SELECT m.*, page.count FROM (
         SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY root ORDER BY timestamp DESC) AS copy FROM conversation) WHERE copy = 1
         ORDER BY timestamp DESC LIMIT ${PAGE_SIZE} OFFSET ?5) page
       JOIN message m ON m.rowid = page.id ORDER BY m.timestamp DESC`,
      q.inbox ?? null, q.domain ?? null, q.label ?? null, q.text ?? null, q.offset)
    .toArray();
}

export function threadRows(sql: SqlStorage, inboxId: string, threadId: string) {
  return sql.exec("SELECT * FROM message WHERE inbox_id = ? AND thread_id = ? ORDER BY timestamp", inboxId, threadId).toArray();
}
