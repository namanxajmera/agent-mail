import { domainOf, domains, isReserved, normalizeAddress, SENDER_NAME } from "./inbound";
import { htmlToText } from "./extract";
import { notifyAgent, emailOwner } from "./notify";
import type { OwnerAction } from "./guard-store";
import { NAME } from "./oauth";
import type { Agent } from "./oauth-store";
import { deliver, type Outgoing } from "./send";
import type { Env } from "./types";

// What waits for the owner: held emails and agent requests. The owner gets an email about each and decides in the UI.

/** Shown for a request that cannot be read. It can only be denied. */
const UNREADABLE = { title: "do something this page cannot read", detail: "The request is broken. Deny it." };
const GONE = "Already decided or expired.";

export async function waiting(env: Env) {
  const office = env.POST_OFFICE.getByName("mail");
  const held = await Promise.all((await office.heldMessages()).map(async (h) => {
    const out = JSON.parse(h.outgoingJson) as Outgoing;
    for (const k of ["to", "cc", "bcc"] as const) out[k] = [out[k] ?? []].flat(); // Older holds may have a string here.
    const original = out.in_reply_to ? await office.peek(out.inbox_id, out.in_reply_to) : null;
    return { id: h.holdId, agent: h.agentName, newRecipients: h.newRecipients, message: out,
      // HTML can hide text from the reader. The owner sees all of it.
      allText: out.html ? [out.text ?? "", htmlToText(out.html)].filter(Boolean).join("\n\n") : null,
      original: original && { from: original.from, to: original.to, cc: original.cc, sender_verified: original.sender_verified, timestamp: original.timestamp, text: original.text } };
  }));
  const requests = await Promise.all((await office.ownerRequests()).map(async (r) => (
    { id: r.requestId, agent: r.agentName, ...(await describe(env, r.agentId, r.action).catch(() => UNREADABLE)) })));
  return { held, requests };
}

/** Sends, always allows, or blocks a held email, and tells the agent. */
export async function decideHeld(env: Env, holdId: string, action: string): Promise<void> {
  const office = env.POST_OFFICE.getByName("mail");
  if (!["send", "always", "block"].includes(action)) throw new Error(`Unknown action ${action}`);
  const held = (await office.heldMessages()).find((h) => h.holdId === holdId);
  if (!held) throw new Error(GONE);
  const out = JSON.parse(held.outgoingJson) as Outgoing;
  const to = [...out.to, ...(out.cc ?? []), ...(out.bcc ?? [])].join(", ");
  if (action === "block") {
    if (!(await office.moveHold(holdId, "held", "blocked"))) throw new Error(GONE);
    await office.releaseFiles((out.attachments ?? []).map((a) => a.attachment_id));
    return notifyAgent(env, out.inbox_id, `Blocked: ${out.subject}`, `The owner blocked your email to ${to}. Do not send it again.`,
      await office.conversationOf({ ...out, message_id: "", from: out.inbox_id, labels: ["sent"], timestamp: new Date().toISOString() }));
  }
  // Moved before sending, so a second press cannot send twice. Moved back if sending fails, so the owner can retry.
  if (!(await office.moveHold(holdId, "held", "sent"))) throw new Error(GONE);
  let sent;
  try {
    sent = await deliver(env, held.agentId, out);
  } catch (err) {
    await office.moveHold(holdId, "sent", "held");
    throw err;
  }
  // A hold made because every send needs approval has no new recipients, so it never allows future sends.
  if (action === "always") await office.allow(held.agentId, held.newRecipients);
  await notifyAgent(env, out.inbox_id, `Sent: ${out.subject}`, `The owner approved your email to ${to}. It has been sent.`, sent.thread_id);
}

const LOCAL_PART = /^(\*|[a-z0-9][a-z0-9._-]{0,63})$/;

