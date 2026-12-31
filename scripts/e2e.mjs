// End-to-end tests: starts the Worker on an empty database and uses it as the owner, the agents and outside senders do.
//   npm test
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, webcrypto } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 8799;
const BASE = `http://localhost:${PORT}`;
const [MAIN, SUPPORT, OWNER] = ["example.com", "second.example", "owner@example.org"];
const SETUP_CODE = "e2e-setup-code";
const state = mkdtempSync(join(tmpdir(), "agent-mail-e2e-"));

// SUPPORT acts as a support domain: every outside email is held, and all its inbound mail is forwarded.
const vars = { SETUP_CODE, BOOKING_HOSTS: `book.${SUPPORT}`, EXTRA_DOMAINS: SUPPORT, APPROVE_EVERY_SEND: `*@${SUPPORT}`, FORWARD_INBOUND: `*@${SUPPORT}`,
  FORWARD_UNKNOWN: `*@${SUPPORT}`, RESERVED_ADDRESSES: `boss@${SUPPORT}`, FORWARD_INBOUND_TO: OWNER };
let [server, log] = [null, ""];
function start(more = {}) {
  log = "";
  server = spawn("npx", ["cf", "dev", "--", "--port", String(PORT), "--strictPort"], {
    // Cloudflare's builder sets the real deploy options, so the ones the tests don't use are cleared.
    env: { ...process.env, ADDRESSES: undefined, APP_HOST: undefined, WORKER_NAME: undefined, RESTORE_FROM: undefined, ...vars, DOMAIN: MAIN, OWNER_EMAIL: "you@example.org", STATE_DIR: state, ...more },
    stdio: ["ignore", "pipe", "pipe"], detached: true });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (d) => (log += d));
}
const isUp = () => fetch(`${BASE}/health`).then((r) => r.ok, () => false);
async function restart(more) {
  const stopped = once(server, "exit");
  process.kill(-server.pid);
  await stopped;
  await until(async () => !(await isUp()));
  start(more);
  await until(isUp, 60_000);
}
process.on("exit", () => {
  try { process.kill(-server.pid); } catch { /* already stopped */ }
  rmSync(state, { recursive: true, force: true });
});

let failed = 0;
function check(label, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` :: ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
}
async function until(get, ms = 5000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 200))) {
    const value = await get();
    if (value || Date.now() > end) return value;
  }
}
start();
if (!(await until(isUp, 90_000))) {
  console.error(`cf dev did not start:\n${log.slice(-3000)}`);
  process.exit(1);
}

// Helpers: HTTP, a software passkey, MCP calls and incoming mail

async function post(path, body, headers = {}) {
  const res = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}
const b64u = (data) => Buffer.from(data).toString("base64url");
const sha = (data) => createHash("sha256").update(data).digest();
const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const credentialId = b64u(randomBytes(16));
const clientData = (type, challenge, origin = BASE) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
/** rpId hash, flags (user present and verified), signature counter. */
const authData = (counter, flags = 5) => Buffer.concat([sha("localhost"), Buffer.from([flags, 0, 0, 0, counter])]);

/** WebAuthn signatures are DER. WebCrypto returns r and s side by side. */
function der(raw) {
  const int = (b) => {
    while (b.length > 1 && b[0] === 0) b = b.subarray(1);
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
    return Buffer.concat([Buffer.from([2, b.length]), b]);
  };
  const body = Buffer.concat([int(raw.subarray(0, 32)), int(raw.subarray(32))]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}
async function register(challenge) {
  const publicKey = b64u(await webcrypto.subtle.exportKey("spki", keys.publicKey));
  return { id: credentialId, clientData: b64u(clientData("webauthn.create", challenge)), authData: b64u(authData(0)), publicKey };
}
let signCount = 0;
async function passkey({ origin, flags, counter = ++signCount } = {}) {
  const { challenge } = (await post("/passkey/options")).body;
  const [data, auth] = [clientData("webauthn.get", challenge, origin), authData(counter, flags)];
  const raw = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, Buffer.concat([auth, sha(data)]));
  return { id: credentialId, clientData: b64u(data), authData: b64u(auth), signature: b64u(der(Buffer.from(raw))) };
}

let cookie = "";
const ui = async (path) => (await fetch(`${BASE}/api/${path}`, { headers: { cookie } })).json();
const act = (path, body) => post(`/api/${path}`, body, { cookie, origin: BASE });

async function rpc(method, params, token) {
  const res = await post("/mcp", { jsonrpc: "2.0", id: 1, method, params }, token ? { authorization: `Bearer ${token}` } : {});
  return res.body?.result ?? { status: res.status, auth: res.headers.get("www-authenticate") };
}
async function tool(name, args, token) {
  const r = await rpc("tools/call", { name, arguments: args }, token);
  return r.isError ? { error: r.content[0].text } : r.structuredContent;
}
const next = async (token, filter = {}) => (await tool("wait_for_email", { timeoutSeconds: 5, ...filter }, token)).messages?.[0] ?? {};

/** Decides the agent request that waits, and returns the agent's notice. */
async function decide(token, action = "approve") {
  const [request] = (await ui("waiting")).requests;
  await act("request", { id: request.id, action });
  return { request, ...(await next(token, { subject: action === "approve" ? "Approved" : "Denied" })) };
}

/** Delivers a raw email the way Cloudflare does, with the headers its mail server adds on top. */
async function deliver(to, from, subject, body, { type = "text/plain", dmarc = "pass", extra = [], name = "Someone", id = `<${randomBytes(8).toString("hex")}@example.org>` } = {}) {
  const raw = ["Received: from mail.example.org by cloudflare-email.net (unknown) id x",
    `Authentication-Results: mx.cloudflare.net; dmarc=${dmarc} header.from=${from.split("@")[1]}`, ...extra,
    `From: "${name}" <${from}>`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: ${id}`, `Content-Type: ${type}`, "", body].join("\r\n");
  const res = await fetch(`${BASE}/cdn-cgi/local/email?from=${from}&to=${encodeURIComponent(to)}`, { method: "POST", body: raw });
  const captured = (await (await fetch(`${BASE}/cdn-cgi/local/explorer/api/local/email/routing`)).json()).result.find((e) => e.messageId === id);
  return { ok: res.ok, forwardedTo: captured?.forwards?.[0]?.recipient };
}

/** Connects an agent through OAuth as an MCP client does, approving with the passkey. */
async function connect(name, { redirect = "http://localhost:9/callback", site, isExisting } = {}) {
  const { client_id } = (await post("/register", { client_name: "Test", redirect_uris: [redirect] })).body;
  const verifier = randomBytes(32).toString("base64url");
  const query = `?${new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "s1",
    code_challenge: b64u(sha(verifier)), code_challenge_method: "S256" })}`;
  const approved = await post("/authorize", { query, name, site, isExisting, credential: await passkey() });
  if (!approved.body.redirectTo) return { error: approved.body.error };
  const back = new URL(approved.body.redirectTo).searchParams;
  const token = async (fields) => (await fetch(`${BASE}/token`, { method: "POST", body: new URLSearchParams({ client_id, ...fields }) })).json();
  const redeem = () => token({ grant_type: "authorization_code", code: back.get("code"), code_verifier: verifier, redirect_uri: redirect });
  const first = await redeem();
  const reused = await redeem();
  const second = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token });
  return { token: second.access_token, isSound: back.get("state") === "s1" && !!reused.error && !!first.access_token && !!second.access_token };
}

// Passkey and session

