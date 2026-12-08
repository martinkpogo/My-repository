import type { Env, WorkState } from "../../types";
import { createPage, getPage, queryDataSource, select, title, updatePage, type NotionPage, type NotionProperties } from "../../notion";
import { mintApprovalProofForWork, workSessionContext } from "../../access";
import { getGovernance } from "../../governance";
import { generate } from "../../ai";
import { logActivity } from "../../log";
import { sendHatMessage, type HatMessageTarget, type InlineButton } from "../../telegram";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { localDate, taskTimeZone, toOpenTask } from "./taskManager";
import { TASK_CALLBACK_PREFIX, TASK_MANAGER_DEFINITION_PAGE_ID, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import type { OperationsWorkState, PendingTask } from "./operationsState";

/**
 * Task Manager, Stage 2 (Martin, 2026-12-08): add a task and change a task,
 * each written to the Tasks database only after Martin taps ✅ on a draft card.
 *
 *  - `add_task`: the AI (`operations.task_draft`) suggests a name, due date and
 *    priority. If the AI is blocked or unavailable, fixed rules draft it
 *    instead: his own words become the name, plus any date or priority they
 *    can spot. Either way the result is only a draft.
 *  - `update_task`: fixed rules find the one open task he named and the change
 *    he asked for (done / in progress / a new due date / a priority). No AI.
 *  - ✏️ asks for the corrected wording and redrafts; ❌ writes nothing.
 *
 * Every write mints the approval proof for this Work's own Action and reads
 * the row back. Replies go to the Tasks topic the Work was started in.
 */

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const PRIORITIES = ["High", "Medium", "Low"] as const;

function operationsOf(state: WorkState): OperationsWorkState {
  state.operations ??= {};
  return state.operations;
}

function target(state: WorkState): HatMessageTarget {
  return { chatId: state.chatId, threadId: state.threadId, hat: TASK_MANAGER_HAT_NAME, workId: state.workId };
}

async function stop(env: Env, state: WorkState, message: string): Promise<WorkState> {
  state.stage = "cancelled";
  await sendHatMessage(env, target(state), message);
  return state;
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function formatDate(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** Removes a matched phrase from the text. */
function cut(text: string, match: RegExpMatchArray): string {
  return `${text.slice(0, match.index)} ${text.slice((match.index ?? 0) + match[0].length)}`;
}

function tidy(text: string): string {
  return text.replace(/\s+/g, " ").replace(/^[\s,;:.\-–—]+|[\s,;:\-–—]+$/g, "").trim();
}

const PREP = "(?:\\b(?:by|on|due|for|before|until|to)\\s+)?";

/**
 * Finds one due date in Martin's words: today, tomorrow, a weekday (the next
 * one after today), "12 Dec" / "Dec 12", or 2026-12-12. Pure.
 */
export function parseDue(text: string, today: string): { due?: string; rest: string } {
  let m = text.match(new RegExp(`${PREP}\\b(today|tonight|tomorrow)\\b`, "i"));
  if (m) return { due: m[1]!.toLowerCase() === "tomorrow" ? addDays(today, 1) : today, rest: cut(text, m) };

  m = text.match(new RegExp(`${PREP}\\b(?:(?:this|next)\\s+)?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|sday|urday|rsday)?\\b`, "i"));
  if (m) {
    const wanted = WEEKDAYS.findIndex((d) => d.startsWith(m![1]!.toLowerCase().slice(0, 3)));
    const now = new Date(`${today}T00:00:00Z`).getUTCDay();
    return { due: addDays(today, (wanted - now + 7) % 7 || 7), rest: cut(text, m) };
  }

  m = text.match(new RegExp(`${PREP}\\b(\\d{4}-\\d{2}-\\d{2})\\b`, "i"));
  if (m && isIsoDate(m[1])) return { due: m[1], rest: cut(text, m) };

  const monthWord = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
  m = text.match(new RegExp(`${PREP}\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${monthWord}`, "i"));
  let day: number | undefined;
  let month: number | undefined;
  if (m) {
    day = Number(m[1]);
    month = MONTHS.indexOf(m[2]!.toLowerCase().slice(0, 3));
  } else {
    m = text.match(new RegExp(`${PREP}\\b${monthWord}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, "i"));
    if (m) {
      month = MONTHS.indexOf(m[1]!.toLowerCase().slice(0, 3));
      day = Number(m[2]);
    }
  }
  if (m && day !== undefined && month !== undefined && month >= 0) {
    let year = Number(today.slice(0, 4));
    const candidate = (y: number) => `${y}-${String(month! + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (isIsoDate(candidate(year))) {
      if (candidate(year) < today) year += 1;
      if (isIsoDate(candidate(year))) return { due: candidate(year), rest: cut(text, m) };
    }
  }
  return { rest: text };
}

/** Finds a priority: high / medium / low (with or without "priority"), or "urgent" for High. Pure. */
export function parsePriority(text: string): { priority?: string; rest: string } {
  const m = text.match(/\b(?:(high|medium|low)(?:\s+priority)?|priority\s*:?\s*(high|medium|low)|(urgent))\b/i);
  if (!m) return { rest: text };
  const word = (m[1] ?? m[2] ?? "high").toLowerCase();
  return { priority: word.charAt(0).toUpperCase() + word.slice(1), rest: cut(text, m) };
}

/** The no-AI draft of a new task: his words are the name, plus any date or priority found. Pure. */
export function draftTaskByRules(text: string, today: string): { name: string; due?: string; priority?: string } {
  const body = text.replace(/^\s*(?:add|new task|new|todo|to-do|task)\b[\s:,\-–—]*/i, "");
  const due = parseDue(body, today);
  const priority = parsePriority(due.rest);
  return { name: tidy(priority.rest), due: due.due, priority: priority.priority };
}

interface AiTaskDraft {
  name?: unknown;
  due?: unknown;
  priority?: unknown;
}

/** Validates the AI's suggestion; anything malformed is dropped, never written. */
export function acceptAiDraft(raw: AiTaskDraft | null, today: string): { name: string; due?: string; priority?: string } | null {
  if (!raw || typeof raw.name !== "string") return null;
  const name = tidy(raw.name);
  if (name.length === 0 || name.length > 200) return null;
  const due = isIsoDate(raw.due) && raw.due >= addDays(today, -1) ? raw.due : undefined;
  const priority = PRIORITIES.find((p) => typeof raw.priority === "string" && p.toLowerCase() === raw.priority.trim().toLowerCase());
  return { name, due, priority };
}

async function draftNewTask(env: Env, text: string, today: string): Promise<{ draft: { name: string; due?: string; priority?: string }; byAi: boolean }> {
  let raw: AiTaskDraft | null = null;
  try {
    raw = await generate<AiTaskDraft>(env, {
      taskId: "operations.task_draft",
      mode: "json",
      parts: {
        persona: [
          "You turn one message from Martin into a single task for his task list.",
          `Today is ${today}.`,
          'Reply with JSON only: {"name": string, "due": "YYYY-MM-DD" or null, "priority": "High" | "Medium" | "Low" or null}.',
          "name: a short imperative task name in his own words, without the date or priority. Do not invent details he did not give.",
          "due: only if he gave a date or day; resolve weekdays to the next such day after today. priority: only if he said one.",
        ].join("\n"),
        situation: text,
      },
      light: true,
    });
  } catch (err) {
    console.error("Task Manager: AI task draft failed; drafting by rules", err);
  }
  const accepted = acceptAiDraft(raw, today);
  if (accepted) return { draft: accepted, byAi: true };
  return { draft: draftTaskByRules(text, today), byAi: false };
}

/** Status / due / priority Martin asked for, and the words left that name the task. Pure. */
export function parseTaskChange(text: string, today: string): { reference: string; changes: { status?: string; due?: string; priority?: string } } {
  let rest = text;
  const changes: { status?: string; due?: string; priority?: string } = {};
  const statusRules: [RegExp, string][] = [
    [/\b(?:as\s+)?not\s+started\b/i, "Not started"],
    [/\b(?:as\s+)?(?:in\s+progress|started)\b/i, "In progress"],
    [/\b(?:as\s+)?(?:done|complete|completed|finished)\b/i, "Done"],
    [/\b(?:as\s+)?(?:archive|archived)\b/i, "Archived"],
  ];
  for (const [rule, status] of statusRules) {
    const m = rest.match(rule);
    if (m) {
      changes.status = status;
      rest = cut(rest, m);
      break;
    }
  }
  const due = parseDue(rest, today);
  if (due.due) {
    changes.due = due.due;
    rest = due.rest;
  }
  const priority = parsePriority(rest);
  if (priority.priority) {
    changes.priority = priority.priority;
    rest = priority.rest;
  }
  rest = rest.replace(/^\s*(?:mark|move|set|update|change|make|complete|finish|done)\b/i, " ").replace(/\b(?:as|to|the|task)\s*$/i, " ");
  return { reference: tidy(rest).replace(/^["“']|["”']$/g, ""), changes };
}

/** Picks the one open task the reference names: an exact name, else the only name containing it (or contained in it). */
export function matchTask<T extends { name: string }>(tasks: T[], reference: string): { match?: T; candidates: T[] } {
  const ref = reference.toLowerCase();
  if (ref.length === 0) return { candidates: [] };
  const exact = tasks.filter((t) => t.name.toLowerCase() === ref);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  const partial = tasks.filter((t) => t.name.toLowerCase().includes(ref) || (t.name.length >= 4 && ref.includes(t.name.toLowerCase())));
  return partial.length === 1 ? { match: partial[0], candidates: partial } : { candidates: partial };
}

function cardButtons(workId: string): InlineButton[][] {
  return [
    [
      { text: "✅ Save", callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:approve` },
      { text: "✏️ Edit", callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:edit` },
      { text: "❌ Cancel", callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:reject` },
    ],
  ];
}

async function sendCard(env: Env, state: WorkState, pending: PendingTask, message: string, label: string): Promise<WorkState> {
  const buttons = cardButtons(state.workId);
  operationsOf(state).pendingTask = pending;
  state.stage = "awaiting_task_approval";
  state.pendingActionSummary = { label, message, buttons, createdAt: new Date().toISOString() };
  await sendHatMessage(env, target(state), message, buttons);
  return state;
}

async function definitionReadable(env: Env): Promise<boolean> {
  return Boolean(await getGovernance(env, TASK_MANAGER_DEFINITION_PAGE_ID, "Operations — Task Manager"));
}

const NOT_CONFIGURED = "The Tasks database isn't configured for this worker (TASKS_DATA_SOURCE_ID is missing), so nothing was drafted.";
const NO_DEFINITION = "I couldn't read the Task Manager's definition in Notion (Operations — Task Manager), so nothing was drafted. Try again shortly.";

/** add_task's entry: draft the task and send the card. Writes nothing. */
export async function handleAddTaskRequest(env: Env, state: WorkState, text: string, now: Date = new Date()): Promise<WorkState> {
  if (!env.TASKS_DATA_SOURCE_ID) return stop(env, state, NOT_CONFIGURED);
  if (!(await definitionReadable(env))) return stop(env, state, NO_DEFINITION);
  const today = localDate(now, taskTimeZone(env));
  const { draft, byAi } = await draftNewTask(env, text, today);
  if (!draft.name) {
    return stop(env, state, 'I couldn\'t find a task in that message. Try e.g. "add: send the invoice by Friday, high". Nothing was saved.');
  }
  const message = [
    "*New task — draft*",
    `Name: ${escapeTelegramMarkdown(draft.name)}`,
    `Due: ${draft.due ? formatDate(draft.due) : "none"}`,
    `Priority: ${draft.priority ?? "none"}`,
    "",
    byAi ? "Nothing is saved until you tap ✅ Save." : "Drafted without AI from your own words. Nothing is saved until you tap ✅ Save; tap ✏️ Edit to correct it.",
  ].join("\n");
  return sendCard(env, state, { kind: "create", ...draft }, message, `New task: ${draft.name}`);
}

const OPEN_FILTER = { and: ["Done", "Archived"].map((status) => ({ property: "Status", status: { does_not_equal: status } })) };

/** update_task's entry: find the one open task and the change, and send the card. Writes nothing. No AI. */
export async function handleUpdateTaskRequest(env: Env, state: WorkState, text: string, now: Date = new Date()): Promise<WorkState> {
  const dataSourceId = env.TASKS_DATA_SOURCE_ID;
  if (!dataSourceId) return stop(env, state, NOT_CONFIGURED);
  if (!(await definitionReadable(env))) return stop(env, state, NO_DEFINITION);
  const today = localDate(now, taskTimeZone(env));
  const { reference, changes } = parseTaskChange(text, today);
  if (!changes.status && !changes.due && !changes.priority) {
    return stop(env, state, 'I couldn\'t see what to change. Try "done: <task>", "move <task> to Friday" or "<task> high priority". Nothing was changed.');
  }
  let pages: NotionPage[];
  try {
    pages = await queryDataSource(env, dataSourceId, workSessionContext(state), OPEN_FILTER, { pageSize: 100 });
  } catch (err) {
    console.error("Task Manager update_task: Tasks read failed", err);
    return stop(env, state, "I couldn't read the Tasks database just now, so nothing was changed. Please try again shortly.");
  }
  const tasks = pages.map((page) => ({ page, ...toOpenTask(page) }));
  const { match, candidates } = matchTask(tasks, reference);
  if (!match) {
    if (candidates.length > 1) {
      const list = candidates.slice(0, 8).map((t) => `• ${escapeTelegramMarkdown(t.name)}`).join("\n");
      return stop(env, state, `More than one open task matches "${escapeTelegramMarkdown(reference)}":\n${list}\n\nSend it again with more of the name. Nothing was changed.`);
    }
    return stop(env, state, `I couldn't find an open task called "${escapeTelegramMarkdown(reference || "(nothing named)")}". Nothing was changed.`);
  }
  const before = { status: match.status, due: match.due, priority: match.priority };
  const lines = [`*Change task — ${escapeTelegramMarkdown(match.name)}*`];
  if (changes.status) lines.push(`Status: ${before.status || "none"} → ${changes.status}`);
  if (changes.due) lines.push(`Due: ${before.due ? formatDate(before.due) : "none"} → ${formatDate(changes.due)}`);
  if (changes.priority) lines.push(`Priority: ${before.priority ?? "none"} → ${changes.priority}`);
  lines.push("", "Nothing is changed until you tap ✅ Save.");
  return sendCard(env, state, { kind: "update", pageId: match.page.id, name: match.name, before, changes }, lines.join("\n"), `Change task: ${match.name}`);
}

/** ✏️'s reply: Martin's corrected wording, redrafted by the same Action's entry. */
export async function handleTaskEditReply(env: Env, state: WorkState, text: string): Promise<WorkState> {
  state.awaiting = undefined;
  return state.actionName === "update_task" ? handleUpdateTaskRequest(env, state, text) : handleAddTaskRequest(env, state, text);
}

function propertiesFor(pending: PendingTask): NotionProperties {
  const props: NotionProperties = {};
  if (pending.kind === "create") {
    props["Task name"] = title(pending.name);
    props["Status"] = { status: { name: "Not started" } };
    props["Source"] = select("Telegram");
    if (pending.due) props["Due"] = { date: { start: pending.due } };
    if (pending.priority) props["Priority"] = select(pending.priority);
    return props;
  }
  if (pending.changes.status) props["Status"] = { status: { name: pending.changes.status } };
  if (pending.changes.due) props["Due"] = { date: { start: pending.changes.due } };
  if (pending.changes.priority) props["Priority"] = select(pending.changes.priority);
  return props;
}

function readBackDifferences(page: NotionPage, pending: PendingTask): string[] {
  const row = toOpenTask(page);
  const want = pending.kind === "create" ? { name: pending.name, status: "Not started", due: pending.due, priority: pending.priority } : { ...pending.changes };
  const diffs: string[] = [];
  if ("name" in want && row.name !== want.name) diffs.push("Task name");
  if (want.status && row.status !== want.status) diffs.push("Status");
  if (want.due && row.due !== want.due) diffs.push("Due");
  if (want.priority && row.priority !== want.priority) diffs.push("Priority");
  return diffs;
}

/**
 * Martin's ✅ / ✏️ / ❌ on a task card -- the only code path that writes to
 * the Tasks database. The staged draft is consumed first, so a second tap is a no-op.
 */
export async function handleTaskCardTap(env: Env, state: WorkState, approved: boolean, value?: string): Promise<WorkState> {
  const pending = state.operations?.pendingTask;
  const stagedSummary = state.pendingActionSummary;
  operationsOf(state).pendingTask = undefined;
  state.pendingActionSummary = undefined;

  if (!pending) {
    await sendHatMessage(env, target(state), "There's no pending task on this card any more. Nothing was changed.");
    return state;
  }
  if (value === "edit") {
    state.awaiting = "task_edit";
    state.stage = "awaiting_task_edit";
    await sendHatMessage(
      env,
      target(state),
      pending.kind === "create"
        ? `Send the task the way you want it (name, and any date or priority), and I'll redraft it. Nothing was saved.`
        : `Send the change again the way you want it (e.g. "move ${escapeTelegramMarkdown(pending.name)} to Friday"), and I'll redraft it. Nothing was changed.`,
    );
    return state;
  }
  if (!approved) {
    state.stage = "cancelled";
    await sendHatMessage(env, target(state), pending.kind === "create" ? "Cancelled. Nothing was saved." : `Cancelled. ${escapeTelegramMarkdown(pending.name)} is unchanged.`);
    return state;
  }

  const dataSourceId = env.TASKS_DATA_SOURCE_ID ?? "";
  const restage = () => {
    operationsOf(state).pendingTask = pending;
    state.pendingActionSummary = stagedSummary;
  };
  // Task names stay in the Tasks database (they may name clients): the Activity Log gets the kind of change only.
  const label = pending.kind === "create" ? "new task" : "task change";

  if (pending.kind === "update") {
    let row;
    try {
      row = toOpenTask(await getPage(env, pending.pageId, workSessionContext(state)));
    } catch (err) {
      console.error(`Task Manager: could not re-read ${pending.pageId} before writing`, err);
      restage();
      await sendHatMessage(env, target(state), "⚠️ I couldn't re-read the task before writing, so nothing was changed. Tap ✅ Save on the card again to retry.");
      return state;
    }
    if (row.status !== pending.before.status || row.due !== pending.before.due || row.priority !== pending.before.priority) {
      state.stage = "cancelled";
      await sendHatMessage(env, target(state), `Not changed: ${escapeTelegramMarkdown(pending.name)} was edited after the card was sent. Send the change again to see the current task.`);
      return state;
    }
  }

  let pageId: string;
  try {
    const proof = mintApprovalProofForWork(state, dataSourceId);
    const props = propertiesFor(pending);
    pageId =
      pending.kind === "create"
        ? (await createPage(env, dataSourceId, props, workSessionContext(state, proof))).id
        : (await updatePage(env, pending.pageId, props, workSessionContext(state, proof)), pending.pageId);
  } catch (err) {
    console.error("Task Manager: Tasks write failed", err);
    restage();
    await logActivity(env, {
      entry: `Task not saved -- write failed: ${label}`,
      type: "Blocker",
      area: "Operations",
      decisionRationale: `Notion write to Tasks failed: ${err instanceof Error ? err.message : String(err)}`,
      outcome: "Blocked",
      workId: state.workId,
    });
    await sendHatMessage(env, target(state), "⚠️ The write to the Tasks database failed, so nothing was saved. Check Tasks in Notion, then tap ✅ Save on the card again if it isn't there.");
    return state;
  }

  let after: NotionPage | undefined;
  try {
    after = await getPage(env, pageId, workSessionContext(state));
  } catch (err) {
    console.error(`Task Manager: read-back failed for ${pageId}`, err);
  }
  const diffs = after ? readBackDifferences(after, pending) : ["the whole task (it could not be read back)"];
  state.stage = diffs.length === 0 ? "complete" : "cancelled";
  if (diffs.length > 0) {
    await logActivity(env, {
      entry: `Task write needs checking: ${label}`,
      type: "Blocker",
      area: "Operations",
      decisionRationale: `Read-back after the write did not match: ${diffs.join(", ")}.`,
      nextActions: "Martin checks the task in Notion. Do not repeat the write.",
      outcome: "Blocked",
      workId: state.workId,
    });
    await sendHatMessage(env, target(state), `⚠️ I saved it, but reading it back did not match on: ${diffs.join(", ")}. Please check the task in Notion. I won't write it again.`);
    return state;
  }
  await logActivity(env, {
    entry: pending.kind === "create" ? "Task added" : "Task changed",
    type: "Activity",
    area: "Operations",
    activity: "Approved by Martin in Telegram; written to the Tasks database and read back.",
    outcome: "Complete",
    workId: state.workId,
  });
  await sendHatMessage(env, target(state), pending.kind === "create" ? `✅ Saved: ${escapeTelegramMarkdown(pending.name)}` : `✅ Updated: ${escapeTelegramMarkdown(pending.name)}`);
  return state;
}
