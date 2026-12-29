// The owner's booking calendars, what visitors booked, and the times the owner blocked.

import { freeSlots, type Booking, type Busy, type Calendar } from "./calendar";

export const CALENDAR_SCHEMA = `
CREATE TABLE IF NOT EXISTS calendar (domain TEXT PRIMARY KEY, settings TEXT NOT NULL, changed_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS booking (booking_id TEXT PRIMARY KEY, domain TEXT NOT NULL, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL,
  name TEXT NOT NULL, email TEXT NOT NULL, notes TEXT NOT NULL, time_zone TEXT NOT NULL, cancel_token TEXT NOT NULL UNIQUE, message_id TEXT,
  created_at TEXT NOT NULL, cancelled_at TEXT, reminded_at TEXT);
CREATE INDEX IF NOT EXISTS booking_time ON booking (ends_at);
CREATE TABLE IF NOT EXISTS blocked_time (block_id TEXT PRIMARY KEY, starts_at TEXT NOT NULL, ends_at TEXT NOT NULL);`;

// The page is public. These limits keep one visitor from filling the calendar, or using it to email strangers.
const MAX_PER_EMAIL = 2;
const MAX_PER_DAY = 20;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** The visitor gets a reminder this long before the call, unless they booked it less than two hours ahead: then the confirmation is enough. */
const REMIND_MS = HOUR_MS;
const REMIND_IF_BOOKED_MS = 2 * HOUR_MS;
/** How far back the owner's calendar goes. */
const HISTORY_DAYS = 180;

export type Guest = Pick<Booking, "name" | "email" | "notes" | "timeZone">;

export function calendars(sql: SqlStorage): Calendar[] {
  return sql.exec("SELECT settings FROM calendar").toArray().map((r) => {
    const c = JSON.parse(String(r.settings));
    // The first version kept one block for each day, or null.
    return { ...c, hours: c.hours.map((day: null | string[] | string[][]) => (!day ? [] : typeof day[0] === "string" ? [day] : day)) };
  });
}

export function calendarOf(sql: SqlStorage, domain: string): Calendar | null {
  return calendars(sql).find((c) => c.domain === domain) ?? null;
}

export function saveCalendar(sql: SqlStorage, c: Calendar): void {
  sql.exec("INSERT OR REPLACE INTO calendar (domain, settings, changed_at) VALUES (?, ?, ?)", c.domain, JSON.stringify(c), new Date().toISOString());
}

/** The owner is one person, so a booking on one domain takes the time on every other one too. */
function busy(sql: SqlStorage): Busy[] {
  return sql.exec(`SELECT starts_at, ends_at FROM booking WHERE cancelled_at IS NULL AND ends_at > ?1
    UNION ALL SELECT starts_at, ends_at FROM blocked_time WHERE ends_at > ?1`, new Date().toISOString())
    .toArray().map((r) => ({ startsAt: String(r.starts_at), endsAt: String(r.ends_at) }));
}

export function slots(sql: SqlStorage, c: Calendar): string[] {
  return freeSlots(c, busy(sql));
}

/** Books a slot, or says why not. Nothing else runs between the check and the insert, so two visitors cannot get the same slot. */
export function book(sql: SqlStorage, c: Calendar, startsAt: string, guest: Guest, cancelToken: string): Booking | "taken" | "limit" {
  if (!slots(sql, c).includes(startsAt)) return "taken";
  const now = new Date().toISOString();
  const count = (where: string, ...values: string[]) => Number(sql.exec(`SELECT COUNT(*) AS n FROM booking WHERE ${where}`, ...values).one().n);
  if (count("email = ? AND cancelled_at IS NULL AND ends_at > ?", guest.email, now) >= MAX_PER_EMAIL) return "limit";
  // Cancelled ones count here, or booking and cancelling in turn would send emails without end.
  if (count("created_at > ?", new Date(Date.now() - DAY_MS).toISOString()) >= MAX_PER_DAY) return "limit";
  return toBooking(sql.exec(
    `INSERT INTO booking (booking_id, domain, starts_at, ends_at, name, email, notes, time_zone, cancel_token, created_at, reminded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    crypto.randomUUID(), c.domain, startsAt, new Date(Date.parse(startsAt) + c.minutes * 60_000).toISOString(),
    guest.name, guest.email, guest.notes, guest.timeZone, cancelToken, now, Date.parse(startsAt) - Date.now() < REMIND_IF_BOOKED_MS ? now : null).one());
}

export function setBookingMessage(sql: SqlStorage, bookingId: string, messageId: string): void {
  sql.exec("UPDATE booking SET message_id = ? WHERE booking_id = ?", messageId, bookingId);
}

export function bookingByCancelToken(sql: SqlStorage, token: string): Booking | null {
  const row = sql.exec("SELECT * FROM booking WHERE cancel_token = ?", token).toArray()[0];
  return row ? toBooking(row) : null;
}

/** Null when it is over or cancelled already. */
export function cancelBooking(sql: SqlStorage, bookingId: string): Booking | null {
  const now = new Date().toISOString();
  const row = sql.exec("UPDATE booking SET cancelled_at = ?1 WHERE booking_id = ?2 AND cancelled_at IS NULL AND ends_at > ?1 RETURNING *", now, bookingId).toArray()[0];
  return row ? toBooking(row) : null;
}

/** The bookings whose reminder is due. They are marked here, before the emails go out, so no visitor gets two. */
export function takeReminders(sql: SqlStorage, now: number): Booking[] {
  return sql.exec("UPDATE booking SET reminded_at = ?1 WHERE cancelled_at IS NULL AND reminded_at IS NULL AND starts_at > ?1 AND starts_at <= ?2 RETURNING *",
    new Date(now).toISOString(), new Date(now + REMIND_MS).toISOString()).toArray().map(toBooking);
}

/** Lets the next run try again after an email failed. */
export function returnReminder(sql: SqlStorage, bookingId: string): void {
  sql.exec("UPDATE booking SET reminded_at = NULL WHERE booking_id = ?", bookingId);
}

export function block(sql: SqlStorage, startsAt: string, endsAt: string): void {
  sql.exec("INSERT INTO blocked_time (block_id, starts_at, ends_at) VALUES (?, ?, ?)", crypto.randomUUID(), startsAt, endsAt);
}

export function unblock(sql: SqlStorage, blockId: string): void {
  sql.exec("DELETE FROM blocked_time WHERE block_id = ?", blockId);
}

/** What the owner's calendar shows, oldest first. */
export function agenda(sql: SqlStorage) {
  const since = new Date(Date.now() - HISTORY_DAYS * DAY_MS).toISOString();
  return {
    bookings: sql.exec("SELECT * FROM booking WHERE cancelled_at IS NULL AND ends_at > ? ORDER BY starts_at", since).toArray().map(toBooking),
    blocks: sql.exec("SELECT * FROM blocked_time WHERE ends_at > ? ORDER BY starts_at", since).toArray()
      .map((r) => ({ blockId: String(r.block_id), startsAt: String(r.starts_at), endsAt: String(r.ends_at) })),
  };
}

function toBooking(r: Record<string, SqlStorageValue>): Booking {
  return {
    bookingId: String(r.booking_id), domain: String(r.domain), startsAt: String(r.starts_at), endsAt: String(r.ends_at), name: String(r.name),
    email: String(r.email), notes: String(r.notes), timeZone: String(r.time_zone), isCancelled: !!r.cancelled_at, messageId: r.message_id ? String(r.message_id) : null, cancelToken: String(r.cancel_token),
  };
}
