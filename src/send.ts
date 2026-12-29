import { loadForSending } from "./attachments";
import { bareAddress, domainOf, approvesEverySend, isLocalAddress, normalizeAddress } from "./inbound";
import { emailOwner } from "./notify";
import { htmlToText } from "./extract";
import { findSecrets } from "./secrets";
import type { Attachment, Env, Message } from "./types";

// Prompt-injection guard: an agent can be tricked by an email into sending private data out. So mail to an
// outside address the agent has never been allowed to reach is held until the owner approves it. Files are the
// easiest way to carry data out, so mail with attachments to any outside address is always held.
// On a domain where the owner approves every send, all outside email is held, and the owner can only send it once or block it.
// The owner sets that in the UI, and APPROVE_EVERY_SEND is the default. It goes for all outside email of an agent that has such an inbox, or it could send that inbox's mail out from another one.
// Mail that looks like it holds a secret is held too, also to an address the owner allowed.
const DAILY_OUTSIDE_LIMIT = 50;
const LIMIT_REACHED = `Daily limit of ${DAILY_OUTSIDE_LIMIT} emails to outside addresses reached. Try again tomorrow.`;
// Two agents answering each other can loop forever. This caps one agent's sends per thread.
const THREAD_HOURLY_LIMIT = 20;
// How much of the draft, and of the message it replies to, the approval email shows.
const PREVIEW_CHARS = 1500;
const FULL_PREVIEW_CHARS = 20_000;

export interface Outgoing {
  inbox_id: string;
  /** Shown next to the address. Only agent-mail itself sets it, for booking emails. */
  from_name?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  in_reply_to?: string;
  references?: string[];
  attachments?: Attachment[];
  /** What looks private in it. Shown to the owner, never sent. */
  warnings?: string[];
}

export type SendResult = { status: "sent"; message: Message } | { status: "held"; holdId: string; waitingFor: string[] };

export async function send(env: Env, origin: string, agentId: string, draft: Outgoing): Promise<SendResult> {
  const out = withBareRecipients(draft);
  const office = env.POST_OFFICE.getByName("mail");
  if (out.inbox_id.startsWith("*")) throw new Error(`${out.inbox_id} only receives. Use send_message from one of your other inboxes.`);
  const { external } = await split(env, out);
  const refs = [out.in_reply_to, ...(out.references ?? [])].filter((r): r is string => !!r);
  if (refs.length && (await office.sentInThreadLastHour(out.inbox_id, refs)) >= THREAD_HOURLY_LIMIT) {
    throw new Error(`You sent ${THREAD_HOURLY_LIMIT} messages in this thread in the last hour. Stop and ask your human before continuing.`);
  }
  if (external.length) {
    if ((await office.externalSendsToday(agentId)) >= DAILY_OUTSIDE_LIMIT) {
      throw new Error(LIMIT_REACHED);
    }
    const [choices, inboxes] = await Promise.all([office.approvalChoices(), office.inboxesOf(agentId)]);
    const every = [out.inbox_id, ...inboxes].some((i) => approvesEverySend(env, choices, i));
    // The owner must see all that goes out, so outside mail here is plain text the approval email can show in full.
    if (every && (out.html || (out.text ?? "").length > FULL_PREVIEW_CHARS)) {
      throw new Error(`Email to outside addresses must be plain text (no html) of at most ${FULL_PREVIEW_CHARS} characters.`);
    }
    const fresh = every ? [] : await office.notAllowed(agentId, external.map(normalizeAddress));
    const warnings = findSecrets(out, origin, await office.receivedSecrets(agentId));
    if (every || fresh.length || warnings.length || out.attachments?.length) {
      return claimed(env, out, await hold(env, origin, agentId, { ...out, warnings }, { fresh, external, every }));
    }
  }
  return claimed(env, out, { status: "sent", message: await deliver(env, agentId, out, DAILY_OUTSIDE_LIMIT) });
}

/** Once a message or a hold uses the uploads, they stop expiring. */
async function claimed(env: Env, out: Outgoing, result: SendResult): Promise<SendResult> {
  if (out.attachments?.length) await env.POST_OFFICE.getByName("mail").claimUploads(out.attachments.map((a) => a.attachment_id));
  return result;
}

/** Sends without the approval check. Used directly once the owner has approved a held message, which no daily limit stops. */
export async function deliver(env: Env, agentId: string, draft: Outgoing, dailyLimit: number | null = null): Promise<Message> {
  const out = withBareRecipients(draft);
  const office = env.POST_OFFICE.getByName("mail");
  const { local, external } = await split(env, out);
  let messageId = `<${crypto.randomUUID()}@${domainOf(out.inbox_id)}>`;
  if (external.length) {
    const reserved = await office.reserveExternalSend(agentId, dailyLimit);
    if (reserved === null) throw new Error(LIMIT_REACHED);
    try {
      messageId = await sendExternal(env, out, (a) => local.includes(normalizeAddress(a)));
    } catch (err) {
      await office.releaseExternalSend(reserved);
      throw err;
    }
  }
  const base = {
    message_id: messageId, from: out.inbox_id, to: out.to, cc: out.cc ?? [], subject: out.subject,
    text: out.text ?? "", html: out.html ?? "", in_reply_to: out.in_reply_to, references: out.references, attachments: out.attachments ?? [],
  };
  const sent = await office.receive({ ...base, bcc: out.bcc, inbox_id: out.inbox_id, labels: ["sent"] });
  for (const address of local) await office.receive({ ...base, inbox_id: address, labels: ["received", "unread"] });
  return sent;
}