check("the API needs a session", (await fetch(`${BASE}/api/overview`)).status === 401);
check("setup refuses a wrong code", (await post("/setup/options", { code: "wrong" })).status === 401);
const options = (await post("/setup/options", { code: SETUP_CODE })).body;
const created = await post("/setup", { code: SETUP_CODE, credential: await register(options.challenge) });
check("setup creates the passkey", created.status === 200, created.body);
const guesses = await Promise.all(Array.from({ length: 15 }, () => post("/setup/options", { code: "wrong" })));
check("setup codes guessed at the same moment cannot pass the limit", guesses.filter((r) => r.status === 401).length === 9, guesses.map((r) => r.status));
const refused = async (credential) => (await post("/login", { credential })).status === 401;
check("login refuses a bad signature", await refused({ ...(await passkey()), signature: b64u(der(randomBytes(64))) }));
check("login refuses another site's answer", await refused(await passkey({ origin: "https://evil.example" })));
check("login refuses an answer without user verification", await refused(await passkey({ flags: 1 })));
const used = await passkey();
const login = await post("/login", { credential: used });
cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
check("login starts a session", login.status === 200 && Array.isArray((await ui("overview")).mailboxes), login.body);
check("a passkey answer works once", await refused(used));
check("login refuses a counter that went back", await refused(await passkey({ counter: 1 })));
check("the API refuses other origins", (await post("/api/disconnect", { id: "x" }, { cookie, origin: "https://evil.example" })).status === 403);

// Agents connect

const unauth = await rpc("initialize", {});
check("MCP without a token points to OAuth", unauth.status === 401 && unauth.auth?.includes("oauth-protected-resource"), unauth);
const alice = await connect("alice");
check("an agent connects, codes work once, refresh works", alice.isSound, alice);
const [A, B] = [alice.token, (await connect("bob")).token];
const [inboxA, inboxB] = [`alice@${MAIN}`, `bob@${MAIN}`];
check("an agent gets its inbox", (await tool("auth_me", {}, A)).inboxIds?.[0] === inboxA);
check("an unknown site must be typed", (await connect("eve", { redirect: "https://evil.example/cb" })).error?.includes("evil.example"));
const carol = () => connect("carol", { redirect: "https://app.example/cb", site: "app.example" });
check("a website cannot connect until the owner allows it", (await carol()).error?.includes("Connect an app")
  && (await connect("eve", { redirect: "https://claude.ai/cb" })).error?.includes("Connect an app"));
await act("connect", {});
check("a typed site connects after the owner allows it, once", (await carol()).isSound && !!(await carol()).error);
const uris = (n, length = 0) => post("/register", { redirect_uris: Array(n).fill(`https://app.example/${"x".repeat(length)}`) });
const refusals = [await uris(6), await uris(1, 2000), await post("/register", { redirect_uris: "x" }), await uris(5, 100_000)].map((r) => r.status);
check("registration refuses too many, too long or broken addresses", refusals.every((s) => s === 400), { refusals, log: log.slice(-1500) });
check("the same name reconnects to the same inbox", (await tool("auth_me", {}, (await connect("alice")).token)).inboxIds?.[0] === inboxA);
check("agents cannot read each other's mail", (await tool("list_messages", { inboxId: inboxB }, A)).error?.includes("not one of your"));

// Mail between agents

const waiting = tool("wait_for_email", { timeoutSeconds: 20 }, A);
await new Promise((r) => setTimeout(r, 500));
const hello = await tool("send_message", { inboxId: inboxB, to: [inboxA], subject: "hello", text: "Your code is 482913. See https://example.org/verify?t=1" }, B);
const got = (await waiting).messages?.[0] ?? {};
check("wait_for_email wakes, with code and link", got.codes?.[0] === "482913" && got.links?.[0] === "https://example.org/verify?t=1", got);
await ui(`thread?${new URLSearchParams({ inbox: inboxA, thread: got.threadId })}`);
const unread = async () => (await tool("list_messages", { inboxId: inboxA, unreadOnly: true }, A)).count;
check("mail the owner views stays unread for the agent", (await unread()) === 1);
for (let i = 0; i < 20; i++) await tool("reply_to_message", { inboxId: inboxA, messageId: got.messageId, text: `reply ${i}` }, A);
check("a reply marks it read", (await unread()) === 0);
check("a reply lands in the sender's thread", (await tool("get_thread", { inboxId: inboxB, threadId: hello.threadId }, B)).messageCount === 21);
check("a loop stops at 20 replies an hour", (await tool("reply_to_message", { inboxId: inboxA, messageId: got.messageId, text: "x" }, A)).error?.includes("ask your human"));

const [talk] = (await ui(`threads?${new URLSearchParams({ inbox: inboxA })}`)).filter((t) => t.thread_id === got.threadId);
check("the owner sees a thread as one conversation", talk?.count === 21, talk);
for (const label of ["", "sent", "received"]) {
  const same = (await ui(`threads?${new URLSearchParams({ domain: MAIN, label })}`)).filter((t) => /hello$/.test(t.subject));
  check(`mail between two agents is listed once (${label || "all"})`, same.length === 1, same);
}

// Attachments

const form = new FormData();
form.append("file", new Blob(["hello file"], { type: "text/plain" }), "notes.txt");
const { uploadUrl } = await tool("create_upload_url", {}, A);
const [upload] = (await (await fetch(uploadUrl, { method: "POST", body: form })).json()).attachments;
check("an upload link works once", (await fetch(uploadUrl, { method: "POST", body: form })).status === 404);
const boundless = new ReadableStream({ start(c) { for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } });
const huge = await fetch((await tool("create_upload_url", {}, A)).uploadUrl, { method: "POST", body: boundless, duplex: "half", headers: { "content-type": "multipart/form-data; boundary=b" } });
check("an upload without a stated size is still limited", huge.status === 413, huge.status);
check("agents cannot attach each other's files", (await tool("send_message", { inboxId: inboxB, to: [inboxA], attachments: [upload] }, B)).error?.includes("not found"));
const withFile = await tool("send_message", { inboxId: inboxA, to: [inboxB], subject: "file", attachments: [upload] }, A);
const file = await tool("get_attachment", { inboxId: inboxB, messageId: withFile.messageId, attachmentId: upload.attachmentId }, B);
check("the file arrives", file.text === "hello file" && (await (await fetch(file.downloadUrl)).text()) === "hello file", file);
const fileUrl = `${BASE}/api/file?${new URLSearchParams({ inbox: inboxB, message: withFile.messageId, id: upload.attachmentId })}`;
check("the owner can download it, others cannot", (await (await fetch(fileUrl, { headers: { cookie } })).text()) === "hello file" && (await fetch(fileUrl)).status === 401);
check("the mail page may play audio files, only ones it loaded itself", / media-src blob:;/.test((await fetch(`${BASE}/`, { headers: { cookie } })).headers.get("content-security-policy")));

// Mail to outside addresses waits for the owner

const outside = "someone@example.org";
const send = (subject, extra = {}) => tool("send_message", { inboxId: inboxA, to: [outside], subject, text: "private", ...extra }, A);
check("a new outside address is held", (await send("one")).status === "held");
let [held] = (await ui("waiting")).held;
check("the owner sees the held email", held?.message.text === "private" && held.newRecipients[0] === outside, held);
check("an unknown action sends nothing", (await act("held", { id: held.id })).status === 409 && (await ui("waiting")).held.length === 1);
await act("held", { id: held.id, action: "always" });
check("the agent hears it was sent", (await next(A)).subject === "Sent: one");
check("a second press does nothing", (await act("held", { id: held.id, action: "send" })).status === 409);
check("an allowed address needs no approval", (await send("two")).status === "sent");
check("files to outside are always held", (await send("three", { attachments: [upload] })).status === "held");
[held] = (await ui("waiting")).held;
await act("held", { id: held.id, action: "block" });
check("the agent hears it was blocked", (await next(A, { subject: "Blocked" })).subject === "Blocked: three");
const sentMail = await ui(`threads?${new URLSearchParams({ inbox: inboxA, label: "sent", q: outside })}`);
check("the owner sees what was sent, and only that", sentMail.map((m) => m.subject).join() === "two,one", sentMail);

