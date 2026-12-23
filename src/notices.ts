// Notices from agent-mail about an agent's email: the owner sent or blocked it. The agent gets each as an email. The owner
// sees it as a small note in the conversation it is about, or as a row of its own when there is no conversation.

import { bareAddress, SENDER_NAME } from "./inbound";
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

/**
 * Fills in who got a blind copy of emails sent before that was stored. The notice names every recipient, so whoever is
 * not in To or CC got one. Skips an email when the notice does not name all of its To and CC, or names something else.
 */
export function fillOldBcc(sql: SqlStorage): void {
  const pairs = sql.exec(
    `SELECT n.text, m.rowid AS id, m.to_addrs, m.cc_addrs FROM message n JOIN message m ON m.inbox_id = n.inbox_id AND m.thread_id = n.thread_id
       AND n.subject = 'Sent: ' || m.subject AND unixepoch(n.timestamp) - unixepoch(m.timestamp) BETWEEN 0 AND 60
     WHERE instr(n.labels, '"${NOTICE}"') AND instr(m.labels, '"sent"') AND m.bcc_addrs IS NULL`).toArray();
  const lower = (list: string[]) => list.map((a) => bareAddress(a).toLowerCase());
  for (const p of pairs) {
    const named = lower(String(p.text).match(/your email to (.*)\. It has been sent/s)?.[1].split(", ") ?? []);
    const shown = lower([...JSON.parse(String(p.to_addrs)), ...JSON.parse(String(p.cc_addrs))]);
    const isWhole = named.every((a) => /^[^\s@<>]+@[^\s@<>]+$/.test(a)) && shown.every((a) => named.includes(a));
    // Two emails with one subject within a minute: only one of them fits the notice's names.
    const isOnly = pairs.filter((o) => o.text === p.text && o.id !== p.id && lower([...JSON.parse(String(o.to_addrs)), ...JSON.parse(String(o.cc_addrs))]).every((a) => named.includes(a))).length === 0;
    const bcc = [...new Set(named)].filter((a) => !shown.includes(a));
    if (isWhole && isOnly && bcc.length) sql.exec("UPDATE message SET bcc_addrs = ? WHERE rowid = ?", JSON.stringify(bcc), p.id);
  }
}
