import { readUpTo } from "./body";
import { domains, SENDER_NAME } from "./inbound";
import { authorizePage, escape, page } from "./pages";
import { bodyOf, MAX_BODY_BYTES, verifyPasskey } from "./passkey";
import type { Env } from "./types";

// OAuth 2.1 for MCP clients: discovery metadata, dynamic client registration, PKCE (S256), refresh-token rotation.
// Sign-in: the MCP client opens /authorize. The owner names the agent there and approves with a passkey.

/** An agent's name. */
export const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version" };

export async function handleOAuth(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const office = env.POST_OFFICE.getByName("mail");
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "GET, POST" } });
  switch (url.pathname) {
    case "/.well-known/oauth-protected-resource":
    case "/.well-known/oauth-protected-resource/mcp":
      return json({ resource: `${url.origin}/mcp`, authorization_servers: [url.origin], bearer_methods_supported: ["header"] });
    case "/.well-known/oauth-authorization-server":
      return json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/authorize`,
        token_endpoint: `${url.origin}/token`,
        registration_endpoint: `${url.origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    case "/register": {
      const body = await bodyOf(request);
      const uris = (Array.isArray(body.redirect_uris) ? body.redirect_uris : [])
        .filter((u) => typeof u === "string" && URL.canParse(u) && /^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(u)) as string[];
      if (!uris.length || uris.length > 5 || uris.some((u) => u.length > 2000)) {
        return json({ error: "invalid_redirect_uri", error_description: "redirect_uris must be 1 to 5 https or localhost URLs of at most 2000 characters" }, 400);
      }
      const clientName = String(body.client_name ?? "An MCP client").slice(0, 100);
      const clientId = await office.registerClient(clientName, uris);
      console.log("client registered", { clientName, redirect_uris: uris });
      return json({ client_id: clientId, client_name: clientName, redirect_uris: uris, token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, 201);
    }
    case "/authorize":
      return request.method === "POST" ? approveSignIn(request, env) : signInPage(url, env);
    case "/token":
      return token(request, env);
  }
  return null;
}

// Where well-known MCP clients take their codes. A code sent to any other site needs the owner to type that site's name,
// so a link someone else sends the owner cannot hand over an agent's mail with one tap.
const KNOWN_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "claude.ai", "claude.com", "chatgpt.com", "chat.openai.com", "poke.com", "www.cursor.com"]);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The site the owner must confirm by typing it, or null for a known client. */
function hostToConfirm(redirectUri: string): string | null {
  const { hostname } = new URL(redirectUri);
  return KNOWN_HOSTS.has(hostname) ? null : hostname;
}

async function signInPage(url: URL, env: Env): Promise<Response> {
  const p = Object.fromEntries(url.searchParams);
  const problem = await checkAuthorizeParams(p, env);
  if (problem) return page("Cannot sign in", escape(problem));
  const client = (await env.POST_OFFICE.getByName("mail").getClient(p.client_id))!;
  return authorizePage(client.clientName, new URL(p.redirect_uri).host, hostToConfirm(p.redirect_uri), !LOOPBACK.has(new URL(p.redirect_uri).hostname));
}

/** The owner approved on the sign-in page. Returns where the page sends the browser: back to the client, with a code. */
async function approveSignIn(request: Request, env: Env): Promise<Response> {
  const body = await bodyOf(request);
  const p = Object.fromEntries(new URLSearchParams(String(body.query ?? "")));
  const problem = await checkAuthorizeParams(p, env);
  if (problem) return json({ error: problem }, 400);
  const site = hostToConfirm(p.redirect_uri);
  if (site && String(body.site ?? "").trim().toLowerCase() !== site) return json({ error: `Type ${site} to confirm` }, 400);
  const [name, domain = env.DOMAIN.toLowerCase(), ...rest] = String(body.name ?? "").trim().toLowerCase().split("@");
  if (!NAME.test(name) || name === SENDER_NAME || rest.length || !domains(env).includes(domain)) {
    return json({ error: "Use lowercase letters, digits, '.', '_' and '-', and optionally @ and a domain this server serves" }, 400);
  }
  if (!(await verifyPasskey(request, env, body.credential))) return json({ error: "Passkey check failed" }, 401);
  const code = randomToken();
  // Someone else can start a sign-in in their own account at an AI site and send the owner the link. A code for a site is
  // therefore given only right after the owner asked for a connection in the UI. A code for localhost stays on this computer.
  const approved = await env.POST_OFFICE.getByName("mail").approveSignIn({
    needsWindow: !LOOPBACK.has(new URL(p.redirect_uri).hostname),
    clientId: p.client_id, redirectUri: p.redirect_uri, codeChallenge: p.code_challenge, name, domain, isExisting: body.isExisting === true, codeHash: await sha256(code),
  });
  if (approved === "closed") return json({ error: "Open Agents in your mail, press Connect an app, then approve here again" }, 409);
  if (approved === "taken") return json({ error: `${name}@${domain} is already in use. Reload this page to see which inboxes are free.` }, 409);
  const back = new URL(p.redirect_uri);
  back.searchParams.set("code", code);
  if (p.state) back.searchParams.set("state", p.state);
  return json({ redirectTo: back.toString() });
}