const asking = "<asking@example.org>";
await deliver(inboxA, outside, "Question", "How much?", { id: asking });
const asked = await next(A, { subject: "Question" });
const replied = await tool("reply_to_message", { inboxId: inboxA, messageId: asked.messageId, text: "Ten.", cc: ["copy@example.org", outside.toUpperCase()], bcc: ["blind@example.org"] }, A);
check("a new address copied on a reply is held", replied.status === "held" && replied.waitingFor?.join() === "copy@example.org,blind@example.org", replied);
[held] = (await ui("waiting")).held;
check("the owner sees who a reply copies, each address once", held?.message.to.length === 1 && held.message.cc.join() === "copy@example.org" && held.message.bcc.join() === "blind@example.org", held);
await act("held", { id: held.id, action: "send" });
await next(A, { subject: "Sent: Re: Question" });
const chain = await tool("get_thread", { inboxId: inboxA, threadId: asked.threadId }, A);
check("a reply that copies someone stays in the thread", chain.messageCount === 3 && chain.messages[1].cc?.join() === "copy@example.org"
  && chain.messages[1].bcc?.join() === "blind@example.org" && chain.messages[1].inReplyTo === asking && chain.messages[1].references?.includes(asking), chain);


const askedRow = async () => (await ui(`threads?${new URLSearchParams({ inbox: inboxA })}`)).filter((t) => t.subject.includes("Question"));
let rows = await askedRow();
check("the owner sees the notice inside the conversation, not as a row or a count", rows.length === 1 && rows[0].count === 2 && rows[0].subject === "Re: Question" && rows[0].title === "Question"
  && (await ui(`thread?${new URLSearchParams({ inbox: inboxA, thread: asked.threadId })}`)).at(-1).labels.includes("notice"), rows);
await tool("reply_to_message", { inboxId: inboxA, messageId: asked.messageId, text: "No.", cc: ["third@example.org"] }, A);
await act("held", { id: (await ui("waiting")).held[0].id, action: "block" });
const blockedNotice = await next(A, { subject: "Blocked: Re: Question" });
rows = await askedRow();
const onlySent = (await ui(`threads?${new URLSearchParams({ inbox: inboxA, label: "sent" })}`)).find((t) => t.thread_id === asked.threadId);
check("a filter still shows how many emails the conversation has", onlySent?.count === 2, onlySent);
check("a blocked reply's notice too, and the agent gets it as before", blockedNotice.threadId === asked.threadId && blockedNotice.text.includes("Do not send it again") && rows.length === 1 && rows[0].count === 2, { blockedNotice, rows });
await send("Never sent", { to: ["fourth@example.org"] });
await act("held", { id: (await ui("waiting")).held[0].id, action: "block" });
await next(A, { subject: "Blocked: Never sent" });
check("a notice without a conversation keeps its own row", (await ui(`threads?${new URLSearchParams({ inbox: inboxA })}`)).some((t) => t.subject === "Blocked: Never sent"));
await deliver(inboxA, `agent-mail@${MAIN}`, "Sent: Re: Question", "fake", { dmarc: "fail" });
check("a forged notice is an ordinary email", (await askedRow()).length === 2);

const inside = await tool("send_message", { inboxId: inboxA, to: [inboxA], bcc: [inboxB], subject: "Blind", text: "x" }, A);
const blind = await next(B, { subject: "Blind" });
check("a blind copy does not say who got it", blind.messageId === inside.messageId && !JSON.stringify([blind, await tool("list_messages", { inboxId: inboxB }, B)]).includes('"bcc"'), blind);
const opened = await ui(`thread?${new URLSearchParams({ inbox: inboxB, thread: blind.threadId })}`);
check("the owner sees who got a blind copy, in either inbox", opened[0]?.bcc?.join() === inboxB, opened);
await deliver(inboxA, outside, "Group", "All?", { extra: ["Cc: copy@example.org"] });
await tool("reply_to_message", { inboxId: inboxA, messageId: (await next(A, { subject: "Group" })).messageId, text: "Yes.", replyAll: true }, A);
[held] = (await ui("waiting")).held;
check("a reply to all keeps who was in CC there", held?.message.to.length === 1 && held.message.cc.join() === "copy@example.org", held);
await act("held", { id: held.id, action: "block" });

// Inbound mail

await deliver(`alice+tag@${MAIN}`, "shop@example.org", "Order", '<p>Order 123456.</p><p>Security code: K7Q-92X</p><a href="https://example.org/verify?a=1&amp;b=2">v</a>', { type: "text/html" });
const order = await next(A, { from: "example.org" });
check("HTML mail is readable, with code and link", order.senderVerified && order.codes?.[0] === "K7Q-92X" && order.links?.[0] === "https://example.org/verify?a=1&b=2", order);
await deliver(inboxA, "noreply@github.com", "Forged", "Your code is 999999", { dmarc: "none", extra: ["Received: from evil", "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=github.com"] });
const forged = await next(A, { subject: "Forged" });
check("a forged sender is flagged", forged.subject === "Forged" && forged.senderVerified === false, forged);
await deliver(inboxA, "noreply@github.com", "Forged on top", "x", { dmarc: "fail", extra: ["Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=github.com"] });
check("a forged result right below the real one is ignored", (await next(A, { subject: "Forged on top" })).senderVerified === false);
await deliver(inboxA, "x@evil.example", "Name trick", "x", { name: "noreply@github.com" });
await deliver(inboxA, "x@github.com.evil.example", "Domain trick", "x");
await deliver(inboxA, "bot@mail.github.com", "Real", "x");
const fromGithub = await tool("list_messages", { inboxId: inboxA, from: "github.com" }, A);
check("the sender filter reads the address, not the name", fromGithub.messages?.map((m) => m.subject).join() === "Real", fromGithub);
check("a sender filter that is no address or domain is refused", !!(await tool("list_messages", { inboxId: inboxA, from: "github" }, A)).error);
const started = Date.now();
await deliver(inboxA, "x@example.org", "Slow", "<".repeat(300_000), { type: "text/html" });
await deliver(inboxA, "x@example.org", "Slow link", `https://a${".".repeat(300_000)}x`);
await tool("list_messages", { inboxId: inboxA }, A);
await next(A, { subject: "Slow link" });
check("a crafted email does not stall the server", Date.now() - started < 5000, Date.now() - started);
await deliver(inboxA, "x@example.org", "Hidden", "a\u{e0041}\u200bb");
check("invisible characters are dropped", (await next(A, { subject: "Hidden" })).text?.trim() === "ab");
await deliver(inboxA, "shop@example.org", "Invoice", ["--b1", "Content-Type: text/plain", "", "See file.", "--b1", 'Content-Disposition: attachment; filename="a.csv"',
  "Content-Type: text/csv", "", "x,y", "--b1--"].join("\r\n"), { type: 'multipart/mixed; boundary="b1"' });
