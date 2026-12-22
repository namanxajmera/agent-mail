import type { Message } from "./types";

const RETRY_DELAYS_MS = [0, 2_000, 10_000];

/**
 * POSTs a `message.received` event in AgentMail's payload shape (without the body), signed the way Svix signs,
 * so a receiver built for AgentMail works unchanged. `extraHeaders` carries receiver auth, such as
 * `Authorization: Bearer <key>` for a Grok Bot routine.
 */
export async function deliverWebhook(url: string, secret: string, message: Message, extraHeaders: Record<string, string> = {}): Promise<number> {
  const eventId = `evt_${crypto.randomUUID()}`;
  const body = JSON.stringify({
    type: "event",
    event_type: "message.received",
    event_id: eventId,
    // Metadata only. The receiver fetches the body with get_message, so email text never leaves Cloudflare here.
    message: {
      inbox_id: message.inbox_id, thread_id: message.thread_id, message_id: message.message_id, labels: message.labels,
      timestamp: message.timestamp, from: message.from, to: message.to, cc: message.cc, subject: message.subject,
      sender_verified: message.sender_verified,
    },
    thread: { inbox_id: message.inbox_id, thread_id: message.thread_id, subject: message.subject },
  });
  let status = 0;
  for (const delay of RETRY_DELAYS_MS) {
    await new Promise((r) => setTimeout(r, delay));
    const timestamp = String(Math.floor(Date.now() / 1000));
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          ...extraHeaders,
          "content-type": "application/json",
          "svix-id": eventId,
          "svix-timestamp": timestamp,
          "svix-signature": `v1,${await sign(secret, `${eventId}.${timestamp}.${body}`)}`,
        },
        body,
        // Following a redirect would send the event and the agent's headers to a URL the owner did not approve.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      status = res.status;
      if (res.ok) {
        console.log("webhook delivered", { inbox: message.inbox_id, host: new URL(url).host, status });
        return status;
      }
      console.warn("webhook rejected", { url, status: res.status });
    } catch (err) {
      console.warn("webhook failed", { url, error: String(err) });
    }
  }
  console.error("webhook gave up", { inbox: message.inbox_id, host: new URL(url).host, status, eventId });
  return status;
}

/** Svix scheme: base64 HMAC-SHA256 keyed with the base64 bytes after `whsec_`. */
async function sign(secret: string, payload: string): Promise<string> {
  const keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}
