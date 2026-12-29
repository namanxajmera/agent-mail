import { blockTime, bookingUrl, cancelForOwner, saveCalendar } from "./booking";
import { download } from "./files";
import { approvesEverySend, domains, listed } from "./inbound";
import { assignInbox, chooseApproval, closeInbox, decideHeld, decideRequest, leaveDomain, renameAgent, waiting } from "./owner";
import { bodyOf, hasSession, json, logout } from "./passkey";
import type { Outgoing } from "./send";
import type { Env } from "./types";

/** /api/*: what the mail UI calls. Every call needs the owner's session cookie. */
export async function handleApi(request: Request, env: Env): Promise<Response> {
  const { pathname, searchParams: p, origin } = new URL(request.url);
  if (!(await hasSession(request, env))) return json({ error: "Sign in" }, 401);
  // The cookie is SameSite=Strict, but sibling subdomains count as the same site. This keeps them out too.
  if (request.method !== "GET" && request.headers.get("origin") !== origin) return json({ error: "Wrong origin" }, 403);
  const office = env.POST_OFFICE.getByName("mail");
  switch (`${request.method} ${pathname}`) {
    case "GET /api/overview": {
      const [mailboxes, held, requests, choices] = await Promise.all([office.mailboxes(), office.heldMessages(), office.ownerRequests(), office.approvalChoices()]);
      // An agent with one such inbox needs approval for all its outside email. See send.ts.
      const isStrict = (address: string) => approvesEverySend(env, choices, address);
      const strictInboxOf = (agent: string | null) => (agent && mailboxes.find((m) => m.agent === agent && isStrict(m.address))?.address) || null;
      return json({
        // named: single addresses in APPROVE_EVERY_SEND. They count until the owner chooses for the domain.
        approvals: Object.fromEntries(domains(env).map((d) => [d, { isEverySend: isStrict(`*@${d}`), isChosen: d in choices,
          named: d in choices ? [] : (env.APPROVE_EVERY_SEND ?? "").split(",").map((a) => a.trim().toLowerCase()).filter((a) => a.endsWith(`@${d}`) && !a.startsWith("*")) }])),
        domains: domains(env), waiting: held.length + requests.length,
        mailboxes: mailboxes.map((m) => ({
          ...m, isKeptWhenClosed: listed(env.FORWARD_UNKNOWN, m.address), 
          // The inbox because of which the owner approves every send from this one: itself, or another of its agent's.
          strictInbox: isStrict(m.address) ? m.address : strictInboxOf(m.agent),
          forwardsTo: listed(m.agent && !m.address.startsWith("*") ? env.FORWARD_INBOUND : env.FORWARD_UNKNOWN, m.address) ? env.FORWARD_INBOUND_TO : null,
        })),
      });
    }
    case "GET /api/threads": {
      const label = p.get("label");
      return json(await office.findThreads({
        inbox: p.get("inbox") || undefined, domain: p.get("domain") || undefined, text: p.get("q") || undefined,
        label: label === "sent" || label === "received" ? label : undefined, offset: Math.max(0, Math.floor(Number(p.get("offset")) || 0)),
      }));
    }
    case "GET /api/thread":
      return json(await office.viewThread(p.get("inbox") ?? "", p.get("thread") ?? ""));
    case "GET /api/file": {
      const id = p.get("id") ?? "";
      const isKnown = p.has("hold")
        ? (await office.heldMessages()).some((h) => h.holdId === p.get("hold") && (JSON.parse(h.outgoingJson) as Outgoing).attachments?.some((a) => a.attachment_id === id))
        : !!(await office.attachmentOf(p.get("inbox") ?? "", p.get("message") ?? "", id));
      return (isKnown && (await download(env, id))) || json({ error: "File not found" }, 404);
    }
    case "GET /api/waiting":
      return json(await waiting(env));
    case "GET /api/agents": {
      const [agents, choices] = await Promise.all([office.agentOverview(), office.approvalChoices()]);
      return json(agents.map((a) => ({ ...a, approvesEverySend: a.inboxes.some((i) => approvesEverySend(env, choices, i)) })));
    }
    case "GET /api/calendar": {
      const [calendars, mailboxes, agenda] = await Promise.all([office.calendars(), office.mailboxes(), office.agenda()]);
      return json({ blocks: agenda.blocks, bookings: agenda.bookings.map(({ cancelToken, ...b }) => b), pages: domains(env).map((domain) => ({
        domain, url: bookingUrl(env, domain), settings: calendars.find((c) => c.domain === domain) ?? null,
        inboxes: mailboxes.filter((m) => m.isOpen && m.address.endsWith(`@${domain}`) && !m.address.startsWith("*")).map((m) => m.address),
      })) });
    }
    case "POST /api/calendar":
      return act(request, (b) => saveCalendar(env, b));
    case "POST /api/booking":
      return act(request, (b) => cancelForOwner(env, String(b.id)));
    case "POST /api/block":
      return act(request, (b) => b.action === "remove" ? office.unblock(String(b.id)) : blockTime(env, b));
    case "POST /api/held":
      return act(request, (b) => decideHeld(env, String(b.id), String(b.action)));
    case "POST /api/request":
      return act(request, (b) => decideRequest(env, String(b.id), b.action === "approve"));
    case "POST /api/inbox":
      return act(request, (b) => b.action === "close" ? closeInbox(env, String(b.address)) : assignInbox(env, String(b.address), String(b.agent ?? "")));
    case "POST /api/approval":
      return act(request, (b) => chooseApproval(env, String(b.domain), b.isEverySend));
    case "POST /api/connect":
      return act(request, () => office.openConnectWindow());
    case "POST /api/disallow":
      return act(request, (b) => office.disallow(String(b.id), String(b.address)));
    case "POST /api/disconnect":
      return act(request, (b) => office.disconnectAgent(String(b.id)));
    case "POST /api/disconnect-app":
      return act(request, (b) => office.disconnectApp(String(b.id), String(b.clientId)));
    case "POST /api/leave":
      return act(request, (b) => leaveDomain(env, String(b.id), String(b.domain)));
    case "POST /api/rename":
      return act(request, (b) => renameAgent(env, String(b.id), String(b.name ?? "")));
    case "POST /api/remove":
      return act(request, (b) => office.removeAgent(String(b.id)));
    case "POST /api/logout":
      return logout(request, env);
  }
  return json({ error: "Not found" }, 404);
}

async function act(request: Request, run: (body: Record<string, any>) => Promise<unknown>): Promise<Response> {
  try {
    await run(await bodyOf(request));
    return json({ ok: true });
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
}
