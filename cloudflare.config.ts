import { bindings, defineConfig, exports, triggers } from "cf/config";

// Personal settings come from the environment, so they are never committed. The README lists them.
declare const process: { env: Record<string, string | undefined> };
const env = process.env;
const split = (list?: string) => (list ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
const domains = split(`${env.DOMAIN ?? ""},${env.EXTRA_DOMAINS ?? ""}`);
const bookingHosts = split(env.BOOKING_HOSTS);
const { OWNER_EMAIL = "", FORWARD_INBOUND_TO, WORKER_NAME = "agent-mail", APP_HOST = `mail.${domains[0]}`, ADDRESSES = domains.map((d) => `*@${d}`).join(",") } = env;
const lists = Object.fromEntries(["APPROVE_EVERY_SEND", "FORWARD_INBOUND", "FORWARD_UNKNOWN", "RESERVED_ADDRESSES"].map((key) => [key, env[key] ?? ""]));

const host = /^[a-z0-9.-]+\.[a-z]{2,}$/;
const email = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;
function need(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}
need(!!env.DOMAIN && domains.every((d) => host.test(d)), "Set DOMAIN to your domain, e.g. example.com. EXTRA_DOMAINS takes more, separated by commas.");
need(bookingHosts.every((h) => host.test(h) && h !== APP_HOST && domains.filter((d) => h.endsWith(`.${d}`)).length === 1)
  && domains.every((d) => bookingHosts.filter((h) => h.endsWith(`.${d}`)).length < 2), "BOOKING_HOSTS takes one address for each domain, below that domain, e.g. book.example.com.");
need(email.test(OWNER_EMAIL), "Set OWNER_EMAIL to your email address.");
need(/^[a-z0-9-]+$/.test(WORKER_NAME) && host.test(APP_HOST), "WORKER_NAME or APP_HOST is not valid.");
for (const [key, list] of Object.entries({ ADDRESSES, ...lists })) {
  need(split(list).every((a) => domains.includes(a.split("@")[1])), `${key} must list addresses, or *@domain, on ${domains.join(", ")}.`);
}
need(!!(lists.FORWARD_INBOUND || lists.FORWARD_UNKNOWN) === !!FORWARD_INBOUND_TO, "Set FORWARD_INBOUND_TO together with FORWARD_INBOUND or FORWARD_UNKNOWN.");
need(!FORWARD_INBOUND_TO || email.test(FORWARD_INBOUND_TO), "FORWARD_INBOUND_TO must be an email address.");

const vars = Object.entries({ DOMAIN: domains[0], APP_HOST, EXTRA_DOMAINS: domains.slice(1).join(","), BOOKING_HOSTS: bookingHosts.join(","), OWNER_EMAIL, ...lists, FORWARD_INBOUND_TO });

export default defineConfig({
  worker: {
    name: WORKER_NAME,
    compatibilityDate: "2026-09-01",
    entrypoint: "src/index.ts",
    // The passkey and the agents' sign-ins are tied to APP_HOST. The others serve only a booking page.
    domains: [APP_HOST, ...bookingHosts],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true },
    // Mail for these addresses goes to this Worker. Created on deploy.
    triggers: [
      triggers.email({ addresses: split(ADDRESSES) }),
      // The nightly backup, in UTC.
      triggers.scheduled({ schedule: "0 9 * * *" }),
      // Booking reminders. src/index.ts names this schedule too.
      triggers.scheduled({ schedule: "*/5 * * * *" }),
    ],
    env: {
      ...Object.fromEntries(vars.flatMap(([key, value]) => (value ? [[key, bindings.text(value)]] : []))),
      // Only the name is declared here. For a local server, the value comes from the environment.
      ...(env.SETUP_CODE && { SETUP_CODE: bindings.secret() }),
      ...(env.RESTORE_FROM && { RESTORE_FROM: bindings.secret() }),
      EMAIL: bindings.sendEmail({}),
      // Attachment files. Created on the first deploy.
      FILES: bindings.r2({ name: `${WORKER_NAME}-files` }),
      // Nightly backups. The README shows how to lock them.
      BACKUPS: bindings.r2({ name: `${WORKER_NAME}-backups` }),
      // Per IP, for each public sign-in endpoint. The namespace must be unique in the Cloudflare account.
      SIGNIN_LIMIT: bindings.rateLimit({ namespace: "1003", simple: { limit: 30, period: 60 } }),
      POST_OFFICE: bindings.durableObject({ worker: WORKER_NAME, exportName: "PostOffice" }),
    },
    exports: { PostOffice: exports.durableObject({ storage: "sqlite" }) },
  },
});
