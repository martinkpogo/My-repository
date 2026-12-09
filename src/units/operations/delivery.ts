import type { Env } from "../../types";
import { systemContext, userLookupContext, type AccessContext } from "../../access";
import { kvGet, kvPut } from "../../kvStore";
import { queryDataSource } from "../../notion";
import { sendMessage } from "../../telegram";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { localDate, taskTimeZone, toOpenTask, type OpenTask } from "./taskManager";
import { shortLabel } from "./taskListFormat";
import { localDayAndHour } from "./weeklyCalendars";
import { TASK_MANAGER_HAT_NAME } from "./taskManagerNames";

/**
 * The delivery count (Martin, 2026-12-09: "count what I deliver"): the tasks
 * marked Done in a month, per category, split into statics, videos and other
 * work -- ready to copy into an invoice. Read-only. On request ("what did I
 * deliver?", "delivered last month") and, on the 1st of each month from 09:00
 * local, for the month just ended, in the Tasks topic.
 *
 * "Done in the month" is a Done task last edited in that month: Notion keeps
 * no completion date of its own.
 */

export const MONTHLY_HOUR = 9;

export interface MonthWindow {
  from: string;
  to: string;
  label: string;
}

function monthLabel(year: number, month: number): string {
  return new Date(Date.UTC(year, month, 1)).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** "last month" -> the previous calendar month; otherwise this month so far. Pure. */
export function deliveryMonth(text: string, today: string): MonthWindow {
  const [y, m] = today.split("-").map(Number) as [number, number];
  if (/\blast\s+month\b/i.test(text)) {
    const year = m === 1 ? y - 1 : y;
    const month = m === 1 ? 11 : m - 2;
    const last = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
    return { from: `${year}-${String(month + 1).padStart(2, "0")}-01`, to: last, label: monthLabel(year, month) };
  }
  return { from: `${today.slice(0, 7)}-01`, to: today, label: `${monthLabel(y, m - 1)} so far` };
}

export type DeliveryKind = "static" | "video" | "other";

/** A task's kind from its split name ("META: Video — …"). Pure. */
export function deliveryKind(name: string): DeliveryKind {
  if (/(^|:\s*)Static\s+—/.test(name)) return "static";
  if (/(^|:\s*)Video\s+—/.test(name)) return "video";
  return "other";
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The summary text. Pure. */
export function deliveryText(done: (OpenTask & { category?: string })[], window: MonthWindow): string {
  if (done.length === 0) return `📦 *Delivered — ${window.label}*\n\nNothing marked Done yet.`;
  const byCategory = new Map<string, typeof done>();
  for (const task of done) {
    const key = task.category ?? "No category";
    byCategory.set(key, [...(byCategory.get(key) ?? []), task]);
  }
  const lines = [`📦 *Delivered — ${window.label}*`, `${plural(done.length, "task", "tasks")} done`];
  for (const [category, tasks] of [...byCategory.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const count = (kind: DeliveryKind) => tasks.filter((t) => deliveryKind(t.name) === kind).length;
    const parts = [count("static") ? plural(count("static"), "static", "statics") : "", count("video") ? plural(count("video"), "video", "videos") : "", count("other") ? `${count("other")} other` : ""].filter(Boolean);
    lines.push("", `*${escapeTelegramMarkdown(category)}* — ${parts.join(" · ")}`);
    for (const t of tasks) lines.push(`• ${escapeTelegramMarkdown(shortLabel(t.name))}`);
  }
  lines.push("", "(Counted from tasks marked Done, by their last edit in the month.)");
  return lines.join("\n");
}

async function doneIn(env: Env, window: MonthWindow, access: AccessContext): Promise<(OpenTask & { category?: string })[]> {
  const pages = await queryDataSource(
    env,
    env.TASKS_DATA_SOURCE_ID!,
    access,
    {
      and: [
        { property: "Status", status: { equals: "Done" } },
        { timestamp: "last_edited_time", last_edited_time: { on_or_after: `${window.from}T00:00:00Z` } },
        { timestamp: "last_edited_time", last_edited_time: { on_or_before: `${window.to}T23:59:59Z` } },
      ],
    },
    { pageSize: 100 },
  );
  return pages.map((page) => ({ ...toOpenTask(page), category: page.properties?.["Category"]?.select?.name || undefined }));
}

/** The `delivery` read Action. */
export async function deliverySummary(env: Env, text: string, now: Date = new Date()): Promise<string> {
  if (!env.TASKS_DATA_SOURCE_ID) return "The Tasks database isn't configured for this worker, so I can't count what you delivered.";
  const window = deliveryMonth(text, localDate(now, taskTimeZone(env)));
  try {
    return deliveryText(await doneIn(env, window, userLookupContext()), window);
  } catch (err) {
    console.error("Task Manager delivery: Tasks read failed", err);
    return "I couldn't read the Tasks database just now. Please try again shortly.";
  }
}

/** On the 1st of the month from 09:00 local: last month's count, in the Tasks topic, once. */
export async function maybeSendMonthlyDelivery(env: Env, now: Date = new Date()): Promise<void> {
  const chatId = env.TELEGRAM_GROUP_CHAT_ID ? Number(env.TELEGRAM_GROUP_CHAT_ID) : undefined;
  const threadId = env.TASKS_TOPIC_ID ? Number(env.TASKS_TOPIC_ID) : undefined;
  if (!env.TASKS_DATA_SOURCE_ID || chatId === undefined || threadId === undefined) return;
  const zone = taskTimeZone(env);
  const today = localDate(now, zone);
  if (!today.endsWith("-01") || localDayAndHour(now, zone).hour < MONTHLY_HOUR) return;
  const key = `task_monthly_delivery:${today}`;
  if (await kvGet(env, key)) return;
  await kvPut(env, key, now.toISOString(), { expirationTtl: 40 * 24 * 60 * 60 });
  const window = deliveryMonth("last month", today);
  let text: string;
  try {
    text = deliveryText(await doneIn(env, window, systemContext()), window);
  } catch (err) {
    console.error("Monthly delivery: Tasks could not be read", err);
    return;
  }
  await sendMessage(env, chatId, `Hat: ${TASK_MANAGER_HAT_NAME}.\n\n${text}`, undefined, threadId);
}
