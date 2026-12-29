import { bookingRoute, handleBooking, sendReminders } from "./booking";
import { handleFiles } from "./files";
import { handleInbound } from "./inbound";
import { handleMcp } from "./mcp";
import { handleOAuth, sha256 } from "./oauth";
import { emailOwner } from "./notify";
import { mailPage } from "./pages";
import { handlePasskey } from "./passkey";
import { setupGuide } from "./setup";
import type { Env } from "./types";
import { handleApi } from "./ui-api";

export { PostOffice } from "./post-office";

/** The same as in cloudflare.config.ts. */
const REMINDER_SCHEDULE = "*/5 * * * *";

/** Public POST endpoints, limited per IP. */
const SIGN_IN_PATHS = ["/authorize", "/register", "/login", "/passkey/options", "/setup", "/setup/options"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url), { pathname, origin } = url;
    // First, so that a booking host serves nothing but its booking page.
    const booking = bookingRoute(env, url);
    if (booking) {
      if (request.method === "POST" && !(await allowed(request, env, "booking"))) return Response.json({ error: "Too many requests. Wait a minute." }, { status: 429 });
      return handleBooking(request, env, booking);
    }
    if (pathname === "/") return mailPage();
    if (pathname === "/agents.md") return setupGuide(origin);
    if (pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
    if (pathname === "/health") return Response.json({ ok: true });
    if (pathname === "/mcp") return mcp(request, env, origin);
    if (pathname.startsWith("/files/")) return handleFiles(request, env, pathname.slice("/files/".length));
    if (pathname.startsWith("/api/")) return handleApi(request, env);
    if (request.method === "POST" && SIGN_IN_PATHS.includes(pathname) && !(await allowed(request, env, pathname))) {
      return Response.json({ error: "Too many requests. Wait a minute." }, { status: 429 });
    }
    return (await handlePasskey(request, env)) ?? (await handleOAuth(request, env)) ?? new Response("Not found", { status: 404 });
  },

  async email(message, env) {
    await handleInbound(message, env);
  },

  /** The nightly backup, and the booking reminders every few minutes. */
  async scheduled(event, env) {
    if (event.cron === REMINDER_SCHEDULE) return sendReminders(env, event.scheduledTime);
    try {
      console.log(`Backup finished: ${await env.POST_OFFICE.getByName("mail").backUp()}`);
    } catch (e) {
      await emailOwner(env, `https://${env.APP_HOST}`, "The mail backup failed",
        `Last night's backup did not finish: ${e instanceof Error ? e.message : e}\n\nThe next one runs tomorrow. Earlier backups are not affected.`);
      throw e;
    }
  },
} satisfies ExportedHandler<Env>;

/** MCP needs an OAuth access token. Without one, the 401 tells the client where to sign in. */
async function mcp(request: Request, env: Env, origin: string): Promise<Response> {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const agent = token ? await env.POST_OFFICE.getByName("mail").agentByAccessToken(await sha256(token)) : null;
  if (!agent) {
    return new Response("Sign in required", {
      status: 401,
      headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`, "access-control-allow-origin": "*" },
    });
  }
  return handleMcp(request, env, agent);
}

async function allowed(request: Request, env: Env, what: string): Promise<boolean> {
  if (!env.SIGNIN_LIMIT) return true;
  const network = networkOf(request.headers.get("cf-connecting-ip") ?? "unknown");
  return (await env.SIGNIN_LIMIT.limit({ key: `${what}:${network}` })).success;
}

/** One IPv6 customer holds at least a /64, so its addresses share one limit. An IPv4 address stands for itself. */
function networkOf(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::").map((part) => part.split(":").filter(Boolean));
  const groups = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return groups.slice(0, 4).join(":");
}
