import type { Env } from "../../types";
import { systemContext } from "../../access";
import { kvGet, kvPut } from "../../kvStore";
import { queryDataSource } from "../../notion";
import { sendMessage } from "../../telegram";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { localDate, taskTimeZone, toOpenTask, type OpenTask } from "./taskManager";
import { shortLabel } from "./taskListFormat";
import { localDayAndHour } from "./weeklyCalendars";
import { TASK_MANAGER_HAT_NAME } from "./taskManagerNames";

/**
 * Two read-only messages in the Tasks topic (Martin, 2026-12-09), on the
 * existing cron, each claimed in KV so it goes out once:
 *   - Thursday from 18:00: the Friday-deadline nudge -- what's due tomorrow and
 *     still open (nothing is sent when that's nothing);
 *   - Sunday from 18:00: the weekly review -- done this week, still overdue,
 *     and coming up in the next 7 days. It goes out before the Sunday
 *     calendar check's list.
 * Neither changes a task.
 */

export const NUDGE_HOUR = 18;
export const REVIEW_HOUR = 18;

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dayName(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

const OPEN = { and: ["Done", "Archived"].map((status) => ({ property: "Status", status: { does_not_equal: status } })) };

async function openTasks(env: Env): Promise<OpenTask[]> {
  return (await queryDataSource(env, env.TASKS_DATA_SOURCE_ID!, systemContext(), OPEN, { pageSize: 100 })).map(toOpenTask);
}

function bullets(tasks: OpenTask[], max = 10): string[] {
  const lines = tasks.slice(0, max).map((t) => `• ${escapeTelegramMarkdown(shortLabel(t.name))}`);
  if (tasks.length > max) lines.push(`• +${tasks.length - max} more`);
  return lines;
}

function target(env: Env): { chatId: number; threadId: number } | undefined {
  const chatId = env.TELEGRAM_GROUP_CHAT_ID ? Number(env.TELEGRAM_GROUP_CHAT_ID) : undefined;
  const threadId = env.TASKS_TOPIC_ID ? Number(env.TASKS_TOPIC_ID) : undefined;
  return chatId !== undefined && threadId !== undefined && env.TASKS_DATA_SOURCE_ID ? { chatId, threadId } : undefined;
}

/** Claims `key` for this occasion; false when it was already claimed. */
async function claim(env: Env, key: string, now: Date): Promise<boolean> {
  if (await kvGet(env, key)) return false;
  await kvPut(env, key, now.toISOString(), { expirationTtl: 8 * 24 * 60 * 60 });
  return true;
}

/** The Friday nudge's text, or undefined when nothing due tomorrow is open. Pure. */
export function fridayNudgeText(open: OpenTask[], today: string): string | undefined {
  const friday = addDays(today, 1);
  const dueFriday = open.filter((t) => t.due === friday);
  if (dueFriday.length === 0) return undefined;
  const overdue = open.filter((t) => t.due !== undefined && t.due < today);
  const lines = [`⏰ *Due tomorrow (${dayName(friday)})*: ${dueFriday.length} still open`, "", ...bullets(dueFriday)];
  if (overdue.length) lines.push("", `Also overdue: ${overdue.length}`);
  lines.push("", 'Send "done 2" after "list", or "list" to see them all.');
  return lines.join("\n");
}

export async function maybeSendFridayNudge(env: Env, now: Date = new Date()): Promise<void> {
  const to = target(env);
  if (!to) return;
  const zone = taskTimeZone(env);
  const { day, hour } = localDayAndHour(now, zone);
  if (day !== 4 || hour < NUDGE_HOUR) return;
  const today = localDate(now, zone);
  if (!(await claim(env, `task_friday_nudge:${today}`, now))) return;
  let text: string | undefined;
  try {
    text = fridayNudgeText(await openTasks(env), today);
  } catch (err) {
    console.error("Friday nudge: Tasks could not be read", err);
    return;
  }
  if (text) await sendMessage(env, to.chatId, `Hat: ${TASK_MANAGER_HAT_NAME}.\n\n${text}`, undefined, to.threadId);
}

/** The weekly review's text. Pure. */
export function weeklyReviewText(done: OpenTask[], open: OpenTask[], sunday: string): string {
  const monday = addDays(sunday, -6);
  const overdue = open.filter((t) => t.due !== undefined && t.due < sunday);
  const coming = open.filter((t) => t.due !== undefined && t.due > sunday && t.due <= addDays(sunday, 7));
  const lines = [`🗓 *Weekly review* — ${dayName(monday)} – ${dayName(sunday)}`, ""];
  lines.push(`✅ Done this week: ${done.length}`, ...bullets(done, 8));
  lines.push("", `⚠️ Still overdue: ${overdue.length}`, ...bullets(overdue, 8));
  lines.push("", `📅 Due in the next 7 days: ${coming.length}`);
  if (done.length === 0 && overdue.length === 0 && coming.length === 0) lines.push("", "A quiet week.");
  return lines.join("\n");
}

export async function maybeSendWeeklyReview(env: Env, now: Date = new Date()): Promise<void> {
  const to = target(env);
  if (!to) return;
  const zone = taskTimeZone(env);
  const { day, hour } = localDayAndHour(now, zone);
  if (day !== 0 || hour < REVIEW_HOUR) return;
  const sunday = localDate(now, zone);
  if (!(await claim(env, `task_weekly_review:${sunday}`, now))) return;
  let done: OpenTask[];
  let open: OpenTask[];
  try {
    // "Done this week": marked Done (last edited) since Monday 00:00 UTC.
    done = (
      await queryDataSource(
        env,
        env.TASKS_DATA_SOURCE_ID!,
        systemContext(),
        { and: [{ property: "Status", status: { equals: "Done" } }, { timestamp: "last_edited_time", last_edited_time: { on_or_after: `${addDays(sunday, -6)}T00:00:00Z` } }] },
        { pageSize: 100 },
      )
    ).map(toOpenTask);
    open = await openTasks(env);
  } catch (err) {
    console.error("Weekly review: Tasks could not be read", err);
    return;
  }
  await sendMessage(env, to.chatId, `Hat: ${TASK_MANAGER_HAT_NAME}.\n\n${weeklyReviewText(done, open, sunday)}`, undefined, to.threadId);
}
