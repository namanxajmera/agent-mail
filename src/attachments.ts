import type { Attachment as ParsedAttachment } from "postal-mime";
import type { Attachment, Env } from "./types";

// Cloudflare Email Sending caps a whole message at 5 MiB. Base64 makes files a third bigger, so files get 3.5 MiB.
export const MAX_TOTAL_BYTES = 3.5 * 1024 * 1024;
export const MAX_FILES = 32;

/** One item of a tool's `attachments` argument: an existing file, or a small file inline as base64. */
export interface AttachmentInput {
  attachmentId?: string;
  filename?: string;
  contentType?: string;
  content?: string;
}

interface NewFile {
  filename: string;
  content_type: string;
  bytes: Uint8Array;
}

/** Throws if the files are too many or too big to send in one message. */
export function checkLimits(files: { size: number }[]): void {
  if (files.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} attachments per message`);
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > MAX_TOTAL_BYTES) {
    throw new Error(`Attachments total ${mib(total)} MiB. The limit is ${mib(MAX_TOTAL_BYTES)} MiB per message`);
  }
}

/** Decodes base64, with or without a `data:...;base64,` prefix and line breaks. */
export function decodeBase64(input: string): Uint8Array {
  try {
    return Uint8Array.from(atob(input.replace(/^data:[^,]*,/, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("Attachment content must be base64");
  }
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** A filename safe for a header: no path, no line breaks, at most 200 characters. */
export function cleanFilename(name: string | null | undefined): string {
  const base = String(name ?? "").split(/[\\/]/).pop()!.replace(/[\r\n"]/g, "").trim();
  return base.slice(0, 200) || "attachment";
}

/**
 * Turns a tool's `attachments` argument into stored files the agent may send. IDs must be the agent's own uploads
 * or files on messages in its inboxes. Inline files are checked against the limits before they are stored.
 */
export async function resolveAttachments(env: Env, agentId: string, items: unknown): Promise<Attachment[]> {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) throw new Error("attachments must be a list");
  const office = env.POST_OFFICE.getByName("mail");
  const existing: Attachment[] = [];
  const inline: NewFile[] = [];
  for (const item of items as AttachmentInput[]) {
    if (item?.attachmentId) {
      const found = await office.attachmentFor(agentId, String(item.attachmentId));
      if (!found) throw new Error(`Attachment ${item.attachmentId} not found. Use an ID from an upload or from a message in your inboxes`);
      existing.push(found);
    } else if (typeof item?.content === "string") {
      if (!item.filename) throw new Error("An inline attachment needs a filename");
      inline.push({ filename: cleanFilename(item.filename), content_type: item.contentType || "application/octet-stream", bytes: decodeBase64(item.content) });
    } else {
      throw new Error("Each attachment needs an attachmentId, or a filename and base64 content");
    }
  }
  checkLimits([...existing, ...inline.map((f) => ({ size: f.bytes.byteLength }))]);
  const stored = await Promise.all(inline.map((f) => storeUpload(env, agentId, f)));
  return [...existing, ...stored];
}

/** Puts a file in R2 as an upload of this agent. It expires after 24 hours unless a message uses it. */
export async function storeUpload(env: Env, agentId: string, file: NewFile): Promise<Attachment> {
  const attachment = await put(env, `att_${crypto.randomUUID().replace(/-/g, "")}`, file);
  await env.POST_OFFICE.getByName("mail").addUpload(agentId, attachment);
  return attachment;
}

/**
 * Stores the files of an incoming email. IDs come from the message and the file itself, so a redelivered email does not
 * store its files twice, and another email with the same message ID cannot replace them.
 */
export async function storeInbound(env: Env, inboxId: string, messageId: string, parsed: ParsedAttachment[]): Promise<Attachment[]> {
  return Promise.all(parsed.map(async (a, i) => {
    const bytes = typeof a.content === "string" ? new TextEncoder().encode(a.content) : new Uint8Array(a.content);
    const file = { filename: cleanFilename(a.filename), content_type: a.mimeType || "application/octet-stream", bytes };
    const key = await hex(new TextEncoder().encode(JSON.stringify([inboxId, messageId, i, file.filename, file.content_type, await hex(bytes)])));
    return put(env, `att_${key.slice(0, 32)}`, file);
  }));
}

async function hex(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** File contents in the shape Cloudflare Email Sending takes. Base64, because the local server cannot pass binary. */
export async function loadForSending(env: Env, attachments: Attachment[]): Promise<EmailAttachment[]> {
  return Promise.all(attachments.map(async (a) => {
    const object = await env.FILES.get(a.attachment_id);
    if (!object) throw new Error(`Attachment ${a.filename} is no longer stored`);
    const content = encodeBase64(new Uint8Array(await object.arrayBuffer()));
    return { disposition: "attachment" as const, filename: a.filename, type: a.content_type, content };
  }));
}

async function put(env: Env, id: string, file: NewFile): Promise<Attachment> {
  await env.FILES.put(id, file.bytes, { httpMetadata: { contentType: file.content_type }, customMetadata: { filename: file.filename } });
  return { attachment_id: id, filename: file.filename, content_type: file.content_type, size: file.bytes.byteLength };
}

function mib(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}
