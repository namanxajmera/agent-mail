// The owner's passkeys, pending WebAuthn challenges and browser sessions.

export const PASSKEY_SCHEMA = `
CREATE TABLE IF NOT EXISTS passkey (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS challenge (challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS challenge_expiry ON challenge (expires_at);
CREATE TABLE IF NOT EXISTS setup_failure (at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS session (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);`;

const CHALLENGE_TTL_MS = 5 * 60_000;
const SETUP_WINDOW_MS = 15 * 60_000;
const MAX_CHALLENGES = 20_000;
const MAX_SETUP_FAILURES = 10; // across all callers, so changing IPs does not help an attacker

export type Purpose = "register" | "authenticate";
export interface Passkey {
  id: string;
  /** SPKI, base64url. */
  publicKey: string;
  counter: number;
}

export function passkeys(sql: SqlStorage): Passkey[] {
  return sql.exec("SELECT * FROM passkey").toArray().map((r) => ({ id: String(r.id), publicKey: String(r.public_key), counter: Number(r.counter) }));
}

export function addPasskey(sql: SqlStorage, p: Passkey): void {
  sql.exec("INSERT INTO passkey (id, public_key, counter, created_at) VALUES (?, ?, ?, ?)", p.id, p.publicKey, p.counter, new Date().toISOString());
}

export function setCounter(sql: SqlStorage, id: string, counter: number): void {
  sql.exec("UPDATE passkey SET counter = ? WHERE id = ?", counter, id);
}

/** Anyone can ask for a challenge, so the table has a limit. It is high, so a flood does not push out the owner's own challenge. */
export function saveChallenge(sql: SqlStorage, challenge: string, purpose: Purpose): void {
  sql.exec("DELETE FROM challenge WHERE expires_at < ?", Date.now());
  sql.exec("DELETE FROM challenge WHERE rowid <= (SELECT MAX(rowid) FROM challenge) - ?", MAX_CHALLENGES);
  sql.exec("INSERT INTO challenge (challenge, purpose, expires_at) VALUES (?, ?, ?)", challenge, purpose, Date.now() + CHALLENGE_TTL_MS);
}

/** Single use: the first caller to present a challenge deletes it. */
export function consumeChallenge(sql: SqlStorage, challenge: string, purpose: Purpose): boolean {
  return sql.exec("DELETE FROM challenge WHERE challenge = ? AND purpose = ? AND expires_at >= ? RETURNING 1", challenge, purpose, Date.now())
    .toArray().length > 0;
}

/** Counts one use of the setup code as wrong until forgetSetupAttempt. Null when there were too many wrong codes. */
export function startSetupAttempt(sql: SqlStorage): number | null {
  sql.exec("DELETE FROM setup_failure WHERE at < ?", Date.now() - SETUP_WINDOW_MS);
  if (Number(sql.exec("SELECT COUNT(*) AS n FROM setup_failure").one().n) >= MAX_SETUP_FAILURES) return null;
  return Number(sql.exec("INSERT INTO setup_failure (at) VALUES (?) RETURNING rowid AS id", Date.now()).one().id);
}

/** The code was right, so the attempt does not count. */
export function forgetSetupAttempt(sql: SqlStorage, id: number): void {
  sql.exec("DELETE FROM setup_failure WHERE rowid = ?", id);
}

export function createSession(sql: SqlStorage, tokenHash: string, ttlMs: number): void {
  sql.exec("DELETE FROM session WHERE expires_at < ?", Date.now());
  sql.exec("INSERT INTO session (token_hash, expires_at) VALUES (?, ?)", tokenHash, Date.now() + ttlMs);
}

export function validSession(sql: SqlStorage, tokenHash: string): boolean {
  return sql.exec("SELECT 1 FROM session WHERE token_hash = ? AND expires_at >= ?", tokenHash, Date.now()).toArray().length > 0;
}

export function endSession(sql: SqlStorage, tokenHash: string): void {
  sql.exec("DELETE FROM session WHERE token_hash = ?", tokenHash);
}