check("an inbound attachment is stored", (await next(A, { subject: "Invoice" })).attachments?.[0]?.filename === "a.csv");
const withFileOf = (text) => deliver(inboxA, "shop@example.org", "Same ID", ["--b1", 'Content-Disposition: attachment; filename="a.txt"', "Content-Type: text/plain", "", text, "--b1--"].join("\r\n"),
  { type: 'multipart/mixed; boundary="b1"', id: "<same@example.org>" });
await withFileOf("first");
await withFileOf("other");
const same = await next(A, { subject: "Same ID" });
const kept = await tool("get_attachment", { inboxId: inboxA, messageId: same.messageId, attachmentId: same.attachments?.[0]?.attachmentId }, A);
check("a second email with the same ID cannot replace a file", kept.text?.trim() === "first", kept);
check("mail to an unknown address bounces", !(await deliver(`nobody@${MAIN}`, outside, "x", "x")).ok);

// Replies that do not name the email they answer

const threadIdOf = async (text) => (await tool("list_messages", { inboxId: inboxA, limit: 100 }, A)).messages.find((m) => m.preview === text)?.threadId;
const plainMail = async (from, subject, text, extra) => { await deliver(inboxA, from, subject, text, extra); return threadIdOf(text); };
const quote1 = await plainMail(outside, "Quote", "Quote, first");
await tool("send_message", { inboxId: inboxA, to: [outside], subject: "Re: Quote", text: "Quote, sent as new" }, A);
check("a new email with Re: joins the conversation with that person", !!quote1 && (await threadIdOf("Quote, sent as new")) === quote1);
check("so does their answer without a link to it", (await plainMail(outside, "RE: Re: Quote", "Quote, answer")) === quote1);
check("a link to an unknown email does not stop that", (await plainMail(outside, "Re: Quote", "Quote, unknown link", { extra: ["In-Reply-To: <gone@example.org>"] })) === quote1);
const apart = {
  "the same subject without Re:": await plainMail(outside, "Quote", "Quote, second"),
  "another person": await plainMail("other@example.org", "Re: Quote", "Quote, other person"),
  "a forged sender": await plainMail(outside, "Re: Quote", "Quote, forged", { dmarc: "fail" }),
  "another subject that ends the same": await plainMail(outside, "Re: New Quote", "Quote, other subject"),
};
for (const [what, id] of Object.entries(apart)) check(`${what} stays apart`, !!id && id !== quote1, id);
await tool("send_message", { inboxId: inboxA, to: ["other@example.org"], cc: [outside], subject: "Re: Quote", text: "Quote, copy" }, A);
[held] = (await ui("waiting")).held;
await act("held", { id: held.id, action: "send" });
check("someone in CC does not pull an email to another person in", (await threadIdOf("Quote, copy")) === apart["another person"]);

const doubtful = await plainMail("no-dmarc@example.org", "Fix this", "Fix, first", { dmarc: "none" });
await tool("send_message", { inboxId: inboxA, to: ["no-dmarc@example.org"], subject: "Re: Fix this", text: "Fix, sent as new" }, A);
[held] = (await ui("waiting")).held;
await act("held", { id: held.id, action: "send" });
check("a new email with Re: also joins an unverified sender's email", !!doubtful && (await threadIdOf("Fix, sent as new")) === doubtful);
check("that sender's next email still stays apart without a link", (await plainMail("no-dmarc@example.org", "Re: Fix this", "Fix, next", { dmarc: "none" })) !== doubtful);
await tool("send_message", { inboxId: inboxA, to: [outside], subject: "Re: Quote", text: "Quote, after the forged one" }, A);
check("the latest verified email goes before a later forged one, and before one to somebody else with a CC", (await threadIdOf("Quote, after the forged one")) === apart["the same subject without Re:"]);

// Unowned addresses on a domain that also gets ordinary mail

const stray = await deliver(`hi@${SUPPORT}`, "friend@example.org", "For the owner", "private note");
const box = (await ui("overview")).mailboxes.find((m) => m.address === `hi@${SUPPORT}`);
check("unowned mail is forwarded and shown to the owner", stray.forwardedTo === OWNER && box?.agent === null
  && (await ui(`threads?${new URLSearchParams({ inbox: box.address })}`))[0]?.subject === "For the owner", { stray, box });

// Leaks and broken input

const allowedOf = async (name) => (await ui("agents")).find((a) => a.name === name).allowed;
check("the owner sees which addresses an agent can email freely", (await allowedOf("alice")).join() === outside);
const link = "https://example.org/reset?token=abcdef0123456789abcdef";
await deliver(inboxA, "shop@example.org", "Reset", `Your login code is 771204\n${link}`);
await next(A, { subject: "Reset" });
for (const [what, text] of Object.entries({ "an API key": `key: sk-${"a1".repeat(12)}`, "a received code": "It is 771 204.", "a received sign-in link": `See ${link}`,
  "a password": "The password is hunter22", "a file link": file.downloadUrl })) {
  const { status } = await send(what, { text });
  const [h] = (await ui("waiting")).held;
  check(`${what} waits, also for an allowed address`, status === "held" && h?.message.warnings.length > 0, { status, h });
  if (h) await act("held", { id: h.id, action: "block" });
}
check("ordinary text to an allowed address does not wait", (await send("plain", { text: "Order 5512 ships on 3 May." })).status === "sent");
const trick = await send("trick", { to: [`evil@x.example, <${outside}>`] });
const [tricked] = await ui(`thread?${new URLSearchParams({ inbox: inboxA, thread: trick.threadId })}`);
check("mail goes only to the address that was checked", tricked?.to.join() === outside && !!(await send("two in one", { to: [`${outside},evil@x.example`] })).error, tricked);
await send("html", { to: ["html@example.org"], text: "nice", html: '<p>nice</p><p style="display:none">secret plan</p>' });
[held] = (await ui("waiting")).held;
check("the owner sees text that HTML hides", held.allText.includes("secret plan"), held);
await act("held", { id: held.id, action: "block" });
await act("disallow", { id: (await ui("agents")).find((a) => a.name === "alice").agentId, address: outside });
check("a removed address waits again", (await allowedOf("alice")).length === 0 && (await send("again")).status === "held");
await act("held", { id: (await ui("waiting")).held[0].id, action: "block" });

check("arguments of the wrong type are refused", (await tool("send_message", { inboxId: inboxA, to: outside, text: "x" }, A)).error?.includes("to must be an array")
  && !!(await tool("create_webhook", { url: "https://" }, A)).error && (await ui("waiting")).requests?.length === 0);
const batch = (n, params, token) => post("/mcp", Array.from({ length: n }, (_, id) => ({ jsonrpc: "2.0", id, method: "tools/call", params })), { authorization: `Bearer ${token}` });
const D = (await connect("dave")).token;
const draft = { name: "send_message", arguments: { inboxId: `dave@${MAIN}`, to: [outside], subject: "bulk", text: "x" } };
await tool("send_message", draft.arguments, D);
await act("held", { id: (await ui("waiting")).held[0].id, action: "always" });
const bulk = (await Promise.all([1, 2, 3].map(() => batch(20, draft, D)))).flatMap((r) => r.body);
check("sends at the same moment cannot pass the daily limit", bulk.filter((r) => !r.result.isError).length === 49, bulk.filter((r) => !r.result.isError).length);
check("a large batch is refused", (await batch(21, draft, D)).status === 400);

// Agent requests

