import { encodeBase64 } from "./attachments";
import { SENDER_NAME } from "./inbound";
import { NOTICE } from "./notices";
import type { Env } from "./types";

/** Emails the owner. Every email links to the agents page, the owner's kill switch. */
export async function emailOwner(env: Env, origin: string, subject: string, text: string,
  files: { filename: string; type: string; text: string }[] = []): Promise<void> {
  if (!env.OWNER_EMAIL) throw new Error("This server cannot email its owner: OWNER_EMAIL is not set");
  await env.EMAIL.send({
    from: `${SENDER_NAME}@${env.DOMAIN}`,
    to: env.OWNER_EMAIL,
    subject,
    text: `${text}\n\n--\nDisconnect any agent: ${origin}/#agents`,
    ...(files.length && { attachments: files.map((f) => (
      { disposition: "attachment" as const, filename: f.filename, type: f.type, content: encodeBase64(new TextEncoder().encode(f.text)) })) }),
  });
}

/**
 * Drops a notice from agent-mail into an agent's inbox, which also wakes its wait_for_email. With the ID of the thread it
 * is about, the owner sees it as a small note in that conversation.
 */
export async function notifyAgent(env: Env, inboxId: string, subject: string, text: string, threadId?: string | null): Promise<void> {
  await env.POST_OFFICE.getByName("mail").receive({
    inbox_id: inboxId,
    message_id: `<${crypto.randomUUID()}@${env.DOMAIN}>`,
    thread_id: threadId ?? undefined,
    labels: ["received", "unread", NOTICE],
    from: `${SENDER_NAME}@${env.DOMAIN}`,
    to: [inboxId],
    cc: [],
    subject,
    text,
    html: "",
    references: [],
  });
}
