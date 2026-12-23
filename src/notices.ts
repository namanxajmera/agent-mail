// Notices from agent-mail about an agent's email: the owner sent or blocked it. The agent gets each as an email. The owner
// sees it as a small note in the conversation it is about, or as a row of its own when there is no conversation.

import { SENDER_NAME } from "./inbound";
import { threadBySubject } from "./threads";

/** Label of a message that agent-mail wrote itself. Mail from outside never has it. */
export const NOTICE = "notice";

/** Labels notices stored before the label existed, and moves each to the conversation it is about. */
export function placeOldNotices(sql: SqlStorage): void {
  // Only mail written here has sender_auth internal, and no agent can take the name agent-mail.
  const notices = sql.exec(
    `SELECT rowid AS id, inbox_id, message_id, subject, text, timestamp, thread_id FROM message
     WHERE substr(from_addr, 1, ${SENDER_NAME.length + 1}) = '${SENDER_NAME}@' AND sender_auth = 'internal' AND NOT instr(labels, '"${NOTICE}"')`).toArray();
  for (const n of notices) {
    const [, decision, subject] = String(n.subject).match(/^(Sent|Blocked): (.*)$/s) ?? [];
    const later = (ms: number) => new Date(Date.parse(String(n.timestamp)) + ms).toISOString();
    let thread: unknown = null;
    if (decision === "Sent") {
      // The notice follows its email within moments.
      thread = sql.exec(`SELECT thread_id FROM message WHERE inbox_id = ? AND timestamp BETWEEN ? AND ? AND subject = ? AND instr(labels, '"sent"')
        ORDER BY timestamp DESC LIMIT 1`, n.inbox_id, later(-60_000), n.timestamp, subject).toArray()[0]?.thread_id;
    } else if (decision) {
      const to = String(n.text).match(/your email to (.*)\. Do not send it again/s)?.[1].split(", ").filter((a) => a.includes("@")) ?? [];
      // A blocked email is often sent again in better words soon after, so that one counts too.
      thread = threadBySubject(sql, { inbox_id: String(n.inbox_id), message_id: String(n.message_id), from: "", to, subject, labels: ["sent"], timestamp: later(24 * 3600_000) });
    }
    sql.exec("UPDATE message SET labels = json_insert(labels, '$[#]', ?), thread_id = ? WHERE rowid = ?", NOTICE, String(thread ?? n.thread_id), n.id);
  }
}