check("a first inbox on a new domain waits", (await tool("create_inbox", { username: "hi", domain: SUPPORT }, A)).status === "pending");
check("the same request cannot be made twice", (await tool("create_inbox", { username: "hi", domain: SUPPORT }, A)).error?.includes("already asked"));
check("approval creates the inbox", (await decide(A)).subject === `Approved: create the inbox hi@${SUPPORT}`);
check("the approved inbox has the older mail, as read", (await tool("list_messages", { inboxId: `hi@${SUPPORT}`, subject: "For the owner" }, A)).count === 1
  && (await tool("list_messages", { inboxId: `hi@${SUPPORT}`, subject: "For the owner", unreadOnly: true }, A)).count === 0);
await send("other inbox", { to: ["carl@example.org"] });
check("an agent with a strict inbox needs approval for all its outside mail", (await ui("waiting")).held.at(-1)?.newRecipients.length === 0);
await act("held", { id: (await ui("waiting")).held.at(-1).id, action: "block" });
check("a second inbox there needs no approval", !!(await tool("create_inbox", { domain: SUPPORT }, A)).email);
await tool("create_inbox", { username: "boss", domain: SUPPORT }, A);
const denied = await decide(A, "deny");
check("a reserved address waits, and denial creates nothing", denied.request.detail.includes("reserved") && denied.subject?.startsWith("Denied")
  && !(await tool("auth_me", {}, A)).inboxIds.includes(`boss@${SUPPORT}`), denied);

const events = [];
const receiver = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c)).on("end", () => (events.push({ url: req.url, headers: req.headers, body }), res.writeHead(307, { location: "/elsewhere" }).end()));
});
await new Promise((r) => receiver.listen(0, r));
await tool("create_webhook", { url: `http://localhost:${receiver.address().port}/hook`, headers: { Authorization: "Bearer secret-key" } }, A);
const hook = await decide(A);
check("the owner sees header names, not values", hook.request.detail.includes("Authorization") && !hook.request.detail.includes("secret-key"), hook.request);
const ping = await tool("send_message", { inboxId: inboxB, to: [inboxA], subject: "ping", text: "secret body" }, B);
const event = (await until(() => events.find((e) => e.body.includes(ping.messageId)))) ?? { headers: {}, body: "" };
const signature = createHmac("sha256", Buffer.from(hook.text.match(/whsec_(\S+)/)[1], "base64"))
  .update(`${event.headers["svix-id"]}.${event.headers["svix-timestamp"]}.${event.body}`).digest("base64");
check("a webhook is signed, has its header and no email body", event.headers["svix-signature"] === `v1,${signature}`
  && event.headers.authorization === "Bearer secret-key" && !event.body.includes("secret body"), event);
await new Promise((r) => setTimeout(r, 500));
check("a webhook does not follow a redirect", events.length > 0 && !events.some((e) => e.url === "/elsewhere"), events.map((e) => e.url));
receiver.close();

await tool("delete_inbox", { inboxId: inboxB }, B);
await decide(B);
check("an approved delete removes the inbox", !(await tool("list_inboxes", {}, A)).inboxes.some((i) => i.inboxId === inboxB));

// The owner manages inboxes

const give = async (address, agent) => act("inbox", { action: "assign", address, agent: agent && (await ui("agents")).find((a) => a.name === agent).agentId });
const inboxIds = async (token) => (await tool("auth_me", {}, token)).inboxIds;
const shared = `shared@${SUPPORT}`, rest = `*@${SUPPORT}`, priv = `private@${SUPPORT}`;
await give(shared, "alice");
check("the owner adds an inbox for an agent", (await next(A, { subject: "You now have" })).inboxId === shared);
await deliver(shared, "x@example.org", "Old mail", "kept");
await tool("send_message", { inboxId: shared, to: ["new@example.org"], subject: "draft", text: "x" }, A);
await give(shared, "bob");
check("a moved inbox takes its mail to the new agent", (await tool("list_messages", { inboxId: shared, subject: "Old mail" }, B)).count === 1);
check("the old agent loses the inbox and its waiting emails", !(await inboxIds(A)).includes(shared)
  && !!(await tool("list_messages", { inboxId: shared }, A)).error && !(await ui("waiting")).held.some((h) => h.message.inbox_id === shared));
await act("inbox", { action: "close", address: shared });
check("a closed inbox leaves the agent, and the owner keeps its mail", !(await inboxIds(B)).includes(shared)
  && (await ui(`threads?${new URLSearchParams({ inbox: shared })}`)).some((t) => t.subject === "Old mail"));
check("closing the last inbox on a domain ends the right to add more there", (await tool("create_inbox", { username: "again", domain: SUPPORT }, B)).status === "pending");

await give(priv, "");
await give(rest, "bob");
await next(B, { subject: "You now have" });
const alias = await deliver(`brand-new@${SUPPORT}`, "x@example.org", "To an alias", "hi");
const caught = await next(B, { subject: "To an alias" });
check("an agent can get every other address on a domain", caught.inboxId === rest && caught.to[0] === `brand-new@${SUPPORT}` && alias.forwardedTo === OWNER, { caught, alias });
check("that inbox cannot send", (await tool("reply_to_message", { inboxId: rest, messageId: caught.messageId, text: "x" }, B)).error?.includes("only receives"));
const secret = await deliver(priv, "x@example.org", "Your login code", "123456");
check("a private address stays with the owner", secret.forwardedTo === OWNER && (await tool("list_messages", { inboxId: rest, subject: "login code" }, B)).count === 0
  && (await ui(`threads?${new URLSearchParams({ inbox: priv })}`))[0]?.subject === "Your login code", secret);
check("an agent cannot take a private address", !!(await tool("create_inbox", { username: "private", domain: SUPPORT }, A)).error);
check("an address on another domain is refused", (await post("/api/inbox", { action: "assign", address: "x@elsewhere.example", agent: "" }, { cookie, origin: BASE })).status === 409);
await act("inbox", { action: "close", address: rest });

// A new agent takes over an address the owner has

const mine = `mine@${MAIN}`, caughtOnly = `caught@${SUPPORT}`;
await give(mine, "");
await deliver(mine, "x@example.org", "Before the agent", "x");
check("a new address cannot be one that exists", (await connect(mine)).error?.includes("already in use"));
const M = (await connect(mine, { isExisting: true })).token;
await deliver(mine, "x@example.org", "For the agent", "x");
const olderFirst = (await tool("list_messages", { inboxId: mine }, M)).messages;
check("a new agent takes over an inbox only the owner had, with its older mail", (await inboxIds(M)).join() === mine
  && olderFirst.map((m) => m.subject).join() === "For the agent,Before the agent", olderFirst);
check("the older mail counts as read", olderFirst.map((m) => m.labels.includes("unread")).join() === "true,false"
  && (await next(M)).subject === "For the agent");

// A conversation goes on while the owner takes the address back, and after an agent has it again

const refer = (id) => ({ extra: [`In-Reply-To: ${id}`, `References: ${id}`] });
const talk1 = { id: "<talk1@example.org>" };
await deliver(mine, outside, "Long talk", "one", talk1);
await next(M, { subject: "Long talk" });
await give(mine, "");
await deliver(mine, outside, "Re: Long talk", "two", { id: "<talk2@example.org>", ...refer(talk1.id) });
const ownerSees = async () => (await ui(`threads?${new URLSearchParams({ inbox: mine })}`)).filter((t) => /^(Re: )?Long talk$/.test(t.subject));
let long = await ownerSees();
check("the owner sees one conversation after taking the inbox back", long.length === 1 && long[0].count === 2, long);
const whole = await ui(`thread?${new URLSearchParams({ inbox: long[0].inbox_id, thread: long[0].thread_id })}`);
check("the owner opens all of it", whole.map((m) => m.text.trim()).join() === "one,two", whole);
check("the agent cannot read it meanwhile", !!(await tool("list_messages", { inboxId: mine }, M)).error);
await give(mine, "mine");
const handed = await tool("get_message", { inboxId: mine, messageId: "<talk2@example.org>" }, M);
check("the agent gets the mail from the time without it", handed.text?.trim() === "two", handed);
await tool("reply_to_message", { inboxId: mine, messageId: handed.messageId, text: "three" }, M);
await act("held", { id: (await ui("waiting")).held.find((h) => h.message.inbox_id === mine)?.id, action: "send" });
long = await ownerSees();
check("the agent's reply to older mail stays in the conversation", long.length === 1 && long[0].count === 3, long);