async function token(request: Request, env: Env): Promise<Response> {
  const p = await tokenParams(request);
  const office = env.POST_OFFICE.getByName("mail");
  const fail = (error: string, reason: string) => {
    console.warn("token request rejected", { grant_type: p.grant_type, client_id: p.client_id, reason });
    return json({ error, error_description: reason }, 400);
  };
  let agentId: string | null = null;
  if (p.grant_type === "authorization_code") {
    const grant = await office.redeemCode(await sha256(p.code ?? ""));
    if (!grant) return fail("invalid_grant", "unknown, expired or already used code");
    if ((await challengeOf(p.code_verifier ?? "")) !== grant.codeChallenge) return fail("invalid_grant", "PKCE code_verifier does not match");
    if (p.client_id && p.client_id !== grant.clientId) return fail("invalid_grant", "client_id does not match the code");
    if (p.redirect_uri && p.redirect_uri !== grant.redirectUri) return fail("invalid_grant", "redirect_uri does not match the code");
    agentId = grant.agentId;
    p.client_id = grant.clientId;
  } else if (p.grant_type === "refresh_token") {
    agentId = await office.useRefreshToken(await sha256(p.refresh_token ?? ""), p.client_id ?? "");
    if (!agentId) return fail("invalid_grant", "unknown or expired refresh token");
  } else {
    return fail("unsupported_grant_type", `grant_type ${p.grant_type}`);
  }
  const [access, refresh] = [randomToken(), randomToken()];
  const expiresIn = await office.storeTokens(agentId, p.client_id, await sha256(access), await sha256(refresh));
  console.log("token issued", { grant_type: p.grant_type, client_id: p.client_id });
  return json({ access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: expiresIn });
}

/** Token requests may be form-encoded or JSON, and may carry client_id in HTTP Basic auth. */
async function tokenParams(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? "";
  // Anyone can call this endpoint, so a large body counts as empty.
  const sent = new Response(await readUpTo(request, MAX_BODY_BYTES), { headers: { "content-type": type } });
  const body: Record<string, unknown> = type.includes("json")
    ? await sent.json<Record<string, unknown>>().catch(() => ({}))
    : Object.fromEntries(await sent.formData().catch(() => new FormData()));
  const p = Object.fromEntries(Object.entries(body ?? {}).map(([k, v]) => [k, String(v)]));
  const basic = request.headers.get("authorization")?.match(/^Basic\s+(.+)$/i)?.[1];
  if (basic && !p.client_id) p.client_id = decodeURIComponent(atob(basic).split(":")[0]);
  return p;
}

async function checkAuthorizeParams(p: Record<string, string>, env: Env): Promise<string | null> {
  if (p.response_type !== "code") return "response_type must be code";
  if (!p.code_challenge || p.code_challenge_method !== "S256") return "PKCE with S256 is required";
  const client = p.client_id ? await env.POST_OFFICE.getByName("mail").getClient(p.client_id) : null;
  if (!client) return "Unknown client. Remove and re-add the server in your MCP client.";
  if (!client.redirectUris.includes(p.redirect_uri)) return "redirect_uri is not registered for this client";
  return null;
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function challengeOf(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 64 hex characters for one-time links. Only its SHA-256 is stored. */
export function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(body: object, status = 200): Response {
  return Response.json(body, { status, headers: { ...CORS, "cache-control": "no-store" } });
}
