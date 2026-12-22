import { readUpTo } from "./body";
import { randomToken, sha256 } from "./oauth";
import { loginPage, page, setupPage } from "./pages";
import type { Env } from "./types";
import { newChallenge, verifyAssertion, verifyRegistration, type Credential } from "./webauthn";

// The owner's passkey: /setup creates it, /login starts a browser session for the mail UI, and /authorize
// (oauth.ts) asks for it again each time an agent connects.

// __Host- makes the browser refuse the cookie unless it is Secure, for this host only, and Path=/.
const COOKIE = "__Host-agent_mail";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

// Anyone can call the sign-in endpoints, so they keep no more than this.
export const MAX_BODY_BYTES = 64 * 1024;

const office = (env: Env) => env.POST_OFFICE.getByName("mail");
export const json = (body: object, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
export async function bodyOf(request: Request): Promise<Record<string, any>> {
  const bytes = await readUpTo(request, MAX_BODY_BYTES);
  try { return JSON.parse(new TextDecoder().decode(bytes ?? undefined)) ?? {}; } catch { return {}; }
}

export async function handlePasskey(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  switch (`${request.method} ${pathname}`) {
    case "GET /login":
      return loginPage();
    case "POST /login":
      return login(request, env);
    case "POST /passkey/options":
      return signInOptions(request, env);
    case "GET /setup":
      return env.SETUP_CODE ? setupPage() : page("Setup is off", "Set the SETUP_CODE secret to turn it on.");
    case "POST /setup/options":
      return setupOptions(request, env);
    case "POST /setup":
      return setup(request, env);
  }
  return null;
}

/** Checks a passkey signature over a challenge from /passkey/options. */
export async function verifyPasskey(request: Request, env: Env, credential: Credential): Promise<boolean> {
  const passkey = (await office(env).passkeys()).find((p) => p.id === credential?.id);
  if (!passkey) return false;
  try {
    const { challenge, counter } = await verifyAssertion(credential, passkey, new URL(request.url));
    if (!(await office(env).consumeChallenge(challenge, "authenticate"))) return false;
    await office(env).setCounter(passkey.id, counter);
    return true;
  } catch (err) {
    console.warn("passkey check failed", String(err));
    return false;
  }
}

export async function hasSession(request: Request, env: Env): Promise<boolean> {
  const token = sessionToken(request);
  return !!token && (await office(env).validSession(await sha256(token)));
}

export async function logout(request: Request, env: Env): Promise<Response> {
  await office(env).endSession(await sha256(sessionToken(request) ?? ""));
  return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` });
}

function sessionToken(request: Request): string | undefined {
  return request.headers.get("cookie")?.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
}

async function login(request: Request, env: Env): Promise<Response> {
  const { credential } = await bodyOf(request);
  if (!(await verifyPasskey(request, env, credential))) return json({ error: "Passkey check failed" }, 401);
  const token = randomToken();
  await office(env).createSession(await sha256(token), SESSION_TTL_MS);
  return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}` });
}

/** The browser code in pages.ts turns these into WebAuthn options. */
async function signInOptions(request: Request, env: Env): Promise<Response> {
  const known = await office(env).passkeys();
  if (!known.length) return json({ error: "No passkey yet. Create one at /setup first." }, 409);
  const challenge = newChallenge();
  await office(env).saveChallenge(challenge, "authenticate");
  return json({ challenge, ids: known.map((p) => p.id) });
}

/** Setup works only while the SETUP_CODE secret exists. Returns the request body, or the refusal. */
async function checkSetupCode(request: Request, env: Env): Promise<Record<string, any> | Response> {
  if (!env.SETUP_CODE) return json({ error: "Setup is off" }, 404);
  const body = await bodyOf(request);
  // Counted before the check, so guesses sent at the same moment cannot pass the limit together.
  const attempt = await office(env).startSetupAttempt();
  if (attempt === null) return json({ error: "Too many wrong codes. Try again in 15 minutes." }, 429);
  // Hashes have equal length, so comparing them does not leak how much of the code matched.
  if ((await sha256(String(body.code ?? ""))) !== (await sha256(env.SETUP_CODE))) {
    return json({ error: "Wrong setup code" }, 401);
  }
  await office(env).forgetSetupAttempt(attempt);
  return body;
}

async function setupOptions(request: Request, env: Env): Promise<Response> {
  const body = await checkSetupCode(request, env);
  if (body instanceof Response) return body;
  const challenge = newChallenge();
  await office(env).saveChallenge(challenge, "register");
  return json({ challenge, ids: (await office(env).passkeys()).map((p) => p.id) });
}

async function setup(request: Request, env: Env): Promise<Response> {
  const body = await checkSetupCode(request, env);
  if (body instanceof Response) return body;
  try {
    const { challenge, passkey } = await verifyRegistration(body.credential, new URL(request.url));
    if (!(await office(env).consumeChallenge(challenge, "register"))) throw new Error("unknown or expired challenge");
    await office(env).addPasskey(passkey);
    return json({ ok: true });
  } catch (err) {
    console.warn("passkey registration failed", String(err));
    return json({ error: "Passkey registration failed" }, 400);
  }
}
