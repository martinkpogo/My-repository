import type { Env } from "../../types";
import { systemContext } from "../../access";
import { kvGet, kvPut } from "../../kvStore";
import { logActivity } from "../../log";
import { plainText, queryDataSource, type NotionPage } from "../../notion";
import { parseGoogleFileLink } from "../../handoffSources";
import { getSessionStub, newWorkId, setActiveWorkId } from "../../sessionRouting";
import { sendMessage } from "../../telegram";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { localDate, taskTimeZone } from "./taskManager";
import { findTasksInLinkedFile, type ImportWindow } from "./taskImport";
import { OFFER_WEEKLY_TASKS, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import type { TaskDraft } from "./operationsState";

/**
 * The Sunday calendar check (Martin, 2026-12-08). Once a week, on Sunday from
 * 18:00 in the Task Manager's time zone, on the Worker's existing cron tick (no
 * new schedule), the Task Manager:
 *   1. reads Martin's Weekly calendars list in Notion (active rows only);
 *   2. reads each calendar, read-only, for next Monday-Sunday's dated posts;
 *   3. drops posts already in the Tasks database for that week;
 *   4. fills in each calendar's default category and priority;
 *   5. offers them in the Tasks topic on one list (✅ Save all / ⏭ Go
 *      through them / ❌ Not now) on a new Task Manager Work.
 * Nothing is written to Tasks here: only Martin's ✅ on that list writes.
 * The week is claimed before anything runs, so overlapping ticks never offer
 * it twice.
 */

/** Sunday, from this local hour. */
export const WEEKLY_CHECK_HOUR = 18;
/** At most this many tasks are offered in one week. */
export const MAX_WEEKLY_TASKS = 40;

export interface WeeklyCalendar {
  name: string;
  link: string;
  category?: string;
  priority?: string;
}

/** One Weekly calendars row. Pure. */
export function toWeeklyCalendar(page: NotionPage): WeeklyCalendar | undefined {
  const props = page.properties ?? {};
  const link: unknown = props["Link"]?.url;
  if (typeof link !== "string" || !link.trim()) return undefined;
  return {
    name: plainText(props["Calendar"]).trim() || "Untitled calendar",
    link: link.trim(),
    category: props["Category"]?.select?.name || undefined,
    priority: props["Priority"]?.select?.name || undefined,
  };
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Weekday (0 = Sunday) and hour of `now` in `timeZone`. Pure. */
export function localDayAndHour(now: Date, timeZone: string): { day: number; hour: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(now).map((p) => [p.type, p.value]),
  );
  return { day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday ?? ""), hour: Number(parts.hour) };
}

/** Next Monday to Sunday, seen from a Sunday. Pure. */
export function nextWeek(sunday: string): ImportWindow {
  return { from: addDays(sunday, 1), to: addDays(sunday, 7), label: "next week" };
}

