/**
 * Stage 1 (IA-3): read-only Google Calendar availability foundation.
 *
 * Martin's approved decisions (2026-12-10): the primary calendar of EVERY
 * connected Google account is read, read-only, through the existing OAuth
 * account/token storage (no second integration, no second token store). If
 * any account cannot be read -- no tokens, missing granted scope, failed
 * token refresh, HTTP error, per-calendar error, malformed response -- the
 * whole result is `incomplete`: partial availability is never reported as
 * complete. With no connected accounts the result is also `incomplete`, so
 * an empty calendar is never mistaken for proof of availability.
 *
 * Only the FreeBusy endpoint is used (busy intervals per calendar), never
 * the Events API, so no event titles, attendees, descriptions or any other
 * event metadata ever enter this module.
 *
 * Privacy invariant: nothing here persists or forwards Calendar data. No KV
 * write, no governed-store write, no Activity Log entry, no Handoff record,
 * no AI-provider call, and no logging of busy intervals or raw API
 * responses. The typed result is the only output and it carries instants
 * only. Availability data stays transient, for the availability calculation.
 *
 * Stage 1 wiring: nothing in the runtime calls this module yet -- Coach
 * integration belongs to Stage 2. The interval maths are pure functions of
 * instants (epoch milliseconds), never of formatted local-time strings.
 */
import type { Env } from "./types";
import {
  getValidGoogleAccessToken,
  GOOGLE_CALENDAR_FREEBUSY_SCOPE,
  listAuthorizedGoogleAccounts,
  loadGoogleTokens,
} from "./googleOAuth";

/** Google's FreeBusy endpoint: busy intervals only, never event resources. */
const FREEBUSY_ENDPOINT = "https://www.googleapis.com/calendar/v3/freeBusy";

/** The single timezone the availability foundation works in (Martin, 2026-12-10). */
export const AVAILABILITY_TIMEZONE = "Africa/Accra";

/** An instant interval: `start` inclusive, `end` exclusive, epoch milliseconds. */
export interface TimeInterval {
  start: number;
  end: number;
}

/**
 * A complete result covers every connected account for the requested range;
 * `incomplete` means NO availability conclusion may be drawn (fail closed).
 */
export type CalendarAvailabilityResult =
  | { status: "complete"; busyIntervals: TimeInterval[]; freeIntervals: TimeInterval[] }
  | { status: "incomplete"; reason: string };

/** The requested range as instants: `timeMin` inclusive, `timeMax` exclusive. */
export interface CalendarAvailabilityWindow {
  timeMin: number;
  timeMax: number;
}

/** A valid range has two finite instants with a non-empty span. */
export function isValidTimeRange(timeMin: number, timeMax: number): boolean {
  return Number.isFinite(timeMin) && Number.isFinite(timeMax) && timeMax > timeMin;
}

