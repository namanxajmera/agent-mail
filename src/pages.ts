import book from "./book.html";
import type { Booking, Calendar } from "./calendar";
import mail from "./mail.html";
import xlsx from "./xlsx.js?raw";

// The sign-in and setup pages: one card, inline CSS and script, no external files. mail.html is the mail UI, and xlsx.js is part of its script.

// Colors and sizes for every page. Dark mode follows the device setting.
const TOKENS = `
:root{--bg:#f6f6f4;--panel:#fff;--text:#1c1c1a;--muted:#6b6a64;--line:#e9e8e4;--hover:#f3f3f0;--select:#e9e8e3;--link:#1d5fbf;
  --danger:#b42318;--radius:6px;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#151514;--panel:#1b1b1a;--text:#ebebe8;--muted:#9b9a92;--line:#2b2b29;--hover:#222220;
  --select:#2e2e2b;--link:#8db4f5;--danger:#f08a80}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--panel);color:var(--text);font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--link);text-decoration:none}
button,input,select{font:inherit;color:inherit;border:1px solid var(--line);border-radius:var(--radius);background:var(--panel);padding:6px 12px}
button{cursor:pointer;font-weight:500}
button:hover{background:var(--hover)}
button.primary,button.primary:hover{background:var(--text);border-color:var(--text);color:var(--panel)}
button.danger{color:var(--danger)}
button:disabled{opacity:.5;cursor:default}
:focus-visible{outline:2px solid var(--link);outline-offset:1px}
small{color:var(--muted);font-size:12px}`;

const CARD = `
body{display:grid;place-items:center;min-height:100dvh;padding:24px;background:var(--bg);font-size:14px}
main{width:100%;max-width:352px;overflow-wrap:anywhere}
h1{font-size:19px;line-height:1.3;font-weight:600;letter-spacing:-.01em;margin:0 0 12px}
p{margin:0 0 12px;color:var(--muted)}
p b{color:var(--text);font-weight:500}
form{display:grid;gap:8px;margin-top:20px}
label{font-weight:500}
input,select,button{height:38px}
fieldset,#signin,#new{display:grid;gap:8px;border:0;padding:0;margin:0;min-width:0}
#new>div{display:grid;gap:8px}
#new .address{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);gap:6px;align-items:center}
.address input,.address select{width:100%;min-width:0}
#result{color:var(--muted)}
#result b{display:block;color:var(--text);font-weight:500}
button{margin-top:8px}
#status:empty{display:none}
#status,.warn{color:var(--danger)}`;

// Passkey calls written out, so the pages need no external script. `run` ties a form to an async action.
const SCRIPT = `
const enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const list = (ids) => ids.map((id) => ({ type: "public-key", id: dec(id) }));
async function post(path, body = {}) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Request failed (" + res.status + ")");
  return data;
}
async function usePasskey() {
  const { challenge, ids } = await post("/passkey/options");
  const { id, response: r } = await navigator.credentials.get({ publicKey: { challenge: dec(challenge), allowCredentials: list(ids), userVerification: "required" } });
  return { id, clientData: enc(r.clientDataJSON), authData: enc(r.authenticatorData), signature: enc(r.signature) };
}
async function newPasskey(code) {
  const { challenge, ids } = await post("/setup/options", { code });
  const { id, response: r } = await navigator.credentials.create({ publicKey: {
    challenge: dec(challenge), excludeCredentials: list(ids), rp: { name: "agent-mail" },
    user: { id: new TextEncoder().encode("owner"), name: "owner", displayName: "owner" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  } });
  return { id, clientData: enc(r.clientDataJSON), authData: enc(r.getAuthenticatorData()), publicKey: enc(r.getPublicKey()) };
}
function run(action) {
  const form = document.querySelector("form"), status = document.getElementById("status"), button = form.querySelector("button:not([type])");
  form.onsubmit = async (e) => {
    e.preventDefault();
    status.textContent = "";
    button.disabled = true;
    try { await action(Object.fromEntries(new FormData(form))); } catch (err) { status.textContent = err.message; }
    button.disabled = false;
  };
}`;

