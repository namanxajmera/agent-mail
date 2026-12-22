// Backups: a nightly copy of the mail database and every attachment in the BACKUPS bucket, one folder per run.
//   <folder>/<table>-<n>.jsonl.gz   rows, one JSON object per line
//   <folder>/files/<attachment ID>  attachments
//   <folder>/manifest.json          written last, so a folder without it is an unfinished backup
// Sign-ins are left out. After a restore the owner signs in with a passkey, and agents ask to connect again.

import type { Env } from "./types";

interface Manifest {
  /** Rows per table. */
  tables: Record<string, number>;
  parts: { table: string; key: string }[];
  files: string[];
}

/** Sign-ins and other short-lived rows. manage_token is left from an older version. */
const SKIPPED = ["oauth_token", "oauth_request", "spent_refresh", "pending_client", "connect_window", "session", "challenge",
  "file_token", "setup_failure", "manage_token"];
/** A part is closed once it holds this many characters, so a large mailbox never has to fit in memory. */
const PART_SIZE = 4_000_000;

const names = (sql: SqlStorage) => sql.exec(
  `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'restore_*'`)
  .toArray().map((r) => String(r.name));

/** Copies everything to a new folder. Returns it with the last message copied: later ones are not in this backup. */
export async function backUp(env: Env, sql: SqlStorage): Promise<{ folder: string; lastMessage: number }> {
  const folder = new Date().toISOString().replaceAll(":", "-");
  const manifest: Manifest = { tables: {}, parts: [], files: [] };
  let lastMessage = 0;
  for (const table of names(sql).filter((t) => !SKIPPED.includes(t))) {
    manifest.tables[table] = 0;
    for (let after = 0, n = 1; ; n++) {
      const part = readPart(sql, table, after);
      if (!part.rows) break;
      const key = `${folder}/${table}-${n}.jsonl.gz`;
      await env.BACKUPS.put(key, await new Response(new Blob([part.text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
      manifest.parts.push({ table, key });
      manifest.tables[table] += part.rows;
      after = part.last;
      if (table === "message") lastMessage = after;
    }
  }
  for (const id of await keys(env.FILES)) {
    if (await copy(env.FILES, id, env.BACKUPS, `${folder}/files/${id}`)) manifest.files.push(id);
  }
  await env.BACKUPS.put(`${folder}/manifest.json`, JSON.stringify(manifest));
  return { folder, lastMessage };
}

/**
 * Replaces the mail database with a backup, after backing up what is there now. Until the last step nothing changes,
 * so a failed restore leaves the mail as it was. Mail that arrives during the restore is kept.
 */
export async function restore(env: Env, storage: DurableObjectStorage, folder: string): Promise<{ messages: number; before: string }> {
  try {
    return await replaceWith(env, storage, folder);
  } finally {
    const staged = storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'restore_*'").toArray();
    for (const { name } of staged) storage.sql.exec(`DROP TABLE ${name}`);
  }
}

async function replaceWith(env: Env, storage: DurableObjectStorage, folder: string): Promise<{ messages: number; before: string }> {
  const sql = storage.sql;
  const stored = await env.BACKUPS.get(`${folder}/manifest.json`);
  if (!stored) throw new Error(`There is no finished backup called "${folder}"`);
  const manifest = await stored.json<Manifest>();
  const live = names(sql);
  const tables = Object.keys(manifest.tables);
  const unknown = tables.filter((t) => !live.includes(t));
  if (unknown.length) throw new Error(`This version of agent-mail has no table ${unknown.join(", ")}`);

  // DROP: a restore that was cut off leaves its tables behind.
  for (const t of tables) sql.exec(`DROP TABLE IF EXISTS restore_${t}; CREATE TABLE restore_${t} AS SELECT * FROM ${t} WHERE 0`);
  for (const { table, key } of manifest.parts) {
    const part = await env.BACKUPS.get(key);
    if (!part) throw new Error(`${key} is missing`);
    const text = await new Response(part.body.pipeThrough(new DecompressionStream("gzip"))).text();
    storage.transactionSync(() => {
      for (const line of text.split("\n")) {
        const row = JSON.parse(line) as Record<string, SqlStorageValue>;
        const columns = Object.keys(row);
        sql.exec(`INSERT INTO restore_${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...Object.values(row));
      }
    });
  }
  for (const t of tables) {
    const found = Number(sql.exec(`SELECT count(*) AS n FROM restore_${t}`).one().n);
    if (found !== manifest.tables[t]) throw new Error(`${t} has ${found} rows in the backup instead of ${manifest.tables[t]}`);
  }
  for (const id of manifest.files) {
    if (await env.FILES.head(id)) continue;
    if (!(await copy(env.BACKUPS, `${folder}/files/${id}`, env.FILES, id))) throw new Error(`The file ${id} is missing`);
  }

  const { folder: before, lastMessage } = await backUp(env, sql);
  storage.transactionSync(() => {
    for (const t of live.filter((name) => SKIPPED.includes(name))) sql.exec(`DELETE FROM ${t}`);
    for (const t of tables) {
      if (t === "message") sql.exec("DELETE FROM message WHERE rowid <= ?", lastMessage);
      else sql.exec(`DELETE FROM ${t}`);
      sql.exec(`INSERT ${t === "message" ? "OR IGNORE " : ""}INTO ${t} SELECT * FROM restore_${t} ORDER BY rowid`);
    }
    // An email that waited for approval back then may have been sent since. Approving it again would send it twice.
    sql.exec("UPDATE held_message SET status = 'expired' WHERE status = 'held'");
  });
  return { messages: manifest.tables.message, before };
}

/** Rows after a rowid, up to about PART_SIZE characters. */
function readPart(sql: SqlStorage, table: string, after: number): { text: string; rows: number; last: number } {
  const lines: string[] = [];
  let [size, last] = [0, after];
  for (const { backup_rowid, ...row } of sql.exec(`SELECT rowid AS backup_rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid`, after)) {
    const line = JSON.stringify(row);
    lines.push(line);
    size += line.length;
    last = Number(backup_rowid);
    if (size >= PART_SIZE) break;
  }
  return { text: lines.join("\n"), rows: lines.length, last };
}

/** False when the file is not there, because it was deleted a moment ago. */
async function copy(from: R2Bucket, key: string, to: R2Bucket, newKey: string): Promise<boolean> {
  const file = await from.get(key);
  if (!file) return false;
  await to.put(newKey, file.body, { httpMetadata: file.httpMetadata, customMetadata: file.customMetadata });
  return true;
}

async function keys(bucket: R2Bucket): Promise<string[]> {
  const found: string[] = [];
  for (let cursor: string | undefined; ; ) {
    const page = await bucket.list({ cursor });
    found.push(...page.objects.map((o) => o.key));
    if (!page.truncated) return found;
    cursor = page.cursor;
  }
}
