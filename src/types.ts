import type { PostOffice } from "./post-office";

export interface Env {
  /** Main domain, e.g. "example.com". New agents get their first inbox here, and owner emails come from it. */
  DOMAIN: string;
  /** Address of the UI, e.g. "mail.example.com". For links in emails that no web request started. */
  APP_HOST: string;
  /** Comma-separated domains this server also serves, e.g. "example.org,example.net". Optional. */
  EXTRA_DOMAINS?: string;
  /** Comma-separated hosts for booking pages, e.g. "book.example.com", at most one per domain. Optional. */
  BOOKING_HOSTS?: string;
  /** Gets an email when something waits for the owner. Use an address no agent can read. */
  OWNER_EMAIL: string;
  /**
   * Comma-separated inboxes, or `*@domain` for all inboxes on a domain. Every email they send to an outside address
   * is held for the owner, who can only send it once or block it. The owner's choice for a domain in the UI wins. Optional.
   */
  APPROVE_EVERY_SEND?: string;
  /** Comma-separated inboxes, or `*@domain`, whose inbound mail is also forwarded to FORWARD_INBOUND_TO. Optional. */
  FORWARD_INBOUND?: string;
  /** Comma-separated addresses, or `*@domain`. Mail to one of them with no inbox goes to FORWARD_INBOUND_TO. Optional. */
  FORWARD_UNKNOWN?: string;
  /** Comma-separated addresses, or `*@domain`, an agent may only take with the owner's approval. Optional. */
  RESERVED_ADDRESSES?: string;
  /** Where FORWARD_INBOUND copies and FORWARD_UNKNOWN mail go. Must be a verified Email Routing destination. Optional. */
  FORWARD_INBOUND_TO?: string;
  /** Secret. Turns on /setup, where the owner creates a passkey. Delete it afterwards. */
  SETUP_CODE?: string;
  /** Secret. A folder in BACKUPS. The mail is replaced with that backup, once. Delete it afterwards. */
  RESTORE_FROM?: string;
  POST_OFFICE: DurableObjectNamespace<PostOffice>;
  /** Limits calls to the public sign-in endpoints per IP. Optional. */
  SIGNIN_LIMIT?: RateLimit;
  /** Cloudflare Email Sending: mail to outside addresses and the owner's approval emails. */
  EMAIL: SendEmail;
  /** Attachment files, keyed by attachment ID. */
  FILES: R2Bucket;
  /** Nightly backups, one folder each. */
  BACKUPS: R2Bucket;
}

/** A stored file. Its content lives in the FILES bucket under `attachment_id`. */
export interface Attachment {
  attachment_id: string;
  filename: string;
  content_type: string;
  size: number;
}

/** Storage and webhooks use these snake_case names. MCP results use camelCase. */
export interface Message {
  inbox_id: string;
  thread_id: string;
  message_id: string;
  labels: string[];
  timestamp: string;
  from: string;
  to: string[];
  cc: string[];
  /** Only on the sender's own copy. No recipient may see it. */
  bcc?: string[];
  subject: string;
  preview: string;
  text?: string;
  html?: string;
  in_reply_to?: string;
  references?: string[];
  /** Mail stored before attachments were kept has no attachment_id: only the name and size are known. */
  attachments?: (Omit<Attachment, "attachment_id"> & { attachment_id?: string })[];
  /** True when an agent here sent it, or the sender's domain passed DMARC. False means the sender may be forged. */
  sender_verified: boolean;
  /** Extracted for sign-ups: likely verification codes and links, best first. */
  codes?: string[];
  links?: string[];
}

/** A message on its way into the store. */
export type NewMessage = Omit<Message, "thread_id" | "timestamp" | "preview" | "codes" | "links" | "sender_verified"> & {
  /** DMARC outcome for outside mail; omitted for mail between agents. */
  sender_auth?: "pass" | "fail" | "none";
  thread_id?: string;
  timestamp?: string;
  text: string;
  html: string;
};
