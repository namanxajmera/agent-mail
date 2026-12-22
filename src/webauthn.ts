import type { Passkey } from "./passkey-store";

// Server side of WebAuthn for one owner, with ES256 (P-256) keys, which every passkey provider supports.
// Spec: https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion. Every function throws when a check fails.
// There is no attestation check: only someone with the setup code can register a passkey.

/** What the browser code in pages.ts sends. Binary fields are base64url. Untrusted. */
export type Credential = { id?: string; clientData?: string; authData?: string; signature?: string; publicKey?: string } | undefined;

const P256 = { name: "ECDSA", namedCurve: "P-256" };
const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;

export function newChallenge(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Checks a new passkey. The caller must still consume the returned challenge. */
export async function verifyRegistration(c: Credential, url: URL): Promise<{ challenge: string; passkey: Passkey }> {
  const { challenge, counter } = await checkContext(c, url, "webauthn.create");
  if (!c?.id || !c.publicKey) throw new Error("missing passkey ID or public key");
  await importKey(c.publicKey);
  return { challenge, passkey: { id: c.id, publicKey: c.publicKey, counter } };
}

/** Checks a sign-in with a stored passkey. The caller must still consume the returned challenge. */
export async function verifyAssertion(c: Credential, passkey: Passkey, url: URL): Promise<{ challenge: string; counter: number }> {
  const { challenge, counter, authData, clientData } = await checkContext(c, url, "webauthn.get");
  const signed = new Uint8Array(authData.length + 32);
  signed.set(authData);
  signed.set(await sha256(clientData), authData.length);
  const signature = fromDer(decode(c?.signature));
  if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await importKey(passkey.publicKey), signature, signed))) throw new Error("bad signature");
  // Synced passkeys always report 0. Any other counter must grow, or the passkey was cloned.
  if ((counter || passkey.counter) && counter <= passkey.counter) throw new Error("counter did not grow");
  return { challenge, counter };
}

/** The checks both steps share: right step, right site, and a user who was present and verified. */
async function checkContext(c: Credential, url: URL, type: string) {
  const [clientData, authData] = [decode(c?.clientData), decode(c?.authData)];
  const client = JSON.parse(new TextDecoder().decode(clientData)) as { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };
  if (client.type !== type || client.origin !== url.origin || client.crossOrigin || typeof client.challenge !== "string") throw new Error("wrong type or origin");
  if (authData.length < 37) throw new Error("authenticator data too short");
  const siteHash = await sha256(new TextEncoder().encode(url.hostname));
  if (!siteHash.every((byte, i) => byte === authData[i])) throw new Error("wrong site");
  if (!(authData[32] & USER_PRESENT) || !(authData[32] & USER_VERIFIED)) throw new Error("user not verified");
  return { challenge: client.challenge, counter: new DataView(authData.buffer).getUint32(33), clientData, authData };
}

function importKey(spki: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("spki", decode(spki), P256, false, ["verify"]);
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>));
}

function decode(value: string | undefined): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(String(value ?? "").replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

/** Turns a DER signature (SEQUENCE of two INTEGERs) into the 64 bytes r and s that WebCrypto takes. */
function fromDer(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(64);
  let at = 2;
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw new Error("malformed signature");
  for (const end of [32, 64]) {
    const length = der[at + 1];
    let value = der.subarray(at + 2, at + 2 + length);
    if (der[at] !== 2 || !length || value.length !== length) throw new Error("malformed signature");
    if (value[0] === 0) value = value.subarray(1);
    if (value.length > 32) throw new Error("malformed signature");
    out.set(value, end - value.length);
    at += 2 + length;
  }
  if (at !== der.length) throw new Error("malformed signature");
  return out;
}