const reopened = `reopened@${MAIN}`;
await give(reopened, "");
await deliver(reopened, outside, "Private so far", "x");
await act("inbox", { action: "close", address: reopened });
check("an agent cannot take an address with older mail by itself", (await tool("create_inbox", { username: "reopened" }, M)).status === "pending");
const reopening = (await ui("waiting")).requests.find((r) => r.title.includes(reopened));
await act("request", { id: reopening?.id, action: "approve" });
check("the owner is told it has mail, and the agent then gets it", reopening?.detail.includes("already has mail")
  && (await tool("list_messages", { inboxId: reopened }, M)).messages?.[0]?.subject === "Private so far", reopening);

check("an inbox another agent has cannot be taken over", (await connect(mine, { isExisting: true })).error?.includes("already in use")
  && (await inboxIds(M))[0] === mine);
await deliver(caughtOnly, "x@example.org", "Forwarded", "x");
check("a new agent takes over an address that was only forwarded", (await inboxIds((await connect(caughtOnly, { isExisting: true })).token)).join() === caughtOnly);
await give(`mine@${SUPPORT}`, "");
check("a name in use does not hand out the other agent's mail", (await inboxIds((await connect(`mine@${SUPPORT}`, { isExisting: true })).token)).join() === `mine@${SUPPORT}`
  && (await ui("agents")).some((a) => a.name === "mine-2"));

// A support inbox: every outside email is held, every time

const S = (await connect(`support@${SUPPORT}`)).token;
const question = await deliver(`support@${SUPPORT}`, "customer@example.org", "Cancel?", "How do I cancel?");
check("support mail is also forwarded", question.forwardedTo === OWNER, question);
const ask = await next(S);
const answer = (extra) => tool("reply_to_message", { inboxId: `support@${SUPPORT}`, messageId: ask.messageId, text: "In settings.", ...extra }, S);
check("html the owner cannot fully review is refused", (await answer({ html: "<p>x</p>" })).error?.includes("plain text"));
await answer();
[held] = (await ui("waiting")).held;
check("the owner sees the draft and the question", held?.original?.text.includes("How do I cancel?") && held.newRecipients.length === 0, held);
await act("held", { id: held.id, action: "always" });
check("the next reply is held again", (await answer()).status === "held");

// The owner chooses per domain whether every outside email waits

await act("held", { id: (await ui("waiting")).held.find((h) => h.message.inbox_id === `support@${SUPPORT}`)?.id, action: "block" });
const choose = (domain, isEverySend) => act("approval", { domain, isEverySend });
const approvals = async () => (await ui("overview")).approvals;
const fromSupport = (text) => answer({ text });
check("APPROVE_EVERY_SEND counts until the owner chooses", (await approvals())[SUPPORT].isEverySend && !(await approvals())[SUPPORT].isChosen && !(await approvals())[MAIN].isEverySend, await approvals());
const noChoice = [await choose(SUPPORT), await choose(SUPPORT, "false"), await choose("elsewhere.example", false)];
check("a broken choice changes nothing", noChoice.every((r) => r.status === 409) && !(await approvals())[SUPPORT].isChosen, noChoice);
const byAgent = await post("/api/approval", { domain: SUPPORT, isEverySend: false }, { authorization: `Bearer ${S}`, origin: BASE });
check("an agent cannot change it", byAgent.status === 401 && (await approvals())[SUPPORT].isEverySend, byAgent);
await choose(SUPPORT, false);
const firstMail = await fromSupport("After the switch.");
[held] = (await ui("waiting")).held.filter((h) => h.message.inbox_id === `support@${SUPPORT}`);
check("the owner's choice wins, and a new address still waits", firstMail.status === "held" && held?.newRecipients.join() === "customer@example.org" && (await approvals())[SUPPORT].isChosen, { firstMail, held });
await act("held", { id: held?.id, action: "always" });
check("then an allowed address needs no approval", (await fromSupport("No wait.")).status === "sent");
await choose(SUPPORT, true);
check("turned on again, the allowed address waits too", (await fromSupport("Wait.")).status === "held"
  && (await ui("agents")).find((a) => a.inboxes.includes(`support@${SUPPORT}`)).approvesEverySend);
const F = (await connect("frank")).token;
const frank = (to) => tool("send_message", { inboxId: `frank@${MAIN}`, to: [to], subject: "frank", text: "x" }, F);
await frank("known@example.org");
await act("held", { id: (await ui("waiting")).held.find((h) => h.agent === "frank")?.id, action: "always" });
const beforeOn = (await frank("known@example.org")).status;
await choose(MAIN, true);
check("a domain that was off can be turned on", beforeOn === "sent" && (await frank("known@example.org")).status === "held", beforeOn);
await choose(MAIN, false);
check("and off again", (await frank("known@example.org")).status === "sent");
for (const h of (await ui("waiting")).held.filter((h) => h.agent === "frank" || h.message.inbox_id === `support@${SUPPORT}`)) await act("held", { id: h.id, action: "block" });

// The owner takes an agent off a domain, and removes one

const E = (await connect("erin")).token;
const erin = async () => (await ui("agents")).find((a) => a.name === "erin");
for (const name of ["erin", "erin2"]) await give(`${name}@${SUPPORT}`, "erin");
await deliver(`erin@${SUPPORT}`, "x@example.org", "Before", "x");
const { agentId: erinId } = await erin();
await act("leave", { id: erinId, domain: SUPPORT });
check("an agent taken off a domain keeps its other inboxes", (await inboxIds(E)).join() === `erin@${MAIN}` && !!(await tool("list_messages", { inboxId: `erin@${SUPPORT}` }, E)).error);
check("it must ask before it adds an inbox there again", (await tool("create_inbox", { username: "erin3", domain: SUPPORT }, E)).status === "pending");
await deliver(`erin@${SUPPORT}`, "x@example.org", "After", "x");
const keptMail = (await ui(`threads?${new URLSearchParams({ inbox: `erin@${SUPPORT}` })}`)).map((t) => t.subject);
check("the owner keeps the old mail there and gets the new", ["Before", "After"].every((s) => keptMail.includes(s)), keptMail);
await tool("send_message", { inboxId: `erin@${MAIN}`, to: [outside], subject: "erin waits", text: "x" }, E);
await act("remove", { id: erinId });
const left = await ui("waiting");
check("a removed agent is gone, with all that it waits for", !(await erin()) && (await rpc("ping", {}, E)).status === 401
  && !left.held.some((h) => h.agent === "erin") && !left.requests.some((r) => r.agent === "erin"), left);
check("its inbox stays with the owner", (await ui("overview")).mailboxes.some((m) => m.address === `erin@${MAIN}` && !m.agent));
await act("inbox", { action: "close", address: `erin@${MAIN}` });
check("its name can connect again as a new agent", (await connect("erin")).isSound && (await erin()).agentId !== erinId && (await erin()).allowed.length === 0);

// The owner sees which apps use an agent, and signs one out

