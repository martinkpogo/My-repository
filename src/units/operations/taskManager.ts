import type { Env } from "../../types";
import { userLookupContext, AccessDeniedError } from "../../access";
import { queryDataSource, plainText, NotionApiError, type NotionPage } from "../../notion";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";

/**
 * Operations / Task Management / Task Manager (Martin, 2026-12-08; Hat
 * Definition: Notion "Operations — Task Manager").
 *
 * Stage 1 is read-only: `list_open` answers "what's open?" from Martin's Tasks
 * database (`TASKS_DATA_SOURCE_ID`). Nothing here writes to Notion, calls an AI
 * provider, or reads any Google file. Writing tasks (with Martin's approval) is
 * Stage 2 and is not built.
 *
 * The read runs under the `user_lookup` Access context: it answers Martin's
 * own question about ENIG's own records, and carries no Action or proof, so
 * Access lets it read and nothing else.
 */

export { TASK_MANAGER_HAT_NAME } from "./taskManagerNames";

/** Statuses that mean a task is finished (Notion task-type defaults in the Tasks database). */
const CLOSED_STATUSES = ["Done", "Archived"] as const;

export interface OpenTask {
  name: string;
  status: string;
  /** "YYYY-MM-DD", or undefined when the task has no due date. */
  due?: string;
  priority?: string;
}

/** The time zone "today" is judged in: the morning brief's, else UTC (Accra is UTC+0). */
export function taskTimeZone(env: Env): string {
  const zone = env.MORNING_BRIEF_TIMEZONE?.trim();
  if (zone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      return zone;
    } catch {
      // An invalid zone falls back to UTC rather than failing the read.
    }
  }
  return "UTC";
}

/** "YYYY-MM-DD" for `now` in `timeZone`. */
export function localDate(now: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Reads one Tasks row. Pure: the property shapes are Notion's own. */
export function toOpenTask(page: NotionPage): OpenTask {
  const props = page.properties ?? {};
  const dueStart: unknown = props["Due"]?.date?.start;
  return {
    name: plainText(props["Task name"]).trim() || "(untitled task)",
    status: props["Status"]?.status?.name ?? "",
    due: typeof dueStart === "string" && dueStart.length >= 10 ? dueStart.slice(0, 10) : undefined,
    priority: props["Priority"]?.select?.name || undefined,
  };
}

const PRIORITY_ORDER: Record<string, number> = { High: 0, Medium: 1, Low: 2 };

function compareTasks(a: OpenTask, b: OpenTask): number {
  const byDue = (a.due ?? "9999-12-31").localeCompare(b.due ?? "9999-12-31");
  if (byDue !== 0) return byDue;
  return (PRIORITY_ORDER[a.priority ?? ""] ?? 3) - (PRIORITY_ORDER[b.priority ?? ""] ?? 3);
}

function formatDue(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

function line(task: OpenTask, showDue: boolean): string {
  const bits = [escapeTelegramMarkdown(task.name)];
  if (showDue && task.due) bits.push(`due ${formatDue(task.due)}`);
  if (task.priority) bits.push(task.priority);
  if (task.status === "In progress") bits.push("in progress");
  return `• ${bits.join(" · ")}`;
}

/**
 * Groups open tasks into Overdue / Due today / Next 7 days / Later / No due
 * date, each sorted by due date then priority. Pure, so it is tested directly.
 */
export function formatOpenTasks(tasks: OpenTask[], today: string): string {
  const open = tasks.filter((t) => !(CLOSED_STATUSES as readonly string[]).includes(t.status)).sort(compareTasks);
  if (open.length === 0) return "No open tasks in the Tasks database.";
  const weekEnd = addDays(today, 7);
  const groups: { title: string; items: OpenTask[]; showDue: boolean }[] = [
    { title: "Overdue", items: open.filter((t) => t.due !== undefined && t.due < today), showDue: true },
    { title: "Due today", items: open.filter((t) => t.due === today), showDue: false },
    { title: "Next 7 days", items: open.filter((t) => t.due !== undefined && t.due > today && t.due <= weekEnd), showDue: true },
    { title: "Later", items: open.filter((t) => t.due !== undefined && t.due > weekEnd), showDue: true },
    { title: "No due date", items: open.filter((t) => t.due === undefined), showDue: false },
  ];
  const sections = groups
    .filter((g) => g.items.length > 0)
    .map((g) => `*${g.title}* (${g.items.length})\n${g.items.map((t) => line(t, g.showDue)).join("\n")}`);
  return `${open.length} open task${open.length === 1 ? "" : "s"}\n\n${sections.join("\n\n")}`;
}

/** Notion filter: every task whose Status is not a closed one. */
function openTasksFilter(): Record<string, unknown> {
  return { and: CLOSED_STATUSES.map((status) => ({ property: "Status", status: { does_not_equal: status } })) };
}

/**
 * The `list_open` read. Fails closed with a plain explanation: an unconfigured
 * Tasks source, an Access refusal, or a Notion error is reported, never
 * replaced with an empty or invented list.
 */
export async function listOpenTasks(env: Env, now: Date = new Date()): Promise<string> {
  const dataSourceId = env.TASKS_DATA_SOURCE_ID;
  if (!dataSourceId) {
    return "The Tasks database isn't configured for this worker (TASKS_DATA_SOURCE_ID is missing), so I can't read your tasks.";
  }
  let pages: NotionPage[];
  try {
    pages = await queryDataSource(env, dataSourceId, userLookupContext(), openTasksFilter(), { pageSize: 100 });
  } catch (err) {
    console.error("Task Manager list_open: Tasks read failed", err);
    if (err instanceof AccessDeniedError) {
      return "I wasn't allowed to read the Tasks database, so I can't list your tasks.";
    }
    if (err instanceof NotionApiError && (err.status === 403 || err.status === 404)) {
      return "I can't see the Tasks database. In Notion, open Tasks → ••• → Connections and add the ENIG integration, then ask again.";
    }
    return "I couldn't read the Tasks database just now, so I can't list your tasks. Please try again shortly.";
  }
  const reply = formatOpenTasks(pages.map(toOpenTask), localDate(now, taskTimeZone(env)));
  // Notion returns at most 100 rows per query; say so rather than imply the list is complete.
  return pages.length >= 100 ? `${reply}\n\n(Showing the first 100 open tasks.)` : reply;
}
