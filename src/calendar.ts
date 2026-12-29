// The rules of a booking calendar: which times are free, how a time reads in an email, and the calendar file.

/** One booking page. The owner sets it up in the UI, one for each domain. */
export interface Calendar {
  domain: string;
  isOpen: boolean;
  /** Who the visitor meets, as the page and the emails say it, e.g. a company name. */
  name: string;
  title: string;
  minutes: number;
  timeZone: string;
  /** From and until for each weekday, as "HH:MM" in timeZone. Sunday first. null: closed that day. */
  hours: (string[] | null)[];
  /** The inbox that sends the confirmations and gets the replies. */
  inboxId: string;
  /** Where the call happens, e.g. a video link. Only someone who booked sees it. */
  place: string;
  /** No booking starts sooner than this. */
  noticeHours: number;
  daysAhead: number;
  background: string;
  accent: string;
}

export interface Booking {
  bookingId: string;
  domain: string;
  startsAt: string;
  endsAt: string;
  name: string;
  email: string;
  notes: string;
  /** The visitor's, for the emails to them. */
  timeZone: string;
  isCancelled: boolean;
  /** The confirmation email, so that a later email goes on with the same conversation. */
  messageId: string | null;
  /** The last part of the link that cancels it. The visitor gets it by email, and the owner's API leaves it out. */
  cancelToken: string;
}

export type Busy = { startsAt: string; endsAt: string };

const HOUR_MS = 3600_000;
/** Longer calls can start every half hour too. */
const LONGEST_STEP_MINUTES = 30;

export function isTimeZone(timeZone: string): boolean {
  try { return !!new Intl.DateTimeFormat("en-US", { timeZone }); } catch { return false; }
}

/** What a clock in the time zone shows, as if it were UTC. */
function clockAt(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(ms);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
}

/** The moment a clock in the time zone shows this time. The second step corrects a guess on the other side of a clock change. */
function momentOf(clock: number, timeZone: string): number {
  const guess = clock - (clockAt(clock, timeZone) - clock);
  return guess - (clockAt(guess, timeZone) - clock);
}

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** The start of every free slot, soonest first. */
export function freeSlots(c: Calendar, busy: Busy[], now = Date.now()): string[] {
  const length = c.minutes * 60_000, step = Math.min(c.minutes, LONGEST_STEP_MINUTES) * 60_000;
  const taken = busy.map((b) => [Date.parse(b.startsAt), Date.parse(b.endsAt)]);
  const today = Math.floor(clockAt(now, c.timeZone) / (24 * HOUR_MS)) * 24 * HOUR_MS;
  const slots: string[] = [];
  for (let n = 0; n <= c.daysAhead; n++) {
    const day = today + n * 24 * HOUR_MS, open = c.hours[new Date(day).getUTCDay()];
    if (!open) continue;
    const [from, until] = open.map((time) => momentOf(day + minutesOf(time) * 60_000, c.timeZone));
    for (let start = from; start + length <= until; start += step) {
      if (start < now + c.noticeHours * HOUR_MS || taken.some(([s, e]) => s < start + length && e > start)) continue;
      slots.push(new Date(start).toISOString());
    }
  }
  return slots;
}

/** "Tuesday, January 5, 2027, 10:00 AM to 10:30 AM (America/New_York)" */
export function when({ startsAt, endsAt }: Busy, timeZone: string): string {
  const show = (iso: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone, ...options }).format(new Date(iso)).replace(/\s/g, " ");
  return `${show(startsAt, { dateStyle: "full" })}, ${show(startsAt, { timeStyle: "short" })} to ${show(endsAt, { timeStyle: "short" })} (${timeZone.replaceAll("_", " ")})`;
}

/**
 * Anyone can type any name on the page, and the confirmation goes out in the owner's name to any address. So words that
 * look like a link or an address are left out of it, or the page could be used to send strangers a message.
 */
export function safeName(name: string): string {
  const words = name.split(/\s+/).filter((w) => w && !/[@:/\\<>]|\p{L}\.\p{L}/u.test(w));
  return [...words.join(" ")].slice(0, 40).join("").trim() || "there";
}

/**
 * The calendar file. PUBLISH and not REQUEST: a request asks for an answer, which nothing here reads.
 * A cancelled one has the same UID, so a calendar app that supports it removes the event.
 */
export function calendarFile(b: Booking, c: Calendar, title: string): string {
  const stamp = (iso: string) => iso.replace(/[-:]|\.\d+/g, "");
  const text = (s: string) => s.replace(/[\\;,]/g, "\\$&").replace(/\r?\n/g, "\\n");
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//agent-mail//calendar//EN", `METHOD:${b.isCancelled ? "CANCEL" : "PUBLISH"}`,
    "BEGIN:VEVENT", `UID:${b.bookingId}@${b.domain}`, `SEQUENCE:${b.isCancelled ? 1 : 0}`, `STATUS:${b.isCancelled ? "CANCELLED" : "CONFIRMED"}`,
    `DTSTAMP:${stamp(new Date().toISOString())}`, `DTSTART:${stamp(b.startsAt)}`, `DTEND:${stamp(b.endsAt)}`,
    `SUMMARY:${text(title)}`, ...(c.place ? [`LOCATION:${text(c.place)}`] : []), `ORGANIZER:mailto:${c.inboxId}`,
    "END:VEVENT", "END:VCALENDAR", "",
  ].map(fold).join("\r\n");
}

/** A line of a calendar file holds at most 75 bytes. The rest goes on in lines that start with a space. */
function fold(line: string): string {
  let [out, size] = ["", 0];
  for (const char of line) {
    const bytes = new TextEncoder().encode(char).length;
    if (size + bytes > 75) [out, size] = [`${out}\r\n `, 1];
    out += char;
    size += bytes;
  }
  return out;
}
