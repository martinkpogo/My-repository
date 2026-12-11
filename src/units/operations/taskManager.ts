import type { Env } from "../../types";
import { userLookupContext, AccessDeniedError } from "../../access";
import { queryDataSource, plainText, NotionApiError, type NotionPage } from "../../notion";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { generate } from "../../ai";
import { kvPut } from "../../kvStore";
import { shortLabel } from "./taskListFormat";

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
  /** The Notion page id, when the task came from Notion. */
  id?: string;
  name: string;
  status: string;
  /** "YYYY-MM-DD", or undefined when the task has no due date. */
  due?: string;
  /**
   * The Due value exactly as stored, set only when it carries a time
   * ("2026-12-11T15:30:00.000+00:00"). Date-only Dues leave it unset, so
   * every existing date-based reader, formatter and ordering is unchanged;
   * ranking that must not lose the time reads this instead of `due`
   * (Stage 2A: "preserve the full Due date-time").
   */
  dueAt?: string;
  priority?: string;
  /** The task's comments (Notes), e.g. "Posts Wed 23 Dec" on a Sunday-check task. */
  notes?: string;
  /** The task's category (e.g. "ENIG"). */
  category?: string;
  /** "YYYY-MM-DD" (UTC) of the task's last edit in Notion. */
  edited?: string;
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
  const due = typeof dueStart === "string" && dueStart.length >= 10 ? dueStart.slice(0, 10) : undefined;
  // A time-bearing Due keeps its full value alongside the date part (Stage 2A).
  const dueAt = typeof dueStart === "string" && dueStart.length > 10 ? dueStart : undefined;
  return {
    id: page.id,
    name: plainText(props["Task name"]).trim() || "(untitled task)",
    status: props["Status"]?.status?.name ?? "",
    due,
    ...(dueAt ? { dueAt } : {}),
    priority: props["Priority"]?.select?.name || undefined,
    ...(plainText(props["Notes"]).trim() ? { notes: plainText(props["Notes"]).trim() } : {}),
    ...(props["Category"]?.select?.name ? { category: props["Category"].select.name } : {}),
    ...(typeof page.last_edited_time === "string" ? { edited: page.last_edited_time.slice(0, 10) } : {}),
  };
}

/** Explicit priority rank for ordering (High first); shared with the Coach day plan. */
export const PRIORITY_ORDER: Record<string, number> = { High: 0, Medium: 1, Low: 2 };

function compareTasks(a: OpenTask, b: OpenTask): number {
  const byDue = (a.due ?? "9999-12-31").localeCompare(b.due ?? "9999-12-31");
  if (byDue !== 0) return byDue;
  return (PRIORITY_ORDER[a.priority ?? ""] ?? 3) - (PRIORITY_ORDER[b.priority ?? ""] ?? 3);
}

