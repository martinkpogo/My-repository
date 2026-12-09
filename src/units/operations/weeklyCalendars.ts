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
import { countLine, withoutExisting } from "./taskListFormat";

/**
 * The Sunday calendar check (Martin, 2026-12-08). Once a week, on Sunday from
 * 18:00 in the Task Manager's time zone, on the Worker's existing cron tick (no
 * new schedule), the Task Manager:
 *   1. reads Martin's Weekly calendars list in Notion (active rows only);
 *   2. reads each calendar, read-only, for the posts going out the week
 *      after the one about to start (Martin's rhythm, 2026-12-08: during a
 *      week he prepares the next week's posts and submits them by Friday);
 *   3. makes each one a task due that coming Friday, noting its posting date
 *      in the task's comments ("Posts Wed 23 Dec");
 *   4. drops posts already in the Tasks database, and fills in each
 *      calendar's default category and priority;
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
  /** Drive folder holding one subfolder per post date with the finished files (the done check). */
  doneFolder?: string;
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
    ...(typeof props["Done folder"]?.url === "string" && props["Done folder"].url.trim() ? { doneFolder: props["Done folder"].url.trim() } : {}),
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

/**
 * Seen from a Sunday: the posting week (the Monday-Sunday after the coming
 * one) and the Friday of the coming week, when its posts are due. Pure.
 */
export function preparationWeek(sunday: string): { posting: ImportWindow; dueFriday: string } {
  const from = addDays(sunday, 8);
  const to = addDays(sunday, 14);
  return { posting: { from, to, label: `the week of ${shortDate(from)} – ${shortDate(to)}` }, dueFriday: addDays(sunday, 5) };
}

function shortDate(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

/** A calendar post as a task for the preparation week: due that Friday, its posting date in the comments. Pure. */
export function asPreparationTask(post: TaskDraft, dueFriday: string): TaskDraft {
  return {
    name: post.name,
    due: dueFriday,
    notes: post.due ? `Posts ${shortDate(post.due)}` : undefined,
    category: post.category,
    priority: post.priority,
    postDate: post.due,
    ...(post.format ? { format: post.format } : {}),
  };
}

/** Leaves out posts already in Tasks under the same name, and repeats (see taskListFormat.ts). Pure. */
export function dropExisting(items: TaskDraft[], existing: { name: string; due?: string }[]): TaskDraft[] {
  return withoutExisting(items, existing).fresh;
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
  const { posting, dueFriday } = preparationWeek(sunday);
  // Tasks already in the database anywhere from Monday to the posting week's Sunday count as already added.
  const covered: ImportWindow = { from: addDays(sunday, 1), to: posting.to, label: posting.label };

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
    const read = await findTasksInLinkedFile(env, parsed.fileType, parsed.fileId, posting, sunday);
    if (!read.ok) {
      unread.push(calendar.name);
      continue;
    }
    for (const task of read.tasks) {
      // Weekly: only dated posts inside the posting week (an undated item would come back every Sunday).
      if (!task.due) continue;
      found.push({ ...task, category: task.category ?? calendar.category, priority: task.priority ?? calendar.priority });
    }
  }

  let fresh: TaskDraft[];
  let leftOut = 0;
  let existing: { name: string }[] = [];
  try {
    existing = await existingTasksIn(env, covered);
    ({ fresh, leftOut } = withoutExisting(found, existing));
  } catch (err) {
    console.error("Weekly calendars: Tasks could not be read for duplicates", err);
    await say("⚠️ Sunday calendar check: I couldn't read the Tasks database to leave out posts you already have, so I haven't offered anything. Send a calendar link with \"next 14 days\" to add them by hand.");
    return;
  }
  // In posting order, then each becomes a preparation task due this coming Friday.
  fresh.sort((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
  const taken = fresh.slice(0, MAX_WEEKLY_TASKS).map((post) => asPreparationTask(post, dueFriday));
  const unreadLine = unread.length ? `\n\n⚠️ Couldn't read: ${unread.map(escapeTelegramMarkdown).join("; ")}.` : "";

  if (taken.length === 0) {
    await say(`Sunday calendar check: no new posts for ${posting.label} in your ${calendars.length} calendar${calendars.length === 1 ? "" : "s"}.${unreadLine}`);
    return;
  }

  const more = fresh.length > taken.length ? ` (${fresh.length} found; showing the first ${taken.length})` : "";
  const intro = [
    `📅 *Sunday calendar check* — posts going out ${posting.label.replace(/^the week of /, "")}`,
    `${countLine(taken.length, leftOut)} · to prepare this week, all due ${shortDate(dueFriday)}${more}`,
  ].join("\n") + unreadLine;
  try {
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, "Operations", TASK_MANAGER_HAT_NAME, threadId, { actionName: "import_tasks" });
    await setActiveWorkId(env, chatId, threadId, workId);
    const offered = await stub.runUnitOperation("Operations", OFFER_WEEKLY_TASKS, { items: taken, intro, existing });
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
    await say("⚠️ Sunday calendar check: I found new posts to prepare but couldn't send the list. Send a calendar link with \"next 14 days\" to add them by hand.").catch(() => {});
  }
}