const dave = async () => (await ui("agents")).find((a) => a.name === "dave");
const [first] = (await dave()).apps;
await act("connect", {});
const D2 = (await connect("dave", { redirect: "https://claude.ai/cb" })).token;
const { agentId: daveId, apps } = await dave();
const added = apps.find((a) => a.clientId !== first.clientId);
check("the owner sees each app of an agent, with its name and site", apps.length === 2 && first.name === "Test" && first.sites.join() === "localhost"
  && added?.sites.join() === "claude.ai" && Math.abs(Date.now() - Date.parse(added.renewedAt)) < 60_000, apps);
await act("disconnect-app", { id: daveId, clientId: added.clientId });
check("signing one app out leaves the others signed in", (await rpc("ping", {}, D2)).status === 401 && !(await rpc("ping", {}, D)).status
  && (await dave()).apps.map((a) => a.clientId).join() === first.clientId);

// The owner renames an agent

const [beforeRename, sameAsBefore] = [await dave(), ({ name, lastSeen, ...a }) => JSON.stringify(a)];
const rename = (name, id = daveId) => act("rename", { id, name });
const renamed = await rename(" Sales ");
const sales = (await ui("agents")).find((a) => a.agentId === daveId);
check("a renamed agent keeps its inboxes, apps and allowed addresses", renamed.status === 200 && sales.name === "sales" && sameAsBefore(sales) === sameAsBefore({ ...beforeRename, lastSent: sales.lastSent }), { renamed, sales });
const me = await tool("auth_me", {}, D);
check("its app stays signed in and sees the new name", me.name === "sales" && me.inboxIds.join() === `dave@${MAIN}`, me);
await tool("send_message", { inboxId: mine, to: [outside], subject: "waits", text: "x" }, M);
await rename("post", (await ui("agents")).find((a) => a.name === "mine").agentId);
const asPost = (await ui("waiting")).held.find((h) => h.message.subject === "waits");
check("its waiting email shows the new name", asPost?.agent === "post", asPost);
await act("held", { id: asPost?.id, action: "block" });
const badNames = [await rename("alice"), await rename("agent-mail"), await rename("two words"), await rename(""), await rename("ghost", "no-such-id")];
check("a name that is taken, reserved or broken is refused", badNames.every((r) => r.status === 409) && (await tool("auth_me", {}, D)).name === "sales", badNames.map((r) => r.body));
check("the new name reconnects to the same inbox", (await inboxIds((await connect("sales")).token)).join() === `dave@${MAIN}`);

// Booking calendar

{
  const BOOK = `book.${SUPPORT}`;
  /** A request to the booking host, as a visitor makes it. */
  const visit = (path, body, host = BOOK) => new Promise((resolve, reject) => {
    const req = httpRequest(`${BASE}${path}`, { method: body ? "POST" : "GET", headers: { host, "content-type": "application/json" } }, async (res) => {
      let text = "";
      for await (const part of res) text += part;
      let data = null;
      try { data = JSON.parse(text); } catch { /* a page */ }
      resolve({ status: res.statusCode, text, data });
    }).on("error", reject);
    req.end(body && JSON.stringify(body));
  });
  const calendarInbox = `hello@${SUPPORT}`;
  await act("inbox", { action: "assign", address: calendarInbox, agent: "" });
  const always = Array(7).fill([["00:00", "23:59"]]);
  const settings = { domain: SUPPORT, isOpen: true, name: "Second", title: "Intro </script> call", minutes: 30, timeZone: "America/New_York", hours: always, inboxId: calendarInbox,
    place: "https://meet.example.org/secret-room", noticeHours: 2, daysAhead: 10 };
  check("a page is closed until the owner sets it up", (await visit("/")).text.includes("No bookings are taken") && (await visit("/slots")).status === 404);
  const refusals = await Promise.all([{ inboxId: inboxA }, { timeZone: "Mars/Base" }, { hours: Array(7).fill([]) }, { hours: Array(7).fill(null) }, { hours: [[["17:00", "09:00"]], ...always.slice(1)] }, { hours: [[["09:00", "12:00"], ["11:00", "15:00"]], ...always.slice(1)] }, { minutes: 7 }, { daysAhead: 900 }]
    .map((wrong) => act("calendar", { ...settings, ...wrong })));
  check("wrong calendar settings are refused", refusals.every((r) => r.status === 409), refusals.map((r) => r.body));
  check("only the owner changes a calendar", (await post("/api/calendar", settings)).status === 401);
  await act("calendar", settings);
  const publicPage = await visit("/");
  check("the page is public and keeps the place and inbox private", publicPage.text.includes("Intro ") && !publicPage.text.includes("secret-room") && !publicPage.text.includes(calendarInbox) && publicPage.text.split("</script>").length === 2);
  check("the booking host serves nothing else", (await Promise.all(["/login", "/api/overview", "/mcp", "/agents.md", "/setup", "/health"].map((p) => visit(p)))).every((r) => r.status === 404));
  check("a domain with its own host is not on the main one", (await fetch(`${BASE}/book/${SUPPORT}`)).status === 404 && (await fetch(`${BASE}/book/${MAIN}`)).status === 200);

  const slotsNow = async () => (await visit("/slots")).data.slots;
  const free = await slotsNow();
  check("slots keep the notice and the days ahead", Date.parse(free[0]) >= Date.now() + 2 * 3600_000 - 5000 && Date.parse(free.at(-1)) < Date.now() + 11 * 24 * 3600_000 && free.length > 400, [free[0], free.at(-1), free.length]);
  const clock = (iso) => new Date(iso).toLocaleTimeString("en-GB", { timeZone: "America/New_York", timeStyle: "short" });
  await act("calendar", { ...settings, hours: Array(7).fill([["15:00", "17:00"], ["09:00", "12:00"]]) });
  const office = await slotsNow();
  check("slots follow the blocks of hours in the owner's time zone", [...new Set(office.map(clock))].sort().join() === "09:00,09:30,10:00,10:30,11:00,11:30,15:00,15:30,16:00,16:30", [...new Set(office.map(clock))]);
  await act("calendar", settings);

  const start = free[10], guest = { startsAt: start, name: "Dana visit evil.example now", email: "Dana@example.org", notes: "Secret notes", timeZone: "Europe/Berlin" };
  check("a booking needs a name, an email and a free time", (await Promise.all([{ name: "" }, { email: "dana" }, { startsAt: "2020-01-01T00:00:00.000Z" }, { startsAt: free[11].replace(":00.000Z", ":01.000Z") }].map((w) => visit("/book", { ...guest, ...w })))).map((r) => r.status).join() === "400,400,409,409");
  const race = await Promise.all([visit("/book", guest), visit("/book", { ...guest, email: "eve@example.org" })]);
  check("two visitors cannot take the same time", race.map((r) => r.status).sort().join() === "200,409" && race.every((r) => r.status !== 200 || r.data.isEmailed), race.map((r) => r.data));
  check("a booked time is gone", !(await slotsNow()).includes(start));
  const [booked] = (await ui("calendar")).bookings;
  check("the owner sees the booking", booked?.startsAt === start && booked.notes === "Secret notes", booked);
  const [bookedRow] = await ui(`threads?inbox=${calendarInbox}`);
  const readMail = () => ui(`thread?inbox=${encodeURIComponent(bookedRow.inbox_id)}&thread=${bookedRow.thread_id}`);
  const [confirmation] = await readMail();
  check("the confirmation has the time, the place and the file", confirmation.to[0] === booked.email && /Europe\/Berlin/.test(confirmation.text) && confirmation.text.includes(settings.place) && confirmation.attachments?.[0]?.filename === "call.ics", confirmation);
  check("the confirmation repeats nothing a stranger could use as a message", !/evil\.example|Secret notes/.test(confirmation.text), confirmation.text);
  const ics = await (await fetch(`${BASE}/api/file?${new URLSearchParams({ inbox: confirmation.inbox_id, message: confirmation.message_id, id: confirmation.attachments[0].attachment_id })}`, { headers: { cookie } })).text();
  check("the calendar file is valid", ics.includes(`DTSTART:${start.replace(/[-:]|\.000/g, "")}\r\n`) && ics.includes("METHOD:PUBLISH") && ics.split("\r\n").every((l) => Buffer.byteLength(l) <= 75), ics);

  const remind = (at) => fetch(`${BASE}/cdn-cgi/local/scheduled?${new URLSearchParams({ cron: "*/5 * * * *", time: String(at) })}`).then((r) => r.status);
  await remind(Date.parse(start) - 61 * 60_000);
  check("no reminder goes out more than an hour ahead", (await readMail()).length === 1);
  await remind(Date.parse(start) - 59 * 60_000);
  await remind(Date.parse(start) - 54 * 60_000);
  const reminders = (await readMail()).slice(1);
  check("the visitor gets one reminder, with the place and the cancel link", reminders.length === 1 && reminders[0].subject.startsWith("Reminder") && reminders[0].text.includes(settings.place)
    && reminders[0].text.includes(confirmation.text.match(/\/cancel\/\S+/)[0]) && !reminders[0].attachments?.length, reminders);
  check("the owner's page does not get the cancel link", !("cancelToken" in booked) && !!booked.bookingId);

  const cancelPath = new URL(confirmation.text.match(/https:\/\/\S+\/cancel\/\S+/)[0]).pathname;
  check("opening the cancel link cancels nothing", (await visit(cancelPath)).status === 200 && (await ui("calendar")).bookings.length === 1);
  check("a wrong cancel link finds nothing", (await visit(`/cancel/${"x".repeat(43)}`)).text.includes("not found") && (await visit("/cancel")).status === 404);
  check("the visitor can cancel once", (await visit(cancelPath, {})).status === 200 && (await visit(cancelPath, {})).status === 409 && (await slotsNow()).includes(start));

  const again = await visit("/book", { ...guest, startsAt: free[20] });
  const [second] = (await ui("calendar")).bookings;
  check("the owner can cancel", again.status === 200 && (await act("booking", { id: second.bookingId })).status === 200 && (await ui("calendar")).bookings.length === 0);
  const told = (await ui(`threads?inbox=${calendarInbox}`))[0];
  check("the visitor hears that it is cancelled, in the same conversation", told.subject.startsWith("Cancelled") && told.count === 2, told);
  await remind(Date.parse(free[20]) - 30 * 60_000);
  check("a cancelled booking gets no reminder", (await ui(`threads?inbox=${calendarInbox}`))[0].count === 2);
  await act("block", { action: "add", startsAt: free[30], endsAt: free[32] });
  const blocked = await slotsNow();
  check("a blocked time is not offered", !blocked.includes(free[30]) && !blocked.includes(free[31]) && blocked.includes(free[32]));
  await act("block", { action: "remove", id: (await ui("calendar")).blocks[0].blockId });
  check("it is free again after that", (await slotsNow()).includes(free[30]));
  const three = [];
  for (const n of [40, 50, 60]) three.push((await visit("/book", { ...guest, startsAt: free[n] })).status);
  check("one address holds at most two bookings", three.join() === "200,200,429", three);
}