function formatDue(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

/** The line under a task's title: its date (when the group doesn't already say it), priority and progress. */
function details(task: OpenTask, showDue: boolean): string {
  const bits: string[] = [];
  if (showDue && task.due) bits.push(formatDue(task.due));
  if (task.priority) bits.push(task.priority);
  if (task.status === "In progress") bits.push("in progress");
  return bits.join(" · ");
}

/**
 * The open-tasks list (layout Martin chose, 2026-12-09): a coloured heading per
 * group (🔴 Overdue / 🔴 Due today / 🟡 Next 7 days / ⚪ Later / ⚪ No due
 * date), then numbered tasks -- "META · short title" on one line, its date
 * and priority indented on the next -- with a blank line between tasks.
 * Numbers run through the whole list. Each group is sorted by due date then
 * priority. Pure, so it is tested directly.
 */
export function formatOpenTasks(tasks: OpenTask[], today: string): string {
  return listOpenTasksNumbered(tasks, today).text;
}

/** The list's text and its tasks in numbered order (number n is `order[n - 1]`). Pure. */
export function listOpenTasksNumbered(tasks: OpenTask[], today: string): { text: string; order: OpenTask[] } {
  const open = tasks.filter((t) => !(CLOSED_STATUSES as readonly string[]).includes(t.status)).sort(compareTasks);
  if (open.length === 0) return { text: "No open tasks in the Tasks database.", order: [] };
  const weekEnd = addDays(today, 7);
  const groups: { title: string; items: OpenTask[]; showDue: boolean }[] = [
    { title: "🔴 Overdue", items: open.filter((t) => t.due !== undefined && t.due < today), showDue: true },
    { title: "🔴 Due today", items: open.filter((t) => t.due === today), showDue: false },
    { title: "🟡 Next 7 days", items: open.filter((t) => t.due !== undefined && t.due > today && t.due <= weekEnd), showDue: true },
    { title: "⚪ Later", items: open.filter((t) => t.due !== undefined && t.due > weekEnd), showDue: true },
    { title: "⚪ No due date", items: open.filter((t) => t.due === undefined), showDue: false },
  ];
  let n = 0;
  const order: OpenTask[] = [];
  const sections = groups
    .filter((g) => g.items.length > 0)
    .map((g) => {
      const items = g.items.map((t) => {
        n += 1;
        order.push(t);
        const under = details(t, g.showDue);
        return `${n}. ${escapeTelegramMarkdown(shortLabel(t.name))}${under ? `\n   ${under}` : ""}`;
      });
      return `${g.title}\n\n${items.join("\n\n")}`;
    });
  return { text: `📋 ${open.length} open task${open.length === 1 ? "" : "s"}\n\n${sections.join("\n\n")}`, order };
}

/** KV key for the numbers of the last open-tasks list shown (Martin's single Tasks topic). */
export const LIST_NUMBERS_KEY = "task_list_numbers";

/** The task each number in the last list stood for, so "done 2" means what Martin saw. */
export interface ListedTask {
  n: number;
  id: string;
  name: string;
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
  const { text: reply, order } = listOpenTasksNumbered(pages.map(toOpenTask), localDate(now, taskTimeZone(env)));
  // Remember what each number stood for (a week), for "done 2" / "move 3 to Monday".
  const numbers: ListedTask[] = order.flatMap((t, i) => (t.id ? [{ n: i + 1, id: t.id, name: t.name }] : []));
  await kvPut(env, LIST_NUMBERS_KEY, JSON.stringify(numbers), { expirationTtl: 7 * 24 * 60 * 60 }).catch((err) =>
    console.error("Task Manager list_open: could not remember the list numbers", err),
  );
  // Notion returns at most 100 rows per query; say so rather than imply the list is complete.
  return pages.length >= 100 ? `${reply}\n\n(Showing the first 100 open tasks.)` : reply;
}

// --- prioritise and the morning brief (Stage 4, Martin 2026-12-09) -----------

/** An open task with what ranking needs: its row is read, never written. */
async function readOpenTasks(env: Env): Promise<{ ok: true; tasks: OpenTask[] } | { ok: false; reply: string }> {
  const dataSourceId = env.TASKS_DATA_SOURCE_ID;
  if (!dataSourceId) {
    return { ok: false, reply: "The Tasks database isn't configured for this worker (TASKS_DATA_SOURCE_ID is missing), so I can't read your tasks." };
  }
  try {
    const pages = await queryDataSource(env, dataSourceId, userLookupContext(), openTasksFilter(), { pageSize: 100 });
    return { ok: true, tasks: pages.map(toOpenTask).filter((t) => !(CLOSED_STATUSES as readonly string[]).includes(t.status)) };
  } catch (err) {
    console.error("Task Manager: Tasks read failed", err);
    if (err instanceof NotionApiError && (err.status === 403 || err.status === 404)) {
      return { ok: false, reply: "I can't see the Tasks database. In Notion, open Tasks → ••• → Connections and add the ENIG integration, then ask again." };
    }
    return { ok: false, reply: "I couldn't read the Tasks database just now. Please try again shortly." };
  }
}

/**
 * The fixed-rule order: overdue (oldest first), due today, then by due date,
 * then priority; tasks with no date last, by priority. In progress before not
 * started when otherwise equal. Pure.
 */
export function rankByRules(tasks: OpenTask[], today: string): OpenTask[] {
  const bucket = (t: OpenTask) => (t.due === undefined ? 3 : t.due < today ? 0 : t.due === today ? 1 : 2);
  return [...tasks].sort(
    (a, b) =>
      bucket(a) - bucket(b) ||
      (a.due ?? "").localeCompare(b.due ?? "") ||
      (PRIORITY_ORDER[a.priority ?? ""] ?? 3) - (PRIORITY_ORDER[b.priority ?? ""] ?? 3) ||
      Number(b.status === "In progress") - Number(a.status === "In progress"),
  );
}

/** A one-line reason from the task's own date and priority. Pure. */
export function ruleReason(task: OpenTask, today: string): string {
  const bits: string[] = [];
  if (task.due && task.due < today) bits.push(`overdue since ${formatDue(task.due)}`);
  else if (task.due === today) bits.push("due today");
  else if (task.due) bits.push(`due ${formatDue(task.due)}`);
  else bits.push("no due date");
  if (task.priority) bits.push(`${task.priority} priority`);
  if (task.status === "In progress") bits.push("in progress");
  return bits.join(", ");
}

interface AiOrder {
  order?: unknown;
}

/**
 * Validates the AI's ranking of the numbered tasks: every entry must name a
 * real task once; a reason is kept only when it is short text. Anything else
 * means the AI's order is not used at all. Pure.
 */
export function acceptAiOrder(raw: AiOrder | null, count: number): { index: number; reason?: string }[] | null {
  if (!raw || !Array.isArray(raw.order) || raw.order.length === 0) return null;
  const seen = new Set<number>();
  const out: { index: number; reason?: string }[] = [];
  for (const item of raw.order as unknown[]) {
    const n = Number((item as { n?: unknown })?.n);
    if (!Number.isInteger(n) || n < 1 || n > count || seen.has(n)) return null;
    seen.add(n);
    const reason = (item as { reason?: unknown }).reason;
    out.push({ index: n - 1, reason: typeof reason === "string" && reason.trim() && reason.length <= 160 ? reason.trim() : undefined });
  }
  return out;
}

/** How many tasks "what should I do first?" lists. */
export const PRIORITISE_SHOWN = 10;

/**
 * The `prioritise` read: the AI (`operations.task_prioritise`) orders the
 * open tasks with a short reason each; if it is blocked or its answer is not
 * a clean ordering of the real tasks, fixed rules order them. Read-only:
 * nothing is changed in Notion.
 */
export async function prioritiseTasks(env: Env, now: Date = new Date()): Promise<string> {
  const read = await readOpenTasks(env);
  if (!read.ok) return read.reply;
  const today = localDate(now, taskTimeZone(env));
  if (read.tasks.length === 0) return "No open tasks in the Tasks database, so there's nothing to put in order.";
  // The AI sees the rule order, so a short answer still starts from a sensible list.
  const byRules = rankByRules(read.tasks, today);
  const candidates = byRules.slice(0, 40);
  let raw: AiOrder | null = null;
  try {
    raw = await generate<AiOrder>(env, {
      taskId: "operations.task_prioritise",
      mode: "json",
      parts: {
        persona: [
          "You help Martin decide what to work on first from his open tasks.",
          `Today is ${today}. Overdue and due-today tasks usually come first; weigh priority and how soon each is due.`,
          `Reply with JSON only: {"order": [{"n": number, "reason": string}]} listing the ${Math.min(PRIORITISE_SHOWN, candidates.length)} tasks he should do first, best first, each n once. reason: under 12 words, from the task's own date, priority and status. Do not invent facts.`,
        ].join("\n"),
        situation: candidates
          .map((t, i) => `${i + 1}. ${t.name} | due: ${t.due ?? "none"} | priority: ${t.priority ?? "none"} | status: ${t.status || "Not started"}`)
          .join("\n"),
      },
      light: true,
    });
  } catch (err) {
    console.error("Task Manager prioritise: AI failed; ordering by rules", err);
  }
  const aiOrder = acceptAiOrder(raw, candidates.length);
  const ranked = aiOrder
    ? aiOrder.slice(0, PRIORITISE_SHOWN).map(({ index, reason }) => ({ task: candidates[index]!, reason: reason ?? ruleReason(candidates[index]!, today) }))
    : byRules.slice(0, PRIORITISE_SHOWN).map((task) => ({ task, reason: ruleReason(task, today) }));
  const lines = ranked.map(({ task, reason }, i) => `${i + 1}. ${escapeTelegramMarkdown(task.name)} — ${escapeTelegramMarkdown(reason)}`);
  const more = read.tasks.length > ranked.length ? `\n\n(${read.tasks.length - ranked.length} more open; send "list" for all.)` : "";
  const how = aiOrder ? "" : "\n\n(Ordered by date and priority: the AI wasn't available.)";
  return `*What to do first* (${read.tasks.length} open)\n\n${lines.join("\n")}${more}${how}`;
}

/**
 * The morning brief's task section (Martin, 2026-12-09): overdue, due today
 * and the top 3 by the fixed rules -- no AI call, so the brief never depends
 * on a second provider answer. Undefined when there is nothing to say or the
 * Tasks database can't be read (the brief then goes out without it).
 */
export async function morningTaskSection(env: Env, now: Date = new Date()): Promise<string | undefined> {
  if (!env.TASKS_DATA_SOURCE_ID) return undefined;
  const read = await readOpenTasks(env);
  if (!read.ok) return undefined;
  if (read.tasks.length === 0) return undefined;
  const today = localDate(now, taskTimeZone(env));
  const overdue = read.tasks.filter((t) => t.due !== undefined && t.due < today);
  const dueToday = read.tasks.filter((t) => t.due === today);
  const top = rankByRules(read.tasks, today).slice(0, 3);
  const names = (list: OpenTask[]) => list.slice(0, 5).map((t) => escapeTelegramMarkdown(t.name)).join("; ") + (list.length > 5 ? `; +${list.length - 5} more` : "");
  const lines = [`📋 *Tasks* (${read.tasks.length} open)`];
  if (overdue.length) lines.push(`Overdue (${overdue.length}): ${names(overdue)}`);
  if (dueToday.length) lines.push(`Due today (${dueToday.length}): ${names(dueToday)}`);
  lines.push("Top 3:", ...top.map((t, i) => `${i + 1}. ${escapeTelegramMarkdown(t.name)} — ${escapeTelegramMarkdown(ruleReason(t, today))}`));
  return lines.join("\n");
}
