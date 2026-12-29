import { DurableObject } from "cloudflare:workers";
import * as backup from "./backup";
import * as calendar from "./calendar-store";
import * as files from "./file-store";
import * as guard from "./guard-store";
import * as oauth from "./oauth-store";
import * as older from "./older-mail";
import * as notices from "./notices";
import * as passkey from "./passkey-store";
import * as threads from "./threads";
import * as view from "./view-store";
import { extractCodes, extractLinks, htmlToText, signInLinks, visible } from "./extract";
import { bareAddress } from "./inbound";
import { emailOwner } from "./notify";
import { deliverWebhook } from "./webhooks";
import type { Booking, Calendar } from "./calendar";
import type { Attachment, Env, Message, NewMessage } from "./types";

const MAX_WAIT_MS = 240_000;
/** wait_for_email hands a message out again if the agent has not opened or answered it within this time. */
const REDELIVER_AFTER_MS = 10 * 60 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox (
  inbox_id TEXT PRIMARY KEY, display_name TEXT, client_id TEXT UNIQUE, created_at TEXT NOT NULL, owner TEXT);
CREATE TABLE IF NOT EXISTS message (
  inbox_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT NOT NULL, labels TEXT NOT NULL,
  timestamp TEXT NOT NULL, from_addr TEXT NOT NULL, to_addrs TEXT NOT NULL, cc_addrs TEXT NOT NULL,
  subject TEXT NOT NULL, text TEXT NOT NULL, html TEXT NOT NULL, in_reply_to TEXT, refs TEXT NOT NULL,
  attachments TEXT NOT NULL, sender_auth TEXT, delivered_at TEXT, bcc_addrs TEXT, PRIMARY KEY (inbox_id, message_id));
