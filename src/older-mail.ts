// Mail that came while no agent had an address. Only the owner sees it, until the owner gives the address to an agent.

import { joinThreads } from "./threads";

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
    // A reply may have come to the agent while the mail it answers was only the owner's.
    if (moved) joinThreads(sql, String(inbox_id));
  }
}