/** Drops invalid or empty/reversed intervals and sorts by start instant. */
export function normalizeIntervals(intervals: TimeInterval[]): TimeInterval[] {
  return intervals
    .filter((interval) => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.end > interval.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Normalizes, then merges intervals that overlap OR touch (end == next start). */
export function mergeBusyIntervals(intervals: TimeInterval[]): TimeInterval[] {
  const merged: TimeInterval[] = [];
  for (const interval of normalizeIntervals(intervals)) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      if (interval.end > last.end) last.end = interval.end;
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

/** Intersection of one interval with the window, or null when they do not overlap. */
export function clipIntervalToWindow(interval: TimeInterval, window: TimeInterval): TimeInterval | null {
  const start = Math.max(interval.start, window.start);
  const end = Math.min(interval.end, window.end);
  return end > start ? { start, end } : null;
}

/** Normalizes and clips every interval to the window, sorted, no empties. */
export function clipIntervalsToWindow(intervals: TimeInterval[], window: TimeInterval): TimeInterval[] {
  const clipped: TimeInterval[] = [];
  for (const interval of normalizeIntervals(intervals)) {
    const intersection = clipIntervalToWindow(interval, window);
    if (intersection) clipped.push(intersection);
  }
  return clipped;
}

/**
 * The complement of the busy intervals inside the window: the free windows,
 * in instant order. Handles no busy (whole window free), one interval,
 * overlaps, adjacency, out-of-window and boundary-crossing intervals, and a
 * busy span covering the entire window (no free time).
 */
export function computeFreeIntervals(window: TimeInterval, busy: TimeInterval[]): TimeInterval[] {
  if (!isValidTimeRange(window.start, window.end)) return [];
  const free: TimeInterval[] = [];
  let cursor = window.start;
  for (const interval of mergeBusyIntervals(busy)) {
    const clipped = clipIntervalToWindow(interval, window);
    if (!clipped) continue;
    if (clipped.start > cursor) free.push({ start: cursor, end: clipped.start });
    if (clipped.end > cursor) cursor = clipped.end;
    if (cursor >= window.end) break;
  }
  if (cursor < window.end) free.push({ start: cursor, end: window.end });
  return free;
}

/** The stored token must already carry the Calendar scope; missing scope fails closed. */
function hasGrantedCalendarScope(granted: string | undefined): boolean {
  return (granted ?? "").split(/\s+/).includes(GOOGLE_CALENDAR_FREEBUSY_SCOPE);
}

/** Epoch milliseconds to the RFC3339 form Google's API expects. */
function toRfc3339(instant: number): string {
  return new Date(instant).toISOString();
}

type ParsedFreeBusy = { ok: true; busy: TimeInterval[] } | { ok: false; reason: string };

/**
 * Reads ONLY `calendars.primary.busy` (inclusive start, exclusive end) from
 * a FreeBusy response, and fails closed on anything else:
 * - the exact requested `primary` entry must be present -- an unrelated
 *   calendar key is never accepted as a substitute for it;
 * - a per-calendar `errors` entry or any non-document structure fails;
 * - both timestamps must parse AND `end` must be strictly after `start` --
 *   zero-length or reversed intervals reject the whole response instead of
 *   being silently dropped later, which would turn malformed busy data into
 *   apparent free time.
 */
function parseFreeBusyResponse(payload: unknown): ParsedFreeBusy {
  if (typeof payload !== "object" || payload === null) return { ok: false, reason: "not an object" };
  const calendars = (payload as { calendars?: unknown }).calendars;
  if (typeof calendars !== "object" || calendars === null || Array.isArray(calendars)) {
    return { ok: false, reason: "missing calendars" };
  }
  const primary = (calendars as Record<string, unknown>)["primary"];
  if (primary === undefined) return { ok: false, reason: "missing primary calendar" };
  if (typeof primary !== "object" || primary === null) return { ok: false, reason: "malformed primary entry" };
  const { errors, busy: entryBusy } = primary as { errors?: unknown; busy?: unknown };
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0] as { reason?: unknown };
    const reason = typeof first?.reason === "string" ? first.reason : "unknown";
    return { ok: false, reason: `calendar error (${reason})` };
  }
  if (!Array.isArray(entryBusy)) return { ok: false, reason: "missing busy list" };
  const busy: TimeInterval[] = [];
  for (const item of entryBusy) {
    if (typeof item !== "object" || item === null) return { ok: false, reason: "malformed busy interval" };
    const start = Date.parse(String((item as { start?: unknown }).start));
    const end = Date.parse(String((item as { end?: unknown }).end));
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { ok: false, reason: "unparseable busy interval" };
    if (end <= start) return { ok: false, reason: "busy interval out of order (end must be after start)" };
    busy.push({ start, end });
  }
  return { ok: true, busy };
}

/**
 * Reads the primary calendar's busy intervals for EVERY connected Google
 * account over the requested range and returns typed availability.
 *
 * Order per account: stored-scope verification first (no FreeBusy call
 * without the granted scope), then the existing valid-access-token helper,
 * then exactly one FreeBusy request -- no retries, no background work.
 * Any account failing at any step makes the whole result `incomplete`.
 */
export async function getCalendarAvailability(
  env: Env,
  window: CalendarAvailabilityWindow,
): Promise<CalendarAvailabilityResult> {
  const { timeMin, timeMax } = window;
  if (!isValidTimeRange(timeMin, timeMax)) {
    return { status: "incomplete", reason: "Requested time range is invalid or empty." };
  }

  const accounts = await listAuthorizedGoogleAccounts(env);
  if (accounts.length === 0) {
    return { status: "incomplete", reason: "No Google account is connected, so availability cannot be confirmed." };
  }

  const busy: TimeInterval[] = [];
  for (const account of accounts) {
    const stored = await loadGoogleTokens(env, account);
    if (!stored) {
      return { status: "incomplete", reason: `Account ${account} has no stored tokens; Google Calendar reauthorization required.` };
    }
    if (!hasGrantedCalendarScope(stored.scope)) {
      return { status: "incomplete", reason: `Account ${account} has not granted Calendar free/busy access; Google Calendar reauthorization required.` };
    }
    const accessToken = await getValidGoogleAccessToken(env, account);
    if (!accessToken) {
      return { status: "incomplete", reason: `No valid access token for account ${account}; Google Calendar reauthorization required.` };
    }

    let payload: unknown;
    try {
      const response = await fetch(FREEBUSY_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          timeMin: toRfc3339(timeMin),
          timeMax: toRfc3339(timeMax),
          timeZone: AVAILABILITY_TIMEZONE,
          items: [{ id: "primary" }],
        }),
      });
      if (!response.ok) {
        return { status: "incomplete", reason: `Calendar free/busy request failed for account ${account} (HTTP ${response.status}).` };
      }
      payload = await response.json();
    } catch {
      return { status: "incomplete", reason: `Calendar free/busy request failed for account ${account}.` };
    }

    const parsed = parseFreeBusyResponse(payload);
    if (!parsed.ok) {
      return { status: "incomplete", reason: `Unexpected Calendar free/busy response for account ${account} (${parsed.reason}).` };
    }
    busy.push(...parsed.busy);
  }

  const fullWindow: TimeInterval = { start: timeMin, end: timeMax };
  const busyIntervals = clipIntervalsToWindow(mergeBusyIntervals(busy), fullWindow);
  return {
    status: "complete",
    busyIntervals,
    freeIntervals: computeFreeIntervals(fullWindow, busyIntervals),
  };
}