CREATE INDEX IF NOT EXISTS message_time ON message (inbox_id, timestamp);
CREATE INDEX IF NOT EXISTS message_thread ON message (inbox_id, thread_id);
CREATE TABLE IF NOT EXISTS webhook (
  webhook_id TEXT PRIMARY KEY, url TEXT NOT NULL, inbox_ids TEXT, secret TEXT NOT NULL, created_at TEXT NOT NULL,
  owner TEXT, headers TEXT, last_status INTEGER, last_at TEXT);`;

/** SQL: the sender is verified, and its address ends with one of the strings in this parameter. */
const FROM_SENDER = (param: string) => `(sender_auth IN ('pass', 'internal') AND EXISTS (SELECT 1 FROM json_each(${param}) e
  WHERE substr(lower(CASE WHEN from_addr LIKE '%>' THEN from_addr ELSE '<' || from_addr || '>' END), -length(e.value)) = e.value))`;

/** What a sender's `<address>` ends with when it is the wanted address, or on the wanted domain or a subdomain. */
function senderEndings(from?: string): string | null {
  if (!from) return null;
  const wanted = bareAddress(from).toLowerCase().replace(/^@/, "");
  if (!/^([^\s@<>]+@)?[^\s@<>]+\.[^\s@<>]+$/.test(wanted)) throw new Error("from must be an email address or a domain, e.g. 'github.com'");
  return JSON.stringify(wanted.includes("@") ? [`<${wanted}>`] : [`@${wanted}>`, `.${wanted}>`]);
}

type Row = Record<string, SqlStorageValue>;

/** One Durable Object holds every inbox, message and webhook, and the in-memory waiters for wait_for_email. */
export class PostOffice extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private waiters = new Map<string, Set<() => void>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(SCHEMA + oauth.OAUTH_SCHEMA + guard.GUARD_SCHEMA + files.FILE_SCHEMA + passkey.PASSKEY_SCHEMA + calendar.CALENDAR_SCHEMA);
    if (!this.sql.exec("SELECT * FROM message LIMIT 0").columnNames.includes("bcc_addrs")) this.sql.exec("ALTER TABLE message ADD COLUMN bcc_addrs TEXT");
    // Inboxes given to an agent before agents also got the older mail.
    ctx.storage.transactionSync(() => {
      older.handOver(this.sql);
      // Once each: mail stored under older rules, notices from before they had a label, and Bcc from before it was stored.
      if (ctx.storage.kv.get("threads_joined") !== threads.RULES) threads.joinAllThreads(this.sql);
      ctx.storage.kv.put("threads_joined", threads.RULES);
      if (!ctx.storage.kv.get("notices_placed")) notices.placeOldNotices(this.sql);
      ctx.storage.kv.put("notices_placed", true);
      if (!ctx.storage.kv.get("bcc_filled")) notices.fillOldBcc(this.sql);
      ctx.storage.kv.put("bcc_filled", true);
    });
    ctx.blockConcurrencyWhile(() => this.planRestore());
  }

  // Backups

  /** Returns the new backup's folder. */
  async backUp(): Promise<string> { return (await backup.backUp(this.env, this.sql)).folder; }

  /** Starts the restore that RESTORE_FROM asks for, unless it already ran. */
  private async planRestore(): Promise<void> {
    const { kv } = this.ctx.storage;
    if (!this.env.RESTORE_FROM) {
      if (kv.get("restored")) kv.delete("restored");
    } else if (kv.get("restored") !== this.env.RESTORE_FROM && (await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now());
    }
  }

  /** Runs the restore. The owner gets an email either way, and it is not tried again by itself. */
  async alarm(): Promise<void> {
    const { kv } = this.ctx.storage;
    const folder = this.env.RESTORE_FROM;
    if (!folder || kv.get("restored") === folder) return;
    let [subject, text] = ["", ""];
    try {
      const { messages, before } = await backup.restore(this.env, this.ctx.storage, folder);
      this.ctx.storage.transactionSync(() => {
        older.handOver(this.sql);
        threads.joinAllThreads(this.sql);
        notices.placeOldNotices(this.sql);
        notices.fillOldBcc(this.sql);
      });
      subject = "Your mail was restored";
      text = `The backup ${folder} is back, with ${messages} messages. Agents have to connect again.\n\n` +
        `The mail from just before the restore is in the backup ${before}.\n\nNow delete the secret RESTORE_FROM.`;
    } catch (e) {
      subject = "The mail restore failed";
      text = `Nothing was changed. The backup ${folder} could not be restored: ${e instanceof Error ? e.message : e}\n\n` +
        "To try again, delete the secret RESTORE_FROM and set it again.";
    }
    kv.put("restored", folder);
    console.log(`${subject}: ${text}`);
    await emailOwner(this.env, `https://${this.env.APP_HOST}`, subject, text).catch((e) => console.error("Could not email the owner", e));
  }

  // Thin wrappers so the Worker can reach the SQL in the *-store.ts files over RPC.

  registerClient(name: string, uris: string[]) { return oauth.registerClient(this.sql, name, uris); }
  getClient(clientId: string) { return oauth.getClient(this.sql, clientId); }
  approveSignIn(s: oauth.SignIn) {
    return this.ctx.storage.transactionSync(() => {
      const result = oauth.approveSignIn(this.sql, s);
      older.handOver(this.sql);
      return result;
    });
  }
  openConnectWindow() { oauth.openConnectWindow(this.sql); }
  redeemCode(codeHash: string) { return oauth.redeemCode(this.sql, codeHash); }
  storeTokens(agentId: string, clientId: string, access: string, refresh: string) { return oauth.storeTokens(this.sql, agentId, clientId, access, refresh); }
  useRefreshToken(hash: string, clientId: string) { return oauth.useRefreshToken(this.sql, hash, clientId); }
  agentByAccessToken(hash: string) { return oauth.agentByAccessToken(this.sql, hash); }
  notAllowed(agentId: string, addresses: string[]) { return guard.notAllowed(this.sql, agentId, addresses); }
  allow(agentId: string, addresses: string[]) { guard.allow(this.sql, agentId, addresses); }
  disallow(agentId: string, address: string) { guard.disallow(this.sql, agentId, address); }
  approvalChoices() { return guard.approvalChoices(this.sql); }
  chooseApproval(domain: string, isEverySend: boolean) { guard.chooseApproval(this.sql, domain, isEverySend); }
  hold(agentId: string, outgoing: object, recipients: string[]) { return guard.hold(this.sql, agentId, outgoing, recipients); }
  heldMessages() { return guard.heldMessages(this.sql); }
  moveHold(holdId: string, from: "held" | "sent", to: "held" | "sent" | "blocked") { return guard.moveHold(this.sql, holdId, from, to); }
  reserveExternalSend(agentId: string, limit: number | null) { return guard.reserveExternalSend(this.sql, agentId, limit); }
  releaseExternalSend(id: number) { guard.releaseExternalSend(this.sql, id); }
  externalSendsToday(agentId: string) { return guard.externalSendsToday(this.sql, agentId); }
  renameAgent(agentId: string, name: string) { return oauth.renameAgent(this.sql, agentId, name); }
  agentOverview() { return guard.agentOverview(this.sql); }
  disconnectApp(agentId: string, clientId: string) { oauth.disconnectApp(this.sql, agentId, clientId); }
  disconnectAgent(agentId: string) { guard.disconnectAgent(this.sql, agentId); }
  hasDomain(agentId: string, domain: string) { return guard.hasDomain(this.sql, agentId, domain); }
  requestAction(agentId: string, action: guard.OwnerAction) { return guard.requestAction(this.sql, agentId, action); }
  ownerRequests() { return guard.ownerRequests(this.sql); }
  closeOwnerRequest(requestId: string, status: "approved" | "denied") { return guard.closeOwnerRequest(this.sql, requestId, status); }
  claimUploads(ids: string[]) { files.claimUploads(this.sql, ids); }
  attachmentFor(agentId: string, attachmentId: string) { return files.attachmentFor(this.sql, agentId, attachmentId); }
  attachmentOf(inboxId: string, messageId: string, attachmentId: string) { return files.attachmentOf(this.sql, inboxId, messageId, attachmentId); }
  createFileToken(hash: string, agentId: string, attachmentId: string | null) { return files.createFileToken(this.sql, hash, agentId, attachmentId); }
  useUploadToken(hash: string) { return files.useUploadToken(this.sql, hash); }
  downloadTarget(hash: string) { return files.downloadTarget(this.sql, hash); }

  passkeys() { return passkey.passkeys(this.sql); }
  addPasskey(p: passkey.Passkey) { passkey.addPasskey(this.sql, p); }
  setCounter(id: string, counter: number) { passkey.setCounter(this.sql, id, counter); }
  saveChallenge(challenge: string, purpose: passkey.Purpose) { passkey.saveChallenge(this.sql, challenge, purpose); }
  consumeChallenge(challenge: string, purpose: passkey.Purpose) { return passkey.consumeChallenge(this.sql, challenge, purpose); }
  startSetupAttempt() { return passkey.startSetupAttempt(this.sql); }
  forgetSetupAttempt(id: number) { passkey.forgetSetupAttempt(this.sql, id); }
  createSession(hash: string, ttlMs: number) { passkey.createSession(this.sql, hash, ttlMs); }
  validSession(hash: string) { return passkey.validSession(this.sql, hash); }
  endSession(hash: string) { passkey.endSession(this.sql, hash); }
  calendars() { return calendar.calendars(this.sql); }
  calendarOf(domain: string) { return calendar.calendarOf(this.sql, domain); }
  saveCalendar(c: Calendar) { calendar.saveCalendar(this.sql, c); }
  slots(c: Calendar) { return calendar.slots(this.sql, c); }
  book(c: Calendar, startsAt: string, guest: calendar.Guest, cancelToken: string): Booking | "taken" | "limit" { return calendar.book(this.sql, c, startsAt, guest, cancelToken); }
  setBookingMessage(bookingId: string, messageId: string) { calendar.setBookingMessage(this.sql, bookingId, messageId); }
  bookingByCancelToken(token: string) { return calendar.bookingByCancelToken(this.sql, token); }
  cancelBooking(bookingId: string) { return calendar.cancelBooking(this.sql, bookingId); }
  takeReminders(now: number) { return calendar.takeReminders(this.sql, now); }
  returnReminder(bookingId: string) { calendar.returnReminder(this.sql, bookingId); }
  block(startsAt: string, endsAt: string) { calendar.block(this.sql, startsAt, endsAt); }
  unblock(blockId: string) { calendar.unblock(this.sql, blockId); }
  agenda() { return calendar.agenda(this.sql); }
  conversationOf(m: threads.Reply) { return threads.conversationOf(this.sql, m); }
  hasOlderMail(address: string) { return older.hasOlderMail(this.sql, address); }
  mailboxes() { return view.mailboxes(this.sql); }
  findThreads(q: view.Query) { return view.findThreads(this.sql, q).map((r) => ({ ...toMessage(r, false), count: Number(r.count), title: visible(String(r.title ?? r.subject)), has_files: r.attachments !== "[]" })); }
  /** A thread as the owner sees it: with HTML, and without marking anything read for the agent. */
  viewThread(inboxId: string, threadId: string) { return view.threadRows(this.sql, inboxId, threadId).map((r) => (
    { ...toMessage({ ...r, bcc_addrs: r.sent_bcc }, true), html: String(r.html) })); }

  // Files

  /** Records an upload, and clears out stale uploads and expired holds while here. */
  async addUpload(agentId: string, a: Attachment): Promise<void> {
    files.addUpload(this.sql, agentId, a);
    await this.releaseFiles(files.sweep(this.sql));
  }

  /** Deletes from R2 those of `ids` that nothing uses any more. */
  async releaseFiles(ids: string[]): Promise<void> {
    const unused = files.unreferenced(this.sql, ids);
    for (let i = 0; i < unused.length; i += 1000) await this.env.FILES.delete(unused.slice(i, i + 1000));
  }

  // Agents

  /** Inboxes this agent created, oldest first. */
  inboxesOf(agentId: string): string[] {
    return this.sql.exec("SELECT inbox_id FROM inbox WHERE owner = ? ORDER BY created_at", agentId).toArray().map((r) => String(r.inbox_id));
  }

  /** The agent that owns an inbox. */
  inboxOwner(inboxId: string): string | null {
    const row = this.sql.exec("SELECT owner FROM inbox WHERE inbox_id = ?", inboxId).toArray()[0];
    return row?.owner ? String(row.owner) : null;
  }

  /**
   * Creates an inbox the owner approved, and lets its agent use the inbox's domain from now on.
   * Returns false when someone else took that address meanwhile; the domain grant still stands.
   */
  createApprovedInbox(agentId: string, inboxId: string, displayName?: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      guard.grantDomain(this.sql, agentId, inboxId.split("@")[1]);
      if (this.hasInbox(inboxId)) return false;
      this.createInbox(inboxId, displayName, undefined, agentId);
      older.handOver(this.sql);
      return true;
    });
  }

  // Inboxes

  hasInbox(inboxId: string): boolean {
    return this.sql.exec("SELECT 1 FROM inbox WHERE inbox_id = ?", inboxId).toArray().length > 0;
  }

  createInbox(inboxId: string, displayName?: string, clientId?: string, owner?: string) {
    const existing = clientId && this.sql.exec("SELECT * FROM inbox WHERE client_id = ?", clientId).toArray()[0];
    if (existing) return existing;
    if (this.hasInbox(inboxId)) throw new Error(`Inbox ${inboxId} already exists`);
    return this.sql
      .exec("INSERT INTO inbox (inbox_id, display_name, client_id, created_at, owner) VALUES (?, ?, ?, ?, ?) RETURNING *",
        inboxId, displayName ?? null, clientId ?? null, new Date().toISOString(), owner ?? null)
      .one();
  }

  /**
   * Gives an inbox and all mail to that address to an agent, or to the owner alone when agentId is null. Opens it if
   * needed. Returns the agent that lost it.
   */
  assignInbox(inboxId: string, agentId: string | null): string | null {
    return this.ctx.storage.transactionSync(() => {
      if (agentId && !this.sql.exec("SELECT 1 FROM account WHERE agent_id = ?", agentId).toArray().length) throw new Error("This agent no longer exists.");
      const before = this.inboxOwner(inboxId);
      if (!this.hasInbox(inboxId)) this.createInbox(inboxId);
      this.sql.exec("UPDATE inbox SET owner = ? WHERE inbox_id = ?", agentId, inboxId);
      older.handOver(this.sql);
      if (!before || before === agentId) return null;
      guard.cutAccess(this.sql, before, inboxId);
      return before;
    });
  }

  /** Takes all of an agent's inboxes on a domain away. They stay open for the owner alone. Returns them. */
  leaveDomain(agentId: string, domain: string): string[] {
    return this.ctx.storage.transactionSync(() => {
      const lost = this.inboxesOf(agentId).filter((id) => id.endsWith(`@${domain}`));
      for (const id of lost) this.assignInbox(id, null);
      return lost;
    });
  }

  /** Removes an agent. Its inboxes stay open for the owner alone. */
  removeAgent(agentId: string): void {
    this.ctx.storage.transactionSync(() => {
      for (const id of this.inboxesOf(agentId)) this.assignInbox(id, null);
      guard.deleteAgent(this.sql, agentId);
    });
  }

  /** Closes an inbox. The owner keeps its mail, out of reach of agents until the owner gives one the address. Returns the agent that lost it. */
  closeInbox(inboxId: string): string | null {
    return this.ctx.storage.transactionSync(() => {
      const before = this.inboxOwner(inboxId);
      this.sql.exec("DELETE FROM inbox WHERE inbox_id = ?", inboxId);
      this.sql.exec("UPDATE OR REPLACE message SET inbox_id = ? WHERE inbox_id = ?", older.UNOWNED + inboxId, inboxId);
      if (before) guard.cutAccess(this.sql, before, inboxId);
      return before;
    });
  }

  listInboxes() {
    return this.sql
      .exec(`SELECT i.inbox_id, i.display_name, i.created_at, i.owner,
        (SELECT COUNT(*) FROM message m WHERE m.inbox_id = i.inbox_id AND m.labels LIKE '%"unread"%') AS unread
        FROM inbox i ORDER BY i.created_at`)
      .toArray();
  }

  // Messages

  /** Stores a message, threads it onto the message it replies to, then wakes waiters and fires webhooks. */
  receive(m: NewMessage): Message {
    // While no agent has the inbox, its mail is for the owner alone.
    if (!this.inboxOwner(m.inbox_id)) return this.store({ ...m, inbox_id: older.UNOWNED + m.inbox_id });
    const stored = this.store(m);
    if (m.labels.includes("received")) this.notify(stored);
    return stored;
  }

  /** Stores mail to an address no agent owns, for the owner's eyes only: no webhook fires and no agent wakes. */
  receiveUnowned(m: NewMessage): Message {
    return this.store(m);
  }

  listMessages(inboxId: string, opts: { limit: number; offset: number; unreadOnly?: boolean; from?: string; subject?: string }) {
    return this.sql
      .exec(
        `SELECT * FROM message WHERE inbox_id = ?1
           AND (?2 = 0 OR labels LIKE '%"unread"%')
           AND (?3 IS NULL OR ${FROM_SENDER("?3")})
           AND (?4 IS NULL OR subject LIKE '%' || ?4 || '%')
         ORDER BY timestamp DESC LIMIT ?5 OFFSET ?6`,
        inboxId, opts.unreadOnly ? 1 : 0, senderEndings(opts.from), opts.subject ?? null, opts.limit, opts.offset,
      )
      .toArray()
      .map((r) => toMessage(r, false));
  }

  /** Returns the full message and marks it read. */
  getMessage(inboxId: string, messageId: string): Message | null {
    this.markRead(inboxId, [messageId]);
    return this.peek(inboxId, messageId);
  }

  /** Returns the full message and leaves it unread. */
  peek(inboxId: string, messageId: string): Message | null {
    const row = this.sql.exec("SELECT * FROM message WHERE inbox_id = ? AND message_id = ?", inboxId, messageId).toArray()[0];
    return row ? toMessage(row, true) : null;
  }

  getThread(inboxId: string, threadId: string): Message[] {
    const rows = this.sql.exec("SELECT * FROM message WHERE inbox_id = ? AND thread_id = ? ORDER BY timestamp", inboxId, threadId).toArray();
    this.markRead(inboxId, rows.map((r) => String(r.message_id)));
    return rows.map((r) => toMessage(r, true));
  }

  /** Resolves with unread mail as soon as any exists, or [] at the timeout. Returned mail is marked read. */
  async waitForEmail(inboxIds: string[], timeoutMs: number, filter: { from?: string; subject?: string }): Promise<Message[]> {
    const deadline = Date.now() + Math.min(timeoutMs, MAX_WAIT_MS);
    const owners = inboxIds.map((id) => this.inboxOwner(id));
    for (;;) {
      // The owner may move or close an inbox while its agent waits.
      const found = this.takeUnread(inboxIds.filter((id, i) => this.inboxOwner(id) === owners[i]), filter);
      if (found.length || Date.now() >= deadline) return found;
      await this.waitForSignal(inboxIds, deadline - Date.now());
    }
  }

  // Webhooks

  createWebhook(owner: string, url: string, inboxIds: string[], headers?: Record<string, string>) {
    const secret = `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))}`;
    const row = this.sql
      .exec("INSERT INTO webhook (webhook_id, url, inbox_ids, secret, created_at, owner, headers) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
        crypto.randomUUID(), url, JSON.stringify(inboxIds), secret, new Date().toISOString(), owner, headers ? JSON.stringify(headers) : null)
      .one();
    return { webhook_id: row.webhook_id, url, inbox_ids: inboxIds, header_names: Object.keys(headers ?? {}), secret, created_at: row.created_at };
  }

  listWebhooks(owner: string) {
    return this.sql.exec("SELECT webhook_id, url, inbox_ids, headers, created_at FROM webhook WHERE owner = ?", owner).toArray()
      .map(({ headers, ...r }) => ({
        ...r, inbox_ids: r.inbox_ids ? JSON.parse(String(r.inbox_ids)) : undefined, header_names: Object.keys(JSON.parse(String(headers ?? "{}"))),
      }));
  }

  deleteWebhook(owner: string, webhookId: string): boolean {
    return this.sql.exec("DELETE FROM webhook WHERE webhook_id = ? AND owner = ?", webhookId, owner).rowsWritten > 0;
  }

  // Internals

  private store(m: NewMessage): Message {
    const timestamp = m.timestamp ?? new Date().toISOString();
    const threadId = m.thread_id ?? threads.conversationOf(this.sql, { ...m, timestamp }) ?? crypto.randomUUID();
    const row = this.sql
      .exec(
        `INSERT INTO message (inbox_id, message_id, thread_id, labels, timestamp, from_addr, to_addrs, cc_addrs, subject,
           text, html, in_reply_to, refs, attachments, sender_auth, bcc_addrs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (inbox_id, message_id) DO UPDATE SET labels = labels RETURNING *`,
        m.inbox_id, m.message_id, threadId, JSON.stringify(m.labels), timestamp,
        m.from, JSON.stringify(m.to), JSON.stringify(m.cc), m.subject, m.text || htmlToText(m.html), m.html, m.in_reply_to ?? null,
        JSON.stringify(m.references ?? []), JSON.stringify(m.attachments ?? []), m.sender_auth ?? "internal", m.bcc?.length ? JSON.stringify(m.bcc) : null,
      )
      .one();
    return toMessage(row, true);
  }

  private markRead(inboxId: string, messageIds: string[]): void {
    for (const id of messageIds) {
      this.sql.exec(
        `UPDATE message SET labels = (SELECT json_group_array(value) FROM json_each(labels) WHERE value != 'unread')
         WHERE inbox_id = ? AND message_id = ? AND labels LIKE '%"unread"%'`, inboxId, id);
    }
  }

  /**
   * Unread mail not handed out in the last 10 minutes. It stays unread: get_message or a reply marks it read.
   * So a message an agent received but never handled (say it crashed) comes back instead of being lost.
   */
  private takeUnread(inboxIds: string[], filter: { from?: string; subject?: string }): Message[] {
    const now = new Date();
    const rows = this.sql
      .exec(
        `SELECT * FROM message WHERE inbox_id IN (SELECT value FROM json_each(?1)) AND labels LIKE '%"unread"%'
           AND (delivered_at IS NULL OR delivered_at < ?4)
           AND (?2 IS NULL OR ${FROM_SENDER("?2")}) AND (?3 IS NULL OR subject LIKE '%' || ?3 || '%')
         ORDER BY timestamp LIMIT 20`,
        JSON.stringify(inboxIds), senderEndings(filter.from), filter.subject ?? null, new Date(now.getTime() - REDELIVER_AFTER_MS).toISOString(),
      )
      .toArray();
    for (const r of rows) {
      this.sql.exec("UPDATE message SET delivered_at = ? WHERE inbox_id = ? AND message_id = ?", now.toISOString(), r.inbox_id, r.message_id);
    }
    return rows.map((r) => toMessage(r, true));
  }

  /** Codes and sign-in links an agent received in the last day. Mail that repeats one to an outside address waits for the owner. */
  receivedSecrets(agentId: string): { codes: string[]; links: string[] } {
    const mail = this.sql.exec(
      `SELECT m.* FROM message m JOIN inbox i USING (inbox_id) WHERE i.owner = ? AND m.timestamp > ? AND m.labels LIKE '%"received"%'
       ORDER BY m.timestamp DESC LIMIT 200`, agentId, new Date(Date.now() - 24 * 3600_000).toISOString()).toArray().map((r) => toMessage(r, true));
    return { codes: mail.flatMap((m) => m.codes ?? []), links: mail.flatMap((m) => signInLinks(m.links ?? [])) };
  }

  /** Messages this inbox sent in the last hour in the thread that `refs` point into. Used for the reply cap. */
  sentInThreadLastHour(inboxId: string, refs: string[]): number {
    const threadId = threads.threadOf(this.sql, inboxId, refs);
    if (!threadId) return 0;
    const since = new Date(Date.now() - 3600_000).toISOString();
    return Number(this.sql.exec(
      `SELECT COUNT(*) AS n FROM message WHERE inbox_id = ? AND thread_id = ? AND labels LIKE '%"sent"%' AND timestamp > ?`,
      inboxId, threadId, since).one().n);
  }

  private waitForSignal(inboxIds: string[], ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        for (const id of inboxIds) this.waiters.get(id)?.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      for (const id of inboxIds) this.waiters.set(id, (this.waiters.get(id) ?? new Set()).add(wake));
    });
  }

  private notify(message: Message): void {
    for (const wake of [...(this.waiters.get(message.inbox_id) ?? [])]) wake();
    const hooks = this.sql.exec("SELECT webhook_id, url, secret, inbox_ids, headers FROM webhook").toArray()
      .filter((h) => !h.inbox_ids || JSON.parse(String(h.inbox_ids)).includes(message.inbox_id));
    for (const h of hooks) {
      const delivery = deliverWebhook(String(h.url), String(h.secret), message, JSON.parse(String(h.headers ?? "{}")));
      this.ctx.waitUntil(delivery.then((status) =>
        this.sql.exec("UPDATE webhook SET last_status = ?, last_at = ? WHERE webhook_id = ?", status, new Date().toISOString(), h.webhook_id)));
    }
  }
}

