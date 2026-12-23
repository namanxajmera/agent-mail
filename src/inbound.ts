import PostalMime, { type Address } from "postal-mime";
import { storeInbound } from "./attachments";
import type { Env, Message, NewMessage } from "./types";
import { UNOWNED } from "./older-mail";

// Durable Object SQLite rows cap at 2 MB. The text and the HTML are each cut here, at up to 3 bytes a character.
const MAX_BODY_CHARS = 300_000;

/**
 * Email Routing entry point. Mail goes to the address's own inbox, else to its domain's "any other address" inbox, else
 * to the owner if FORWARD_UNKNOWN names it. All other mail is rejected.
 */
export async function handleInbound(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const address = normalizeAddress(message.to);
  const office = env.POST_OFFICE.getByName("mail");
  const rest = anyOther(domainOf(address));
  const inboxId = (await office.hasInbox(address)) ? address : (await office.hasInbox(rest)) ? rest : null;
  const forwards = !!env.FORWARD_INBOUND_TO && listed((await office.inboxOwner(address)) ? env.FORWARD_INBOUND : env.FORWARD_UNKNOWN, address);
  const senderDomain = message.from.split("@")[1];
  if (!inboxId) {
    // An address with no inbox, on a domain that also gets ordinary mail, goes to the owner instead of bouncing. The UI shows a copy.
    if (!forwards) return message.setReject("No such mailbox");
    const raw = await new Response(message.raw).arrayBuffer();
    await message.forward(env.FORWARD_INBOUND_TO!);
    // The owner has the mail now, so a failure to store the copy must not bounce it.
    await parse(env, raw, message.from, `${UNOWNED}${address}`, ["received"]).then((m) => store(env, m, office.receiveUnowned(m)))
      .catch((e) => console.error("storing unowned mail failed", String(e)));
    console.log("mail forwarded", { to: address, senderDomain });
    return;
  }
  const mail = await parse(env, message.raw, message.from, inboxId, ["received", "unread"]);
  // A blind copy does not name the address it went to. In a shared inbox the agent needs to know it.
  if (inboxId === rest && ![...mail.to, ...mail.cc].some((a) => normalizeAddress(a) === address)) mail.to.push(address);
  await store(env, mail, office.receive(mail));
  // The mail is stored, so a failed copy must not bounce it.
  if (forwards) await message.forward(env.FORWARD_INBOUND_TO!).catch((e) => console.error("forward failed", String(e)));
  console.log("mail received", { inbox: inboxId, senderDomain, dmarc: mail.sender_auth });
}

/** Waits until a mail is stored. A mail whose ID is stored already changes nothing, so its own files are deleted again. */
async function store(env: Env, mail: NewMessage, storing: Promise<Message>): Promise<void> {
  const kept = new Set((await storing).attachments?.map((a) => a.attachment_id));
  const extra = (mail.attachments ?? []).flatMap((a) => (a.attachment_id && !kept.has(a.attachment_id) ? [a.attachment_id] : []));
  if (extra.length) await env.POST_OFFICE.getByName("mail").releaseFiles(extra);
}

/** The inbox that gets a domain's mail to every address without an inbox of its own. Only the owner can create it, and it cannot send. */
export function anyOther(domain: string): string {
  return `*@${domain}`;
}

/** Parses a raw email for one inbox and stores its files. */
async function parse(env: Env, raw: ReadableStream | ArrayBuffer, sender: string, inboxId: string, labels: string[]): Promise<NewMessage> {
  const email = await PostalMime.parse(raw);
  const messageId = email.messageId ?? `<${crypto.randomUUID()}@${domainOf(inboxId)}>`;
  return {
    sender_auth: dmarcResult(email.headers, email.from && "address" in email.from ? email.from.address : undefined),
    inbox_id: inboxId,
    message_id: messageId,
    labels,
    from: format(email.from) ?? sender,
    to: list(email.to),
    cc: list(email.cc),
    subject: email.subject ?? "",
    text: truncate(email.text ?? ""),
    html: truncate(email.html ?? ""),
    in_reply_to: email.inReplyTo ?? undefined,
    references: (email.references ?? "").split(/\s+/).filter(Boolean),
    attachments: await storeInbound(env, inboxId, messageId, email.attachments),
  };
}

// Headers Cloudflare's mail server puts on top of every message, right after its own Received line.
const CLOUDFLARE_BLOCK = new Set(["arc-seal", "arc-message-signature", "arc-authentication-results", "received-spf", "authentication-results", "x-cf-spamh-score"]);

