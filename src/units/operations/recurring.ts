import type { Env } from "../../types";
import { systemContext } from "../../access";
import { kvGet, kvPut } from "../../kvStore";
import { logActivity } from "../../log";
import { plainText, queryDataSource, type NotionPage } from "../../notion";
import { getSessionStub, newWorkId, setActiveWorkId } from "../../sessionRouting";
import { localDate, taskTimeZone } from "./taskManager";
import { withoutExisting } from "./taskListFormat";
import { localDayAndHour } from "./weeklyCalendars";
import { OFFER_WEEKLY_TASKS, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import type { TaskDraft } from "./operationsState";

/**
 * Recurring tasks (Martin, 2026-12-09: "auto-create on a schedule"). His
 * Recurring tasks list in Notion holds one row per repeating task (Repeat:
 * Weekly / Every 2 weeks / Monthly; Day; Day of month; Starts; Category;
 * Priority; Active). Once a day from 19:00 local, on the existing cron, the
 * tasks due tomorrow are offered on one list (✅ Save all / ⏭ Go through them /
 * ❌ Not now) on a new Task Manager Work -- the same offer the Sunday calendar
 * check uses. A task already in Tasks for tomorrow is left out. Nothing is
 * written without Martin's ✅.
 */

export const RECURRING_HOUR = 19;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export interface RecurringTask {
  name: string;
  repeat: "Weekly" | "Every 2 weeks" | "Monthly";
  day?: string;
  dayOfMonth?: number;
  starts?: string;
  category?: string;
  priority?: string;
}

/** One Recurring tasks row; undefined when it can't say when it repeats. Pure. */
export function toRecurringTask(page: NotionPage): RecurringTask | undefined {
  const p = page.properties ?? {};
  const name = plainText(p["Task"]).trim();
  const repeat = p["Repeat"]?.select?.name;
  if (!name || !["Weekly", "Every 2 weeks", "Monthly"].includes(repeat)) return undefined;
  const dayOfMonth = typeof p["Day of month"]?.number === "number" ? Math.round(p["Day of month"].number) : undefined;
  const task: RecurringTask = {
    name,
    repeat,
    day: p["Day"]?.select?.name || undefined,
    dayOfMonth,
    starts: typeof p["Starts"]?.date?.start === "string" ? String(p["Starts"].date.start).slice(0, 10) : undefined,
    category: p["Category"]?.select?.name || undefined,
    priority: p["Priority"]?.select?.name || undefined,
  };
  if (repeat === "Monthly" ? !(dayOfMonth && dayOfMonth >= 1 && dayOfMonth <= 31) : !WEEKDAYS.includes(task.day ?? "")) return undefined;
  if (repeat === "Every 2 weeks" && !task.starts) return undefined; // needs a first date to count from
  return task;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Whether a recurring task falls on `date`. Pure. */
export function fallsOn(task: RecurringTask, date: string): boolean {
  if (task.starts && date < task.starts) return false;
  const d = new Date(`${date}T00:00:00Z`);
  if (task.repeat === "Monthly") {
    const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return d.getUTCDate() === Math.min(task.dayOfMonth!, lastDay);
  }
  if (WEEKDAYS[d.getUTCDay()] !== task.day) return false;
  if (task.repeat === "Every 2 weeks") return Math.floor(daysBetween(task.starts!, date) / 7) % 2 === 0;
  return true;
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function maybeOfferRecurring(env: Env, now: Date = new Date()): Promise<void> {
  const listId = env.RECURRING_TASKS_DATA_SOURCE_ID;
  const chatId = env.TELEGRAM_GROUP_CHAT_ID ? Number(env.TELEGRAM_GROUP_CHAT_ID) : undefined;
  const threadId = env.TASKS_TOPIC_ID ? Number(env.TASKS_TOPIC_ID) : undefined;
  if (!listId || !env.TASKS_DATA_SOURCE_ID || chatId === undefined || threadId === undefined) return;
  const zone = taskTimeZone(env);
  if (localDayAndHour(now, zone).hour < RECURRING_HOUR) return;
  const today = localDate(now, zone);
  const claimKey = `task_recurring:${today}`;
  if (await kvGet(env, claimKey)) return;
  await kvPut(env, claimKey, now.toISOString(), { expirationTtl: 3 * 24 * 60 * 60 });

  const tomorrow = addDays(today, 1);
  let due: RecurringTask[];
  let existing: { name: string }[];
  try {
    const rows = await queryDataSource(env, listId, systemContext(), { property: "Active", checkbox: { equals: true } }, { pageSize: 100 });
    due = rows.map(toRecurringTask).filter((t): t is RecurringTask => t !== undefined && fallsOn(t, tomorrow));
    if (due.length === 0) return;
    existing = (await queryDataSource(env, env.TASKS_DATA_SOURCE_ID, systemContext(), { property: "Due", date: { equals: tomorrow } }, { pageSize: 100 })).map((page) => ({
      name: plainText(page.properties?.["Task name"]).trim(),
    }));
  } catch (err) {
    console.error("Recurring tasks: Notion could not be read", err);
    return;
  }
  const items: TaskDraft[] = due.map((t) => ({ name: t.name, due: tomorrow, category: t.category, priority: t.priority }));
  const { fresh } = withoutExisting(items, existing);
  if (fresh.length === 0) return;

  const day = new Date(`${tomorrow}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });
  const intro = `🔁 *Recurring tasks for tomorrow* (${day})`;
  try {
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, "Operations", TASK_MANAGER_HAT_NAME, threadId, { actionName: "import_tasks" });
    await setActiveWorkId(env, chatId, threadId, workId);
    const offered = await stub.runUnitOperation("Operations", OFFER_WEEKLY_TASKS, { items: fresh, intro });
    if (offered !== true) throw new Error("the offer did not complete");
  } catch (err) {
    console.error("Recurring tasks: the offer could not be sent", err);
    await logActivity(env, {
      entry: "Recurring tasks: the offer could not be sent",
      type: "Blocker",
      area: "Operations",
      decisionRationale: `Creating the Task Manager Work or sending its list failed: ${err instanceof Error ? err.message : String(err)}`,
      outcome: "Blocked",
    }).catch(() => {});
  }
}
