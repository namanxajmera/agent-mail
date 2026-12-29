import { storeUpload } from "./attachments";
import { calendarFile, isTimeZone, safeName, when, type Booking, type Calendar } from "./calendar";
import { domainOf, domains, normalizeAddress } from "./inbound";
import { emailOwner } from "./notify";
import { randomToken } from "./oauth";
import { bookPage } from "./pages";
import { bodyOf, json } from "./passkey";
import { deliver } from "./send";
import type { Env } from "./types";

// The public booking pages. A page has its own host from BOOKING_HOSTS, where nothing else of agent-mail is served.
// Without one it is at /book/<domain> on APP_HOST.
// The confirmations are fixed texts, so they do not wait for the owner's approval as an agent's email does. Turning a page on allows them.

/** Counts the confirmations toward the daily limit for outside email, as if the calendar were an agent. */
const SENDER = "calendar";
const DAILY_EMAILS = 50;

const CLOSED = "No bookings are taken here at the moment.";

const hosts = (env: Env) => (env.BOOKING_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const hostOf = (env: Env, domain: string) => hosts(env).find((h) => h.endsWith(`.${domain}`));

/** The address of a domain's booking page. */
export function bookingUrl(env: Env, domain: string): string {
  const host = hostOf(env, domain);
  return host ? `https://${host}` : `https://${env.APP_HOST}/book/${domain}`;
}

/** Which booking page a request is for, with the path in front of it and the rest of the path. Null when it is for none. */
export function bookingRoute(env: Env, url: URL): { domain: string; base: string; rest: string } | null {
  if (hosts(env).includes(url.hostname)) {
    const domain = domains(env).find((d) => url.hostname.endsWith(`.${d}`));
    return { domain: domain ?? "", base: "", rest: url.pathname };
  }
  const [, domain, rest] = url.pathname.match(/^\/book\/([^/]+)(\/.*)?$/) ?? [];
  // A domain with its own host is not named on this one, so nobody can see that the two belong together.
  return domain && domains(env).includes(domain) && !hostOf(env, domain) ? { domain, base: `/book/${domain}`, rest: rest ?? "/" } : null;
}

export async function handleBooking(request: Request, env: Env, { domain, base, rest }: { domain: string; base: string; rest: string }): Promise<Response> {
  const office = env.POST_OFFICE.getByName("mail");
  const calendar = await office.calendarOf(domain);
  const isOpen = !!calendar?.isOpen && (await office.hasInbox(calendar.inboxId));
  const [, token] = rest.match(/^\/cancel\/([\w-]{20,100})$/) ?? [];
  switch (`${request.method} ${token ? "/cancel/:token" : rest}`) {
    case "GET /robots.txt":
      return new Response("User-agent: *\nDisallow: /\n");
    case "GET /":
      return isOpen ? bookPage(calendar, base) : bookPage(calendar, base, { message: CLOSED });
    case "GET /slots":
      return isOpen ? json({ slots: await office.slots(calendar) }) : json({ error: CLOSED }, 404);
    case "POST /book":
      return isOpen ? book(request, env, calendar) : json({ error: CLOSED }, 404);
    case "GET /cancel/:token":
    case "POST /cancel/:token": {
      const booking = await office.bookingByCancelToken(token);
      if (!calendar || booking?.domain !== domain) return bookPage(null, base, { message: "This booking was not found. Check that you opened the whole link." });
      if (request.method === "GET") return bookPage({ ...calendar, isOpen }, base, { booking });
      const cancelled = await office.cancelBooking(booking.bookingId);
      if (!cancelled) return json({ error: "This booking is over or cancelled already." }, 409);
      await emailOwner(env, `https://${env.APP_HOST}`, `Cancelled: ${oneLine(cancelled.name)}, ${when(cancelled, calendar.timeZone)}`,
        `${oneLine(cancelled.name)} (${cancelled.email}) cancelled this booking on ${domain}. The time is free again.\n\n${when(cancelled, calendar.timeZone)}`,
        [ownerFile(cancelled, calendar)]).catch((e) => console.error("Could not email the owner about a cancelled booking", String(e)));
      return json({ ok: true });
    }
  }
  return new Response("Not found", { status: 404 });
}

async function book(request: Request, env: Env, calendar: Calendar): Promise<Response> {
  const body = await bodyOf(request);
  const read = (key: string) => (typeof body[key] === "string" ? body[key].trim() : "");
  const guest = { name: oneLine(read("name")), email: read("email").toLowerCase(), notes: read("notes"), timeZone: read("timeZone") };
  if (!guest.name || guest.name.length > 100) return json({ error: "Enter your name." }, 400);
  if (!/^[^\s@<>,;:"()]+@[^\s@<>,;:"()]+\.[^\s@<>,;:"()]+$/.test(guest.email) || guest.email.length > 254) return json({ error: "Enter your email address." }, 400);
  if (guest.notes.length > 2000) return json({ error: "Use at most 2,000 characters for the notes." }, 400);
  if (!guest.timeZone || !isTimeZone(guest.timeZone)) guest.timeZone = calendar.timeZone;
  const office = env.POST_OFFICE.getByName("mail");
  const booking = await office.book(calendar, read("startsAt"), guest, randomToken());
  if (booking === "taken") return json({ error: "That time was just taken. Pick another one." }, 409);
  if (booking === "limit") return json({ error: "No more bookings can be made here right now. Try again tomorrow." }, 429);
  // The booking stands even when an email fails, and the page says so.
  const [confirmation, notice] = await Promise.allSettled([
    emailGuest(env, calendar, booking, `Booked: ${calendar.title} with ${calendar.name}`, `Your call is booked.`,
      `The attached file adds it to your calendar.\n\nTo cancel: ${cancelUrl(env, booking)}\nFor anything else, reply to this email.`),
    emailOwner(env, `https://${env.APP_HOST}`, `New booking: ${guest.name}, ${when(booking, calendar.timeZone)}`,
      `${guest.name} (${guest.email}) booked "${calendar.title}" on ${calendar.domain}.\n\n${when(booking, calendar.timeZone)}\n\n` +
        `${guest.notes ? `They wrote:\n${guest.notes.replace(/^/gm, "> ")}\n\n` : ""}See or cancel it: https://${env.APP_HOST}/#calendar`,
      [ownerFile(booking, calendar)]),
  ]);
  for (const r of [confirmation, notice]) if (r.status === "rejected") console.error("A booking email failed", String(r.reason));
  return json({ booking: { startsAt: booking.startsAt, endsAt: booking.endsAt }, isEmailed: confirmation.status === "fulfilled" });
}

const cancelUrl = (env: Env, b: Booking) => `${bookingUrl(env, b.domain)}/cancel/${b.cancelToken}`;

/** Emails every visitor whose call starts within the hour. Runs every few minutes. */
export async function sendReminders(env: Env, now: number): Promise<void> {
  const office = env.POST_OFFICE.getByName("mail");
  for (const booking of await office.takeReminders(now)) {
    try {
      const calendar = await office.calendarOf(booking.domain);
      if (calendar) await emailGuest(env, calendar, booking, `Reminder: ${calendar.title} with ${calendar.name}`, "Your call is coming up.",
        `Can't make it? Cancel here: ${cancelUrl(env, booking)}\nFor anything else, reply to this email.`, false);
    } catch (e) {
      console.error("A booking reminder failed", String(e));
      await office.returnReminder(booking.bookingId);
    }
  }
}

/** Cancels a booking for the owner, and tells the visitor. */
export async function cancelForOwner(env: Env, bookingId: string): Promise<void> {
  const office = env.POST_OFFICE.getByName("mail");
  const booking = await office.cancelBooking(bookingId);
  if (!booking) throw new Error("This booking is over or cancelled already.");
  const calendar = await office.calendarOf(booking.domain);
  if (!calendar) return;
  await emailGuest(env, calendar, booking, `Cancelled: ${calendar.title} with ${calendar.name}`, "Your call is cancelled. Sorry about that.",
    `To pick another time: ${bookingUrl(env, calendar.domain)}\nOr reply to this email.`).catch((e) => {
    throw new Error(`The booking is cancelled, but the email to ${booking.email} failed: ${e instanceof Error ? e.message : e}`);
  });
}

/** Sends from the calendar's inbox, so the email is in the UI and a reply goes on with it. What the visitor wrote is not in it. */
async function emailGuest(env: Env, c: Calendar, b: Booking, subject: string, opening: string, closing: string, hasFile = true): Promise<void> {
  const office = env.POST_OFFICE.getByName("mail");
  const files = !hasFile ? [] : [await storeUpload(env, SENDER, { filename: "call.ics", content_type: "text/calendar; charset=utf-8", bytes: new TextEncoder().encode(calendarFile(b, c, `${c.title} (${c.name})`)) })];
  const sent = await deliver(env, SENDER, {
    inbox_id: c.inboxId, from_name: c.name, to: [b.email], subject, attachments: files,
    text: `Hi ${safeName(b.name)},\n\n${opening}\n\n${c.title} with ${c.name}\n${when(b, b.timeZone)}\n${c.place && !b.isCancelled ? `Where: ${c.place}\n` : ""}\n${closing}`,
    ...(b.messageId && { in_reply_to: b.messageId, references: [b.messageId] }),
  }, DAILY_EMAILS);
  await office.claimUploads(files.map((f) => f.attachment_id));
  if (!b.messageId) await office.setBookingMessage(b.bookingId, sent.message_id);
}

const ownerFile = (b: Booking, c: Calendar) => ({ filename: "call.ics", type: "text/calendar; charset=utf-8", text: calendarFile(b, c, `${c.title}: ${b.name}`) });
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MAX_BLOCKS = 6;
const LENGTHS = [15, 20, 30, 45, 60, 90];

/** Checks and saves the owner's settings for a domain's booking page. */
export async function saveCalendar(env: Env, input: Record<string, any>): Promise<void> {
  const need = (isOk: boolean, message: string) => { if (!isOk) throw new Error(message); };
  const text = (key: string) => oneLine(String(input[key] ?? ""));
  const whole = (key: string, min: number, max: number) => Number.isInteger(input[key]) && input[key] >= min && input[key] <= max;
  const office = env.POST_OFFICE.getByName("mail");
  const domain = text("domain"), inboxId = normalizeAddress(text("inboxId") || "@");
  need(domains(env).includes(domain), `This server does not serve ${domain}.`);
  need(domainOf(inboxId) === domain && !inboxId.startsWith("*") && (await office.hasInbox(inboxId)), `Choose an open inbox on ${domain} to send the confirmations from.`);
  need(!!text("name") && text("name").length <= 60 && !!text("title") && text("title").length <= 80, "Fill in the name and the title.");
  need(LENGTHS.includes(input.minutes), `The length must be ${LENGTHS.join(", ")} minutes.`);
  need(!!text("timeZone") && isTimeZone(text("timeZone")), "Choose a time zone.");
  const isTime = (t: unknown) => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  const isBlock = (b: unknown) => Array.isArray(b) && b.length === 2 && b.every(isTime) && b[0] < b[1];
  need(Array.isArray(input.hours) && input.hours.length === 7 && input.hours.every((day: unknown) => Array.isArray(day) && day.length <= MAX_BLOCKS && day.every(isBlock)),
    `In each block of hours, the end must be after the start. A day can have ${MAX_BLOCKS} blocks.`);
  const hours = (input.hours as string[][][]).map((day) => [...day].sort((a, b) => a[0].localeCompare(b[0])));
  hours.forEach((day, n) => need(day.every((b, i) => !i || day[i - 1][1] <= b[0]), `The hours on ${DAYS[n]} overlap.`));
  need(hours.some((day) => day.length), "Open at least one day.");
  need(whole("noticeHours", 0, 168) && whole("daysAhead", 1, 90), "Use at most 168 hours of notice, and 1 to 90 days ahead.");
  need(text("place").length <= 500, "The place is too long.");
  need(typeof input.isOpen === "boolean", "Say whether the page is on.");
  await office.saveCalendar({
    domain, inboxId, isOpen: input.isOpen, name: text("name"), title: text("title"), minutes: input.minutes, timeZone: text("timeZone"), hours,
    place: text("place"), noticeHours: input.noticeHours, daysAhead: input.daysAhead,
  });
}

/** Keeps a time free of bookings. */
export async function blockTime(env: Env, input: Record<string, any>): Promise<void> {
  const [start, end] = [Date.parse(String(input.startsAt)), Date.parse(String(input.endsAt))];
  if (!(start < end)) throw new Error("The end must be after the start.");
  await env.POST_OFFICE.getByName("mail").block(new Date(start).toISOString(), new Date(end).toISOString());
}