/** Gives an inbox to an agent, or to the owner alone when agentId is empty. Opens it if needed, and tells both agents. */
export async function assignInbox(env: Env, address: string, agentId: string): Promise<void> {
  const inboxId = normalizeAddress(address);
  const [name, domain] = inboxId.split("@");
  if (!LOCAL_PART.test(name) || name === SENDER_NAME) throw new Error("Use lowercase letters, digits, '.', '_' and '-' in the address.");
  if (!domains(env).includes(domain)) throw new Error(`This server does not serve ${domain}.`);
  const office = env.POST_OFFICE.getByName("mail");
  if (agentId && (await office.inboxOwner(inboxId)) === agentId) return;
  const before = await office.assignInbox(inboxId, agentId || null);
  if (agentId) {
    await notifyAgent(env, inboxId, `You now have the inbox ${inboxId}`, name === "*"
      ? `It gets all mail to ${domain} addresses that have no inbox of their own. It only receives. Each message's "to" names the address.`
      : "The owner gave you this inbox. You can read all its mail and send from it. Mail from before you had it may be marked as read. " +
        "Look at it with list_messages, and answer in the same conversation with reply_to_message.");
  }
  if (before) await tellLost(env, before, inboxId);
}

/** Sets whether every outside email from a domain waits for the owner. From then on APPROVE_EVERY_SEND does not count there. */
export async function chooseApproval(env: Env, domain: string, isEverySend: unknown): Promise<void> {
  if (!domains(env).includes(domain)) throw new Error(`This server does not serve ${domain}.`);
  // A broken request must not turn a safety control off.
  if (typeof isEverySend !== "boolean") throw new Error("Say whether every email waits: true or false.");
  await env.POST_OFFICE.getByName("mail").chooseApproval(domain, isEverySend);
}

/** Renames an agent. Its addresses stay the same. */
export async function renameAgent(env: Env, agentId: string, newName: string): Promise<void> {
  const name = newName.trim().toLowerCase();
  if (!NAME.test(name) || name === SENDER_NAME) throw new Error("Use lowercase letters, digits, '.', '_' and '-' in the name.");
  if (!(await env.POST_OFFICE.getByName("mail").renameAgent(agentId, name))) throw new Error(`Another agent is already named ${name}.`);
}

/** Takes an agent off a domain. The owner keeps its inboxes there, with their mail. */
export async function leaveDomain(env: Env, agentId: string, domain: string): Promise<void> {
  const lost = await env.POST_OFFICE.getByName("mail").leaveDomain(agentId, domain);
  if (!lost.length) throw new Error(`This agent has no inbox on ${domain}.`);
  await tellLost(env, agentId, lost.join(", "));
}

/** Closes an inbox. The owner keeps its mail. */
export async function closeInbox(env: Env, inboxId: string): Promise<void> {
  const before = await env.POST_OFFICE.getByName("mail").closeInbox(inboxId);
  if (before) await tellLost(env, before, inboxId);
}

async function tellLost(env: Env, agentId: string, inboxes: string): Promise<void> {
  const [home] = await env.POST_OFFICE.getByName("mail").inboxesOf(agentId);
  if (home) await notifyAgent(env, home, `You no longer have ${inboxes}`, "The owner took it away. Your emails from there that waited for approval will not be sent.");
}

/** Approves or denies an agent's request, and tells the agent. */
export async function decideRequest(env: Env, requestId: string, isApproved: boolean): Promise<void> {
  const office = env.POST_OFFICE.getByName("mail");
  const pending = (await office.ownerRequests()).find((r) => r.requestId === requestId);
  if (!pending) throw new Error(GONE);
  const { title } = await describe(env, pending.agentId, pending.action).catch((err) => {
    if (isApproved) throw err;
    return UNREADABLE;
  });
  // Closed before acting, so a second press cannot act twice.
  if (!(await office.closeOwnerRequest(requestId, isApproved ? "approved" : "denied"))) throw new Error(GONE);
  const result = isApproved ? await perform(env, pending.agentId, pending.action) : "The owner denied your request. Do not ask again.";
  // The oldest inbox left, so a running wait_for_email wakes and a deleted inbox gets nothing.
  const [home] = await office.inboxesOf(pending.agentId);
  if (home) await notifyAgent(env, home, `${isApproved ? "Approved" : "Denied"}: ${title}`, result);
}