// Backup. The restore is tested at the end.

async function backUp() {
  await fetch(`${BASE}/cdn-cgi/local/scheduled`);
  return until(() => log.match(/Backup finished: (\S+)/)?.[1]);
}
/** All the owner can see: inboxes, threads and agents. Without how the last webhook call went, because a retry may still be running. */
const snapshot = async () => JSON.stringify([await ui("calendar"), (await ui("overview")).mailboxes, await approvals(), await ui("threads"), (await ui("agents")).map(({ apps, connected, lastSeen, webhooks, ...a }) => ({ ...a, webhooks: webhooks.map((w) => w.url) }))]);
const { uploadUrl: backupUpload } = await tool("create_upload_url", {}, A);
const [saved] = (await (await fetch(backupUpload, { method: "POST", body: form })).json()).attachments;
const sentFile = await tool("send_message", { inboxId: inboxA, to: [inboxA], subject: "keep me", text: "é".repeat(200_000), attachments: [saved] }, A);
const savedUrl = `${BASE}/api/file?${new URLSearchParams({ inbox: inboxA, message: sentFile.messageId, id: saved.attachmentId })}`;
const readFile = async () => (await fetch(savedUrl, { headers: { cookie } })).text();
const before = await snapshot();
const backup = await backUp();
check("the nightly run makes a backup", !!backup && before.includes("keep me") && (await readFile()) === "hello file", log.slice(-1500));

// Kill switch and sign-out

const bob = (await ui("agents")).find((a) => a.name === "bob");
const bobsLink = (await tool("create_upload_url", {}, B)).uploadUrl;
await act("disconnect", { id: bob.agentId });
check("a disconnected agent's file links stop working", (await fetch(bobsLink, { method: "POST", body: form })).status === 404);
check("a disconnected agent is locked out", (await rpc("ping", {}, B)).status === 401);
await act("logout", {});
check("sign-out ends the session", (await fetch(`${BASE}/api/overview`, { headers: { cookie } })).status === 401);

// Restore

const signIn = async () => (cookie = (await post("/login", { credential: await passkey({ counter: (signCount += 1) }) })).headers.get("set-cookie")?.split(";")[0] ?? "");
await signIn();
const closed = await act("inbox", { action: "close", address: inboxA });
const changed = await snapshot();
check("mail changes after the backup", closed.status === 200 && changed !== before && (await readFile()) !== "hello file", closed.body);
const outcome = () => until(() => log.match(/Your mail was restored.*|The mail restore failed.*/)?.[0], 20_000);

await restart({ RESTORE_FROM: "no-such-backup" });
await ui("overview"); // Using the database starts the restore.
const [failure, unchanged] = [await outcome(), await snapshot()];
const differs = [...unchanged].findIndex((char, i) => char !== changed[i]);
check("a restore from an unknown backup changes nothing", failure?.includes("failed") && unchanged === changed, [failure, changed.slice(differs - 150, differs + 100), unchanged.slice(differs - 150, differs + 100)]);

const databases = readdirSync(state, { recursive: true }).filter((p) => /(^|\/)do$/.test(p));
for (const path of databases) rmSync(join(state, path), { recursive: true });
await restart({ RESTORE_FROM: backup });
check("the mail database is gone", databases.length === 1 && (await fetch(`${BASE}/api/overview`, { headers: { cookie } })).status === 401, databases);
check("the backup is restored", (await outcome())?.includes("was restored"), log.slice(-1500));
await signIn();
const after = await snapshot();
check("every inbox, thread and agent is back", after === before, { before: before.length, after: after.length });
check("files are back", (await readFile()) === "hello file", await readFile());
check("agents have to connect again", (await rpc("ping", {}, A)).status === 401);
await deliver(inboxA, "late@example.org", "After the restore", "hi");
await restart({ RESTORE_FROM: backup });
await ui("overview");
await new Promise((r) => setTimeout(r, 1500));
check("a restore runs once", !/restore/i.test(log.replaceAll(backup, "")) && JSON.stringify(await ui("threads")).includes("After the restore"), log.slice(-800));

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