function normalise(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Leaves out posts already in Tasks with the same name and date. Pure. */
export function dropExisting(items: TaskDraft[], existing: { name: string; due?: string }[]): TaskDraft[] {
  const seen = new Set(existing.map((t) => `${normalise(t.name)}|${t.due ?? ""}`));
  const out: TaskDraft[] = [];
  for (const item of items) {
    const key = `${normalise(item.name ?? "")}|${item.due ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key); // the same post listed twice is offered once
    out.push(item);
  }
  return out;
}

async function existingTasksIn(env: Env, window: ImportWindow): Promise<{ name: string; due?: string }[]> {
  const pages = await queryDataSource(
    env,
    env.TASKS_DATA_SOURCE_ID!,
    systemContext(),
    { and: [{ property: "Due", date: { on_or_after: window.from } }, { property: "Due", date: { on_or_before: window.to } }] },
    { pageSize: 100 },
  );
  return pages.map((page) => ({
    name: plainText(page.properties?.["Task name"]).trim(),
    due: typeof page.properties?.["Due"]?.date?.start === "string" ? String(page.properties["Due"].date.start).slice(0, 10) : undefined,
  }));
}

/**
 * Called on every cron tick; does anything only once, on Sunday from 18:00
 * local. Every failure is reported in the Tasks topic or logged, never thrown
 * into the scheduled handler.
 */
export async function maybeRunWeeklyCalendarCheck(env: Env, now: Date = new Date()): Promise<void> {
  const listId = env.TASK_CALENDARS_DATA_SOURCE_ID;
  const chatId = env.TELEGRAM_GROUP_CHAT_ID ? Number(env.TELEGRAM_GROUP_CHAT_ID) : undefined;
  const threadId = env.TASKS_TOPIC_ID ? Number(env.TASKS_TOPIC_ID) : undefined;
  if (!listId || !env.TASKS_DATA_SOURCE_ID || chatId === undefined || threadId === undefined) return;

  const zone = taskTimeZone(env);
  const { day, hour } = localDayAndHour(now, zone);
  if (day !== 0 || hour < WEEKLY_CHECK_HOUR) return;
  const sunday = localDate(now, zone);
  const claimKey = `task_weekly_calendars:${sunday}`;
  if (await kvGet(env, claimKey)) return;
  await kvPut(env, claimKey, now.toISOString(), { expirationTtl: 8 * 24 * 60 * 60 });

  const say = (text: string) => sendMessage(env, chatId, `Hat: ${TASK_MANAGER_HAT_NAME}.\n\n${text}`, undefined, threadId);
  const window = nextWeek(sunday);

  let calendars: WeeklyCalendar[];
  try {
    const rows = await queryDataSource(env, listId, systemContext(), { property: "Active", checkbox: { equals: true } }, { pageSize: 50 });
    calendars = rows.map(toWeeklyCalendar).filter((c): c is WeeklyCalendar => c !== undefined);
  } catch (err) {
    console.error("Weekly calendars: the list could not be read", err);
    await say("⚠️ Sunday calendar check: I couldn't read your Weekly calendars list in Notion, so nothing was checked. In Notion, open Weekly calendars → ••• → Connections and add the ENIG integration.");
    return;
  }
  if (calendars.length === 0) return; // Nothing registered: stay quiet.

  const found: TaskDraft[] = [];
  const unread: string[] = [];
  for (const calendar of calendars) {
    const parsed = parseGoogleFileLink(calendar.link);
    if (!parsed.ok) {
      unread.push(`${calendar.name} (not a Google Sheet or Doc link)`);
      continue;
    }
    const read = await findTasksInLinkedFile(env, parsed.fileType, parsed.fileId, window, sunday);
    if (!read.ok) {
      unread.push(calendar.name);
      continue;
    }
    for (const task of read.tasks) {
      // Weekly: only dated posts inside the week (an undated item would come back every Sunday).
      if (!task.due) continue;
      found.push({ ...task, category: task.category ?? calendar.category, priority: task.priority ?? calendar.priority });
    }
  }

  let fresh: TaskDraft[];
  try {
    fresh = dropExisting(found, await existingTasksIn(env, window));
  } catch (err) {
    console.error("Weekly calendars: Tasks could not be read for duplicates", err);
    await say("⚠️ Sunday calendar check: I couldn't read the Tasks database to leave out posts you already have, so I haven't offered anything. Send a calendar link with \"next week\" to add them by hand.");
    return;
  }
  fresh.sort((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
  const taken = fresh.slice(0, MAX_WEEKLY_TASKS);
  const unreadLine = unread.length ? `\n\n⚠️ Couldn't read: ${unread.map(escapeTelegramMarkdown).join("; ")}.` : "";

  if (taken.length === 0) {
    await say(`Sunday calendar check: no new posts for next week (${window.from} to ${window.to}) in your ${calendars.length} calendar${calendars.length === 1 ? "" : "s"}.${unreadLine}`);
    return;
  }

  const more = fresh.length > taken.length ? ` (${fresh.length} found; showing the first ${taken.length})` : "";
  const intro = `*Sunday calendar check:* ${taken.length} new post${taken.length === 1 ? "" : "s"} for next week from ${calendars.length} calendar${calendars.length === 1 ? "" : "s"}${more}.${unreadLine}`;
  try {
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, "Operations", TASK_MANAGER_HAT_NAME, threadId, { actionName: "import_tasks" });
    await setActiveWorkId(env, chatId, threadId, workId);
    const offered = await stub.runUnitOperation("Operations", OFFER_WEEKLY_TASKS, { items: taken, intro });
    if (offered !== true) throw new Error("the offer did not complete");
  } catch (err) {
    console.error("Weekly calendars: the offer could not be sent", err);
    await logActivity(env, {
      entry: "Sunday calendar check: the list could not be offered",
      type: "Blocker",
      area: "Operations",
      decisionRationale: `Creating the Task Manager Work or sending its list failed: ${err instanceof Error ? err.message : String(err)}`,
      outcome: "Blocked",
    }).catch(() => {});
    await say("⚠️ Sunday calendar check: I found new posts for next week but couldn't send the list. Send a calendar link with \"next week\" to add them by hand.").catch(() => {});
  }
}