/**
 * DMARC result from Cloudflare's own Authentication-Results header. Only that header is trusted: it sits in the
 * block Cloudflare adds at the very top, directly after its Received line. A sender's own headers come below that block,
 * so only the first such header counts and a forged one is ignored. "pass" also requires the authenticated domain to be the From domain.
 */
function dmarcResult(parsed: { key: string; value: string }[], from: string | undefined): "pass" | "fail" | "none" {
  if (parsed[0]?.key !== "received" || !/cloudflare-email\.net/i.test(parsed[0].value)) return "none";
  const end = parsed.findIndex((h, i) => i > 0 && !CLOUDFLARE_BLOCK.has(h.key));
  const result = parsed.slice(1, end < 0 ? undefined : end).find((h) => h.key === "authentication-results")?.value ?? "";
  if (!/^\s*mx\.cloudflare\.net\s*;/i.test(result)) return "none";
  const dmarc = result.match(/dmarc=(\w+)(?:\s+header\.from=([^\s;]+))?/i);
  if (!dmarc) return "none";
  const [, fromDomain, ...rest] = (from ?? "").toLowerCase().split("@");
  return dmarc[1].toLowerCase() === "pass" && !!fromDomain && !rest.length && dmarc[2]?.toLowerCase() === fromDomain ? "pass" : "fail";
}

/** Drops a display name: `Bot <bot@ex.com>` becomes `bot@ex.com`. The address is the last part, because a name can hold `<`. */
export function bareAddress(address: string): string {
  return (address.match(/<([^<>]+)>\s*$/)?.[1] ?? address).trim();
}

/** Lowercases, drops a display name, and strips a plus tag: `Bot+x@Ex.com` becomes `bot@ex.com`. */
export function normalizeAddress(address: string): string {
  const bare = bareAddress(address).toLowerCase();
  const [local, domain] = bare.split("@");
  return `${local.split("+")[0]}@${domain}`;
}

export function domainOf(address: string): string {
  return normalizeAddress(address).split("@")[1];
}

/** Every domain this server serves, lowercased: DOMAIN first, then EXTRA_DOMAINS. */
export function domains(env: Env): string[] {
  return [env.DOMAIN, ...(env.EXTRA_DOMAINS ?? "").split(",")].map((d) => d.trim().toLowerCase()).filter(Boolean);
}

/** True when the address is on one of this server's domains, so mail to it is delivered here and never sent out. */
export function isLocalAddress(env: Env, address: string): boolean {
  return domains(env).includes(domainOf(address));
}

/** True when the comma-separated list names the address, or its domain as `*@domain`. */
export function listed(list: string | undefined, address: string): boolean {
  const entries = (list ?? "").split(",").map((e) => e.trim().toLowerCase());
  return entries.includes(normalizeAddress(address)) || entries.includes(`*@${domainOf(address)}`);
}

/**
 * True when every outside email from this inbox waits for the owner. The owner's choice for the domain in the UI wins.
 * APPROVE_EVERY_SEND counts only on a domain where the owner has not chosen yet.
 */
export function approvesEverySend(env: Env, choices: Record<string, boolean>, address: string): boolean {
  return choices[domainOf(address)] ?? listed(env.APPROVE_EVERY_SEND, address);
}

/** agent-mail's own notices come from this name. No agent may own it, or it could fake them. */
export const SENDER_NAME = "agent-mail";

/** Names mail servers and people expect to reach a human, on every domain. */
const SYSTEM_NAMES = new Set(["postmaster", "abuse", "hostmaster", "webmaster", "mailer-daemon", "noreply", "no-reply", "admin", "root", "security"]);

/** True when an agent needs the owner's approval to take this address. */
export function isReserved(env: Env, address: string): boolean {
  return SYSTEM_NAMES.has(normalizeAddress(address).split("@")[0]) || listed(env.RESERVED_ADDRESSES, address);
}

function format(a?: Address): string | undefined {
  if (!a || !("address" in a) || !a.address) return undefined;
  const name = a.name?.replace(/[<>\r\n]/g, "").trim();
  return name ? `${name} <${a.address}>` : a.address;
}

function list(addresses?: Address[]): string[] {
  return (addresses ?? []).map(format).filter((a): a is string => !!a);
}

function truncate(s: string): string {
  return s.length > MAX_BODY_CHARS ? `${s.slice(0, MAX_BODY_CHARS)}\n[truncated]` : s;
}
