import { MAX_TOTAL_BYTES, cleanFilename, encodeBase64, storeUpload } from "./attachments";
import { readUpTo } from "./body";
import { randomToken, sha256 } from "./oauth";
import type { Env } from "./types";

// File transfer outside MCP. An agent cannot read its own OAuth token, so it cannot add it to a curl command.
// Instead a tool hands out a link that carries a random token: one upload, or downloads of one file for an hour.

/** get_attachment returns files up to this size inline, so an agent with no shell can still read them. */
const INLINE_RESULT_BYTES = 256 * 1024;
const TEXT_TYPE = /^(text\/|application\/(json|xml|csv|x-yaml|yaml))/i;

/** /files/<token>: POST uploads with a one-time link, GET downloads with a download link. */
export async function handleFiles(request: Request, env: Env, token: string): Promise<Response> {
  const office = env.POST_OFFICE.getByName("mail");
  const hash = await sha256(token);
  if (request.method === "GET") {
    const id = await office.downloadTarget(hash);
    return (id && (await download(env, id))) || new Response("Link expired or file deleted. Call get_attachment again.", { status: 404 });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  const agentId = await office.useUploadToken(hash);
  if (!agentId) return Response.json({ error: "Upload link expired or already used. Call create_upload_url again." }, { status: 404 });
  const tooBig = () => Response.json({ error: `Files may total at most ${MAX_TOTAL_BYTES / 1024 / 1024} MiB` }, { status: 413 });
  // The form around the files takes some bytes too. The content-length header may be missing, so the body itself is measured.
  const body = await readUpTo(request, MAX_TOTAL_BYTES + 64 * 1024);
  if (!body) return tooBig();
  const form = await new Response(body, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData().catch(() => null);
  const files = (form?.getAll("file") ?? []).filter((f): f is File => typeof f !== "string");
  if (!files.length) return Response.json({ error: "Send files as multipart form fields named 'file': curl -F file=@report.pdf <url>" }, { status: 400 });
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_TOTAL_BYTES) return tooBig();
  const stored = await Promise.all(files.map(async (f) => storeUpload(env, agentId, {
    filename: cleanFilename(f.name), content_type: f.type || "application/octet-stream", bytes: new Uint8Array(await f.arrayBuffer()),
  })));
  return Response.json({
    attachments: stored.map((a) => ({ attachmentId: a.attachment_id, filename: a.filename, contentType: a.content_type, size: a.size })),
  });
}

/** A stored file as a download. Never shown inline: its content comes from strangers. */
export async function download(env: Env, attachmentId: string): Promise<Response | null> {
  const object = await env.FILES.get(attachmentId);
  if (!object) return null;
  return new Response(object.body, {
    headers: {
      "content-type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(object.customMetadata?.filename ?? "attachment")}`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

export async function uploadUrl(env: Env, origin: string, agentId: string) {
  const token = randomToken();
  const expiresAt = await env.POST_OFFICE.getByName("mail").createFileToken(await sha256(token), agentId, null);
  const url = `${origin}/files/${token}`;
  return { uploadUrl: url, expiresAt, maxBytes: MAX_TOTAL_BYTES, howTo: `curl -F file=@/path/to/report.pdf ${url}  (repeat -F file=@... for more files)` };
}

/** A file on a message in the agent's inbox: a download link, plus the content when the file is small. */
export async function getAttachment(env: Env, origin: string, agentId: string, inboxId: string, messageId: string, attachmentId: string) {
  const office = env.POST_OFFICE.getByName("mail");
  const attachment = await office.attachmentOf(inboxId, messageId, attachmentId);
  if (!attachment) throw new Error("Attachment not found on that message");
  const token = randomToken();
  const expiresAt = await office.createFileToken(await sha256(token), agentId, attachment.attachment_id);
  const result: Record<string, unknown> = {
    attachmentId: attachment.attachment_id, filename: attachment.filename, contentType: attachment.content_type, size: attachment.size,
    downloadUrl: `${origin}/files/${token}`, expiresAt,
  };
  if (attachment.size <= INLINE_RESULT_BYTES) {
    const object = await env.FILES.get(attachment.attachment_id);
    if (!object) throw new Error("This file is no longer stored");
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (TEXT_TYPE.test(attachment.content_type)) result.text = new TextDecoder().decode(bytes);
    else result.contentBase64 = encodeBase64(bytes);
  }
  return result;
}