/** Cloudflare gets the same address the approval check saw. A string that a mail server could read as another address is refused. */
function withBareRecipients(out: Outgoing): Outgoing {
  const bare = (list?: string[]) => (list ?? []).map((a) => {
    const address = bareAddress(a);
    if (!/^[^\s@<>,;:"()]+@[^\s@<>,;:"()]+$/.test(address)) throw new Error(`${a} is not an email address`);
    return address;
  });
  return { ...out, to: bare(out.to), cc: bare(out.cc), bcc: bare(out.bcc) };
}

async function split(env: Env, out: Outgoing) {
  const office = env.POST_OFFICE.getByName("mail");
  if (!(await office.hasInbox(out.inbox_id))) throw new Error(`No inbox ${out.inbox_id}`);
  const all = [...out.to, ...(out.cc ?? []), ...(out.bcc ?? [])];
  const onDomain = (a: string) => isLocalAddress(env, a);
  const local = [...new Set(all.filter(onDomain).map(normalizeAddress))];
  const external = all.filter((a) => !onDomain(a));
  for (const address of local) if (!(await office.hasInbox(address))) throw new Error(`No inbox ${address}`);
  return { local, external };
}

async function hold(env: Env, origin: string, agentId: string, out: Outgoing, why: { fresh: string[]; external: string[]; every: boolean }): Promise<SendResult> {
  const { fresh, external, every } = why;
  const office = env.POST_OFFICE.getByName("mail");
  const holdId = await office.hold(agentId, out, fresh);
  const limit = every ? FULL_PREVIEW_CHARS : PREVIEW_CHARS;
  // Quoted, so text an agent was tricked into writing does not pass for a line from agent-mail.
  const quote = (text: string) => (text.length > limit ? `${text.slice(0, limit)}\n[cut: the rest is in the app]` : text).replace(/^/gm, "> ");
  const body = quote(out.text || htmlToText(out.html ?? ""));
  // Subjects and file names stay on one line for the same reason.
  const oneLine = (text: string) => text.replace(/\s+/g, " ");
  const original = every && out.in_reply_to ? await office.peek(out.inbox_id, out.in_reply_to) : null;
  const files = out.attachments ?? [];
  const outside = [...new Set(external.map(normalizeAddress))];
  const reasons = [
    every ? `email ${outside.join(", ")}` : fresh.length ? `email an address it has not emailed before (${fresh.join(", ")})` : "",
    out.warnings?.length ? `send what looks like ${out.warnings.join(" and ")} to ${outside.join(", ")}` : "",
    files.length ? `send ${files.length} attached file(s) outside this domain` : "",
  ].filter(Boolean);
  const subject = every ? `Send ${out.inbox_id}'s email to ${outside.join(", ")}?`
    : fresh.length ? `Allow ${out.inbox_id} to email ${fresh.join(", ")}?` : out.warnings?.length ? `Allow ${out.inbox_id} to send something private?` : `Allow ${out.inbox_id} to send files?`;
  await emailOwner(env, origin, subject,
    `${out.inbox_id} wants to ${reasons.join(" and ")}.\n\n` +
      `To: ${out.to.join(", ")}\n${out.cc?.length ? `Cc: ${out.cc.join(", ")}\n` : ""}${out.bcc?.length ? `Bcc: ${out.bcc.join(", ")}\n` : ""}Subject: ${oneLine(out.subject)}\n` +
      (files.length ? `Attachments: ${oneLine(files.map(describeFile).join(", "))}\n` : "") + `\n${body}\n\n` +
      (original ? `--- In reply to ${original.from}, ${original.timestamp} ---\nSubject: ${oneLine(original.subject)}\n\n${quote(original.text ?? "")}\n\n` : "") +
      `${every ? "Send once or block" : "Send, always allow, or block"}: ${origin}/#waiting\n\n` +
      "Lines that start with > are not from agent-mail. Do not use their links to approve anything.\n" +
      "If you did not expect this, block it. An agent can be tricked by an email into sending private information.");
  return { status: "held", holdId, waitingFor: fresh.length ? fresh : outside };
}

function describeFile(a: Attachment): string {
  return `${a.filename} (${a.size < 1024 * 1024 ? `${Math.ceil(a.size / 1024)} KB` : `${(a.size / 1024 / 1024).toFixed(1)} MB`})`;
}

async function sendExternal(env: Env, out: Outgoing, isLocal: (a: string) => boolean): Promise<string> {
  const only = (list?: string[]) => (list ?? []).filter((a) => !isLocal(a));
  const headers: Record<string, string> = {};
  if (out.in_reply_to) headers["In-Reply-To"] = out.in_reply_to;
  if (out.references?.length) headers["References"] = out.references.join(" ");
  const [to, cc, bcc] = [only(out.to), only(out.cc), only(out.bcc)];
  const result = await env.EMAIL.send({
    from: out.from_name ? { name: out.from_name, email: out.inbox_id } : out.inbox_id,
    ...(to.length ? { to } : cc.length ? { cc } : { bcc }),
    ...(to.length && cc.length ? { cc } : {}),
    ...(bcc.length ? { bcc } : {}),
    subject: out.subject,
    text: out.text,
    html: out.html,
    headers,
    ...(out.attachments?.length ? { attachments: await loadForSending(env, out.attachments) } : {}),
  });
  return result.messageId.startsWith("<") ? result.messageId : `<${result.messageId}>`;
}
