// Mail that came while no agent had an address. Only the owner sees it, until the owner gives the address to an agent.

/** Mail to an address no agent owns is stored under this prefix plus the address, where no agent can reach it. */
export const UNOWNED = "unowned:";

/** The two places that can hold an address's mail. A conversation can go on in the other one. */
export function bothParts(inboxId: string): [string, string] {
  const address = inboxId.startsWith(UNOWNED) ? inboxId.slice(UNOWNED.length) : inboxId;
  return [address, UNOWNED + address];
}

/** True when an address has mail that only the owner can read. An agent may then take it only with the owner's approval. */
export function hasOlderMail(sql: SqlStorage, address: string): boolean {
  return sql.exec("SELECT 1 FROM message WHERE inbox_id = ? LIMIT 1", UNOWNED + address).toArray().length > 0;
}

/** Moves the older mail of every address an agent owns into its inbox, so the agent can go on with those conversations. */
export function handOver(sql: SqlStorage): void {
  const waiting = sql.exec(`SELECT inbox_id FROM inbox WHERE owner IS NOT NULL
    AND EXISTS (SELECT 1 FROM message m WHERE m.inbox_id = '${UNOWNED}' || inbox.inbox_id)`).toArray();
  for (const { inbox_id } of waiting) {
    // It counts as read, or wait_for_email would hand months of old mail out as new. IGNORE: the agent may have the same message already.
    const moved = sql.exec(
      `UPDATE OR IGNORE message SET inbox_id = ?1, labels = (SELECT json_group_array(value) FROM json_each(labels) WHERE value != 'unread')
       WHERE inbox_id = '${UNOWNED}' || ?1 RETURNING 1`, inbox_id).toArray().length;
    if (moved) joinThreads(sql, String(inbox_id));
  }
}

/** Joins conversations that were split because a reply came to the agent and the mail it answers was only the owner's. */
function joinThreads(sql: SqlStorage, inboxId: string): void {
  const threadOf = (id: string) => sql.exec("SELECT thread_id FROM message WHERE inbox_id = ? AND message_id = ?", inboxId, id).toArray()[0]?.thread_id;
  const replies = sql.exec("SELECT message_id, in_reply_to, refs FROM message WHERE inbox_id = ? AND (in_reply_to IS NOT NULL OR refs != '[]') ORDER BY timestamp", inboxId).toArray();
  for (const r of replies) {
    const answered = [r.in_reply_to, ...JSON.parse(String(r.refs))].filter(Boolean).map(threadOf).find(Boolean);
    const current = threadOf(String(r.message_id))!;
    if (answered && answered !== current) sql.exec("UPDATE message SET thread_id = ? WHERE inbox_id = ? AND thread_id = ?", answered, inboxId, current);
  }
}