/** Sent with every page. No other site may frame one, and only the page's own script runs. */
function html(body: string, nonce: string, extraCsp = ""): Response {
  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "content-security-policy":
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'${extraCsp}`,
    },
  });
}

/** One card. `body` is HTML, so callers escape what they put in it. `script` runs after the passkey helpers. */
export function page(title: string, body: string, script?: string): Response {
  const nonce = crypto.randomUUID();
  return html(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>agent-mail</title><style>${TOKENS}${CARD}</style>
<main><h1>${title}</h1>${body}</main>${script ? `<script nonce="${nonce}">${SCRIPT}\n${script}</script>` : ""}`, nonce);
}

const STATUS = `<div id="status" role="alert"></div>`;

export function loginPage(): Response {
  return page("Sign in to your mail", `<form><button class="primary">Sign in with passkey</button>${STATUS}</form>`,
    `run(async () => { await post("/login", { credential: await usePasskey() }); location.replace("/" + location.hash); });`);
}

export function setupPage(): Response {
  return page("Create your passkey",
    `<form><label for="code">Setup code</label><input id="code" name="code" type="password" autocomplete="off" required autofocus>
     <button class="primary">Create passkey</button>${STATUS}</form>`,
    `run(async ({ code }) => { await post("/setup", { code, credential: await newPasskey(code) }); location.replace("/login"); });`);
}

/**
 * Where the owner chooses which agent a client becomes, and approves it. The agents and domains load only with the
 * owner's session, because anyone can open this page. `confirmSite` is set when the client's site is not a known one.
 */
export function authorizePage(clientName: string, redirectHost: string, confirmSite: string | null, needsWindow: boolean): Response {
  return page(`Connect ${escape(clientName)}?`,
    `<p>After you approve, you return to <b>${escape(redirectHost)}</b>. Approve only a sign-in you started yourself just now.</p>
     ${needsWindow ? `<p>First open <a href="/#agents" target="_blank">Agents</a> and press <b>Connect an app</b>. Then approve here.</p>` : ""}
     <form><div id="signin"><button type="button" class="primary" style="width:100%">Sign in to choose an agent</button></div>
       <fieldset hidden disabled>
       <label for="agent">Agent</label><select id="agent" name="agent" required></select>
       <div id="new" hidden>
         <div id="pick"><label for="inbox">Inbox</label><select id="inbox" name="inbox" required></select></div>
         <div id="typed"><label for="name">New address</label><div class="address">
         <input id="name" name="name" required autocomplete="off" autocapitalize="none" placeholder="researcher"><span>@</span>
         <select id="domain" name="domain" aria-label="Domain"></select></div></div></div>
       <div id="result" role="status"></div>
       ${confirmSite ? `<label class="warn" for="site">This site is not a known AI app. Type ${escape(confirmSite)} to confirm.</label>
       <input id="site" name="site" required autocomplete="off" autocapitalize="none">` : ""}
       <button class="primary">Approve with passkey</button></fieldset>${STATUS}</form>`, AUTHORIZE_SCRIPT);
}

const AUTHORIZE_SCRIPT = `
const $ = (id) => document.getElementById(id), fields = document.querySelector("fieldset"), NEW = "@new";
let agents = [], unused = [];
const get = async (path) => { const res = await fetch("/api/" + path); return res.ok ? res.json() : null; };
async function load() {
  const [found, overview] = await Promise.all([get("agents"), get("overview")]);
  if (!found || !overview) return;
  agents = found;
  $("agent").replaceChildren(new Option("Choose", ""), ...agents.map((a) => new Option(a.name + " (" + domainsOf(a).join(", ") + ")", a.name)), new Option("New agent", NEW));
  $("domain").replaceChildren(...overview.domains.map((d) => new Option(d, d)));
  // Addresses no agent has, open inboxes first. A "*" inbox cannot send, so it cannot be an agent's first one.
  unused = overview.mailboxes.filter((m) => !m.agent && !m.address.startsWith("*")).sort((a, b) => b.isOpen - a.isOpen).map((m) => m.address);
  $("inbox").replaceChildren(...(unused.length ? [new Option("Choose", ""), ...unused.map((a) => new Option(a, a))] : []), new Option("New address", NEW));
  $("signin").hidden = true;
  fields.hidden = fields.disabled = false;
  describe();
}
const domainsOf = (a) => [...new Set(a.inboxes.map((i) => i.split("@")[1]))];
const address = () => $("name").value.trim().toLowerCase() + "@" + $("domain").value;
/** The existing address a new agent takes over, picked or typed, or undefined. */
const takenOver = () => unused.find((a) => a === ($("inbox").value === NEW ? address() : $("inbox").value));
/** Says which inboxes the client gets. A typed name that exists reconnects that agent, whatever the domain says. */
function describe() {
  const isNew = $("agent").value === NEW, isTyped = isNew && $("inbox").value === NEW, typed = isTyped ? $("name").value.trim().toLowerCase() : "";
  $("new").hidden = $("inbox").disabled = !isNew;
  $("pick").hidden = !unused.length;
  $("typed").hidden = $("name").disabled = !isTyped;
  const existing = isNew ? takenOver() : undefined;
  const known = existing ? undefined : agents.find((a) => a.name === (isNew ? typed : $("agent").value));
  const lines = known ? known.inboxes : existing ? [existing] : typed ? [address()] : [];
  const intro = !lines.length ? "" : (known ? (isNew ? "This agent exists already. " : "") + "It can read and send all mail of:"
    : existing ? "It gets this existing inbox. It can send from it and read all its mail, also the mail already in it:" : "It gets this new inbox and can read and send its mail:");
  $("result").replaceChildren(intro, ...lines.map((line) => Object.assign(document.createElement("b"), { textContent: line.replace(/^\\*@/, "any other address @ ") })));
}
document.querySelector("form").addEventListener("input", describe);
$("signin").firstChild.onclick = async () => {
  $("status").textContent = "";
  try { await post("/login", { credential: await usePasskey() }); await load(); } catch (err) { $("status").textContent = err.message; }
};
run(async ({ agent, site }) => {
  const existing = agent === NEW ? takenOver() : undefined;
  const { redirectTo } = await post("/authorize", { name: existing ?? (agent === NEW ? address() : agent), isExisting: !!existing, site, query: location.search, credential: await usePasskey() });
  location.assign(redirectTo);
});
load();`;

/** The mail UI. Email HTML shows in a script-less frame that inherits this policy, so img-src must allow remote images. */
export function mailPage(): Response {
  const nonce = crypto.randomUUID();
  return html(mail.replace("/*TOKENS*/", TOKENS).replace("<script>", `<script nonce="${nonce}">`).replace("/*XLSX*/", () => xlsx), nonce, "; img-src https: data: blob:; frame-src blob:");
}

/** Light or dark, whichever reads better on the color. */
function textOn(color: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => (parseInt(color.slice(i, i + 2), 16) / 255) ** 2.2);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18 ? "#1a1a18" : "#ffffff";
}

/**
 * The public booking page: the free times, a booking to cancel, or only a message. It gets nothing private: the place
 * and the inbox are for people who booked.
 */
export function bookPage(c: Calendar | null, base: string, more: { booking?: Booking; message?: string } = {}): Response {
  const { background, accent } = c ?? { background: "#ffffff", accent: "#1c1c1a" };
  const { startsAt, endsAt, timeZone, isCancelled } = more.booking ?? {};
  const state = { base, name: c?.name ?? "", domain: c?.domain, title: c?.title, minutes: c?.minutes, timeZone: c?.timeZone, isOpen: c?.isOpen,
    message: more.message, ...(more.booking && { booking: { startsAt, endsAt, timeZone, isCancelled } }) };
  const nonce = crypto.randomUUID();
  const parts: Record<string, string> = {
    "/*TITLE*/": escape(c ? `${c.title} · ${c.name}` : "Booking"),
    "/*COLORS*/": `--bg:${background};--ink:${textOn(background)};--accent:${accent};--on-accent:${textOn(accent)}`,
    "/*STATE*/null": JSON.stringify(state).replaceAll("<", "\\u003c"),
    "<script>": `<script nonce="${nonce}">`,
  };
  return html(Object.entries(parts).reduce((text, [mark, value]) => text.replace(mark, () => value), book), nonce);
}

export function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