/** An agent with this many inboxes needs the owner's approval for the next one. */
export const INBOX_LIMIT = 20;

/** Emails the owner a request to approve or deny an action. The agent learns the decision from a notice. */
export async function askOwner(env: Env, origin: string, agent: Agent, action: OwnerAction): Promise<void> {
  const { title, detail } = await describe(env, agent.agentId, action);
  await env.POST_OFFICE.getByName("mail").requestAction(agent.agentId, action);
  await emailOwner(env, origin, `Let "${agent.name}" ${title}?`,
    `The agent "${agent.name}" asks to ${title}.\n\n${detail}\n\nApprove or deny: ${origin}/#waiting\n\n` +
      "If you did not expect this, deny it.");
}

/** What the agent asks for, and the facts the owner needs to decide, in plain text. */
async function describe(env: Env, agentId: string, action: OwnerAction): Promise<{ title: string; detail: string }> {
  const office = env.POST_OFFICE.getByName("mail");
  switch (action.kind) {
    case "create_inbox": {
      const domain = domainOf(action.inboxId);
      const reasons = [
        isReserved(env, action.inboxId) ? "It is a reserved address. Mail to it may be meant for you." : "",
        (await office.hasOlderMail(action.inboxId)) ? "It already has mail. The agent gets that too." : "",
        (await office.hasDomain(agentId, domain)) ? "" : `${domain} is new to this agent. If you approve, it can also create more inboxes there without asking.`,
        (await office.inboxesOf(agentId)).length >= INBOX_LIMIT ? `The agent already has ${INBOX_LIMIT} or more inboxes.` : "",
      ];
      return { title: `create the inbox ${action.inboxId}`, detail: [...reasons.filter(Boolean), "It can read and send the inbox's mail."].join(" ") };
    }
    case "delete_inbox":
      return { title: `delete the inbox ${action.inboxId}`, detail: "The agent loses the inbox. You keep its mail." };
    case "create_webhook":
      return {
        title: `send mail events to ${new URL(action.url).host}`,
        detail: `URL: ${action.url}\nInboxes: ${action.inboxIds.join(", ")}\nHeaders: ${Object.keys(action.headers ?? {}).join(", ") || "none"}\n\n` +
          "Each event has the sender, subject and message ID of new mail, but not the body. Approve only a URL you trust.",
      };
  }
}

/** Does what the owner approved. Returns the notice text for the agent. */
async function perform(env: Env, agentId: string, action: OwnerAction): Promise<string> {
  const office = env.POST_OFFICE.getByName("mail");
  switch (action.kind) {
    case "create_inbox":
      return (await office.createApprovedInbox(agentId, action.inboxId, action.displayName))
        ? `${action.inboxId} is ready.` : `${action.inboxId} was taken meanwhile. Create an inbox with another name.`;
    case "delete_inbox":
      if ((await office.inboxOwner(action.inboxId)) !== agentId) return `${action.inboxId} is already gone.`;
      await office.closeInbox(action.inboxId);
      return `${action.inboxId} is deleted.`;
    case "create_webhook": {
      // Inboxes deleted since the request are left out.
      const mine = new Set(await office.inboxesOf(agentId));
      const ids = action.inboxIds.filter((id) => mine.has(id));
      if (!ids.length) return "None of the webhook's inboxes exist any more. Nothing was created.";
      const hook = await office.createWebhook(agentId, action.url, ids, action.headers);
      return `Webhook ${hook.webhook_id} now calls ${action.url}.\nSigning secret: ${hook.secret}\nKeep the secret private.`;
    }
  }
}