function toMessage(r: Row, full: boolean): Message {
  const text = visible(String(r.text) || htmlToText(String(r.html)));
  const message: Message = {
    inbox_id: String(r.inbox_id),
    thread_id: String(r.thread_id),
    message_id: String(r.message_id),
    labels: JSON.parse(String(r.labels)),
    timestamp: String(r.timestamp),
    from: visible(String(r.from_addr)),
    to: JSON.parse(String(r.to_addrs)),
    cc: JSON.parse(String(r.cc_addrs)),
    bcc: r.bcc_addrs ? JSON.parse(String(r.bcc_addrs)) : undefined,
    subject: visible(String(r.subject)),
    preview: text.replace(/\s+/g, " ").trim().slice(0, 200),
    // true: sent by an agent here, or the sender's domain passed DMARC. false: the sender address may be forged.
    sender_verified: r.sender_auth === "internal" || r.sender_auth === "pass",
  };
  if (!full) return message;
  const attachments = JSON.parse(String(r.attachments));
  return {
    ...message,
    text,
    in_reply_to: r.in_reply_to ? String(r.in_reply_to) : undefined,
    references: JSON.parse(String(r.refs)),
    attachments: attachments.length ? attachments : undefined,
    codes: extractCodes(text),
    links: extractLinks(text, String(r.html)),
  };
}
