import type { Env, WorkState } from "../../types";
import { createPage, getPage, plainText, queryDataSource, richText, select, title, updatePage, type NotionPage, type NotionProperties } from "../../notion";
import { mintApprovalProofForWork, workSessionContext } from "../../access";
import { getGovernance } from "../../governance";
import { generate } from "../../ai";
import { logActivity } from "../../log";
import { sendHatMessage, type HatMessageTarget, type InlineButton } from "../../telegram";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { LIST_NUMBERS_KEY, localDate, taskTimeZone, toOpenTask, type ListedTask } from "./taskManager";
import { kvGet } from "../../kvStore";
import { TASK_CALLBACK_PREFIX, TASK_MANAGER_DEFINITION_PAGE_ID, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import type { FormatQuestions, NudgeAct, NudgeItem, OperationsWorkState, PendingTask, TaskDraft, TaskField, TaskImportQueue } from "./operationsState";
import { classifyOutboundText } from "../../ai/outboundGate";
import { resolveAddressee } from "../../workspaceRouter";
import { destinationsFrom, suggestDestinations, type Destination } from "./handOffRoute";
import { classifyFormat, countLine, expandFormats, groupedPostLines, shortLabel, withoutExisting } from "./taskListFormat";

/**
 * Task Manager, Stage 2 (Martin, 2026-12-08): add a task and change a task,
 * each written to the Tasks database only after Martin taps ✅ on a draft card.
 *
 *  - `add_task` is a short guided conversation (Martin, 2026-12-08): whatever
 *    his first message already says is kept, and the Task Manager then asks,
 *    one at a time with tap buttons, for the name (if missing), due date,
 *    priority, category and comments, before showing the final draft. Text in
 *    quotes is taken as the exact name. Otherwise the AI
 *    (`operations.task_draft`) reads the first message; if it is blocked or
 *    unavailable, fixed rules do. Either way the result is only a draft.
 *  - `update_task`: fixed rules find the one open task he named and the change
 *    he asked for (done / in progress / a new due date / a priority). No AI.
 *  - ✏️ on a new task's draft asks which detail to change; on a change it
 *    asks for the corrected wording. ❌ writes nothing.
 *
 * Every write mints the approval proof for this Work's own Action and reads
 * the row back. Replies go to the Tasks topic the Work was started in.
 */

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const PRIORITIES = ["High", "Medium", "Low"] as const;
/** The Tasks database's Category options (Martin, 2026-12-08). */
export const TASK_CATEGORIES = ["Africon", "ENIG", "Admin & follow-up", "Personal"] as const;
/** The order the guided add asks in. */
const FIELD_ORDER: TaskField[] = ["name", "due", "priority", "category", "notes"];
const COMMAND_WORD = /^\s*(?:add|new task|new|todo|to-do|task)\b[\s:,\-–—]*/i;
const SKIP_WORDS = /^\s*(?:skip|none|no|nope|n\/a|-|no date|nothing)\s*[.!]*\s*$/i;

function operationsOf(state: WorkState): OperationsWorkState {
  state.operations ??= {};
  return state.operations;
}

/**
 * Sends the next step's message, with any notice waiting to go with it (e.g.
 * "✅ Saved: …" and "Task 3 of 24: …" during an import) folded into the same
 * message, so each tap costs one Telegram message (Martin, 2026-12-08: a
 * 24-task import hit Telegram's per-group rate limit and a question was lost).
 * A refused send is retried after a pause rather than leaving Martin with no
 * buttons to carry on.
 */
async function say(env: Env, state: WorkState, text: string, buttons?: InlineButton[][]): Promise<void> {
  const ops = operationsOf(state);
  const full = ops.notice ? `${ops.notice}\n\n${text}` : text;
  ops.notice = undefined;
  for (const pause of SEND_RETRY_PAUSES_MS) {
    if (pause > 0) await sleep(pause);
    if ((await sendHatMessage(env, target(state), full, buttons)) !== undefined) return;
  }
  console.error(`Task Manager: a message could not be delivered after ${SEND_RETRY_PAUSES_MS.length} tries (work ${state.workId})`);
}

/** Notes a line to go out with the next message instead of on its own. */
function note(state: WorkState, line: string): void {
  const ops = operationsOf(state);
  ops.notice = ops.notice ? `${ops.notice}\n${line}` : line;
}

/** Pauses before each send attempt: at once, then after Telegram has had time to lift a rate limit. */
export let SEND_RETRY_PAUSES_MS = [0, 3_000, 12_000];
/** Test seam: lets tests run without real pauses. */
export function setSendRetryPausesForTest(pauses: number[]): void {
  SEND_RETRY_PAUSES_MS = pauses;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

/** Text Martin put in quotes ("…", “…”, ‘…’ or '…'): the exact task name. Pure. */
export function extractQuoted(text: string): { quoted?: string; rest: string } {
  const m = text.match(/["“”]([^"“”]+)["“”]|(?:^|(?<=\s))[‘']([^‘’']+)[’'](?=$|[\s,.;:!?])/);
  if (!m) return { rest: text };
  const quoted = tidy(m[1] ?? m[2] ?? "");
  return quoted ? { quoted, rest: cut(text, m) } : { rest: text };
}

/** A category Martin named, matched loosely ("client", "admin", "follow up", "africon"...). Pure. */
export function parseCategory(text: string): { category?: string; rest: string } {
  const rules: [RegExp, string][] = [
    [/\bafricon\b/i, "Africon"],
    [/\b(?:admin(?:\s*(?:&|and|\/)\s*follow[\s-]?up)?|follow[\s-]?up)\b/i, "Admin & follow-up"],
    [/\bpersonal\b/i, "Personal"],
    // ENIG is all of Martin's business work, the Yedent/ReadyTOM subcontract included (Martin, 2026-12-10).
    [/\b(?:enig|freelance|client(?:\s+work)?)\b/i, "ENIG"],
  ];
  for (const [rule, category] of rules) {
    const m = text.match(rule);
    if (m) return { category, rest: cut(text, m) };
  }
  return { rest: text };
}

/** The no-AI draft of a new task: his words (or his quoted words) are the name, plus any date, priority or category found. Pure. */
export function draftTaskByRules(text: string, today: string): TaskDraft {
  const body = text.replace(COMMAND_WORD, "");
  const quoted = extractQuoted(body);
  const due = parseDue(quoted.rest, today);
  const priority = parsePriority(due.rest);
  // A category is only taken from outside the name: from the rest when the name is quoted, never guessed from the name itself.
  const category = quoted.quoted ? parseCategory(priority.rest) : { category: undefined, rest: priority.rest };
  const name = quoted.quoted ?? tidy(priority.rest);
  return { name: name || undefined, due: due.due, priority: priority.priority, category: category.category };
}

interface AiTaskDraft {
  name?: unknown;
  due?: unknown;
  priority?: unknown;
  category?: unknown;
}

/** Validates the AI's suggestion; anything malformed is dropped, never written. */
export function acceptAiDraft(raw: AiTaskDraft | null, today: string): TaskDraft | null {
  if (!raw || typeof raw.name !== "string") return null;
  const name = tidy(raw.name.replace(COMMAND_WORD, ""));
  if (name.length === 0 || name.length > 200) return null;
  const due = isIsoDate(raw.due) && raw.due >= addDays(today, -1) ? raw.due : undefined;
  const priority = PRIORITIES.find((p) => typeof raw.priority === "string" && p.toLowerCase() === raw.priority.trim().toLowerCase());
  const category = TASK_CATEGORIES.find((c) => typeof raw.category === "string" && c.toLowerCase() === raw.category.trim().toLowerCase());
  return { name, due, priority, category };
}

/** The first message's draft: quoted name and rules when he quoted one, else the AI, else rules. */
async function draftNewTask(env: Env, text: string, today: string): Promise<TaskDraft> {
  const byRules = draftTaskByRules(text, today);
  if (extractQuoted(text).quoted) return byRules;
  if (!text.replace(COMMAND_WORD, "").trim()) return {};
  let raw: AiTaskDraft | null = null;
  try {
    raw = await generate<AiTaskDraft>(env, {
      taskId: "operations.task_draft",
      mode: "json",
      parts: {
        persona: [
          "You turn one message from Martin into a single task for his task list.",
          `Today is ${today}.`,
          `Reply with JSON only: {"name": string, "due": "YYYY-MM-DD" or null, "priority": "High" | "Medium" | "Low" or null, "category": ${TASK_CATEGORIES.map((c) => `"${c}"`).join(" | ")} or null}.`,
          'name: a short imperative task name in his own words, without the date, priority or category, and without a leading "add". Do not invent details he did not give.',
          "due: only if he gave a date or day; resolve weekdays to the next such day after today. priority and category: only if he said one.",
        ].join("\n"),
        situation: text,
      },
      light: true,
    });
  } catch (err) {
    console.error("Task Manager: AI task draft failed; drafting by rules", err);
  }
  return acceptAiDraft(raw, today) ?? byRules;
}

/** Status / due / priority Martin asked for, and the words left that name the task. Pure. */
export function parseTaskChange(text: string, today: string): { reference: string; changes: { status?: string; due?: string; priority?: string } } {
  const quoted = extractQuoted(text);
  let rest = quoted.rest;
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
  return { reference: quoted.quoted ?? tidy(rest), changes };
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

function cardButtons(workId: string, importing = false, saveAllCount = 0): InlineButton[][] {
  const rows: InlineButton[][] = [
    [
      { text: "✅ Save", callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:approve` },
      { text: "✏️ Edit", callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:edit` },
      { text: importing ? "❌ Skip" : "❌ Cancel", callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:reject` },
    ],
  ];
  if (saveAllCount > 0) rows.push([{ text: `⏩ Save all remaining (${saveAllCount})`, callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:saveall` }]);
  return rows;
}

/** Details that, once answered "for all", leave nothing to ask about the remaining tasks except a missing date. */
const BULK_FIELDS: TaskField[] = ["priority", "category", "notes"];

/**
 * How many tasks "Save all remaining" would save from this card (this one and
 * every one after it), or 0 when it isn't offered: only during an import, with
 * tasks still to come, once priority, category and comments are all set for all.
 */
function saveAllCount(state: WorkState): number {
  const queue = state.operations?.importQueue;
  if (!queue || queue.remaining.length === 0) return 0;
  return BULK_FIELDS.every((field) => queue.sameForAll.fields.includes(field)) ? queue.remaining.length + 1 : 0;
}

async function sendCard(env: Env, state: WorkState, pending: PendingTask, message: string, label: string): Promise<WorkState> {
  const buttons = cardButtons(state.workId, Boolean(state.operations?.importQueue), pending.kind === "create" ? saveAllCount(state) : 0);
  operationsOf(state).pendingTask = pending;
  state.stage = "awaiting_task_approval";
  state.pendingActionSummary = { label, message, buttons, createdAt: new Date().toISOString() };
  await say(env, state, message, buttons);
  return state;
}

async function definitionReadable(env: Env): Promise<boolean> {
  return Boolean(await getGovernance(env, TASK_MANAGER_DEFINITION_PAGE_ID, "Operations — Task Manager"));
}

const NOT_CONFIGURED = "The Tasks database isn't configured for this worker (TASKS_DATA_SOURCE_ID is missing), so nothing was drafted.";
const NO_DEFINITION = "I couldn't read the Task Manager's definition in Notion (Operations — Task Manager), so nothing was drafted. Try again shortly.";

/** add_task's entry: keep what the first message says, then ask for the rest one at a time. Writes nothing. */
export async function handleAddTaskRequest(env: Env, state: WorkState, text: string, now: Date = new Date()): Promise<WorkState> {
  if (!env.TASKS_DATA_SOURCE_ID) return stop(env, state, NOT_CONFIGURED);
  if (!(await definitionReadable(env))) return stop(env, state, NO_DEFINITION);
  const today = localDate(now, taskTimeZone(env));
  const draft = await draftNewTask(env, text, today);
  // A detail his first message already gave is settled: it is not asked again.
  const asked = FIELD_ORDER.filter((field) => draft[field] !== undefined);
  operationsOf(state).guide = { draft, asked };
  return askNext(env, state, now);
}

function cancelRow(workId: string): InlineButton[] {
  return [{ text: "❌ Cancel", callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:cancel` }];
}

/**
 * One question and its buttons. With `forAll` (an import with tasks still to
 * come) each question also offers "All: …" buttons that answer it for this
 * task and every remaining one (Martin, 2026-12-08).
 */
function questionFor(field: TaskField, workId: string, forAll = false): { text: string; buttons: InlineButton[][] } {
  const b = (text: string, value: string): InlineButton => ({ text, callback_data: `${TASK_CALLBACK_PREFIX}:${workId}:${value}` });
  const one = questionForOne(field, workId, b);
  if (!forAll) return one;
  const all: Record<TaskField, InlineButton[][]> = {
    name: [],
    due: [[b("No date for all", "due_none_all")]],
    priority: [[b("All: High", "pri_High_all"), b("All: Medium", "pri_Medium_all"), b("All: Low", "pri_Low_all")], [b("Skip for all", "pri_skip_all")]],
    category: [
      [b("All: Africon", "cat_0_all"), b("All: ENIG", "cat_1_all")],
      [b("All: Admin & follow-up", "cat_2_all"), b("All: Personal", "cat_3_all")],
      [b("Skip for all", "cat_skip_all")],
    ],
    notes: [[b("Skip for all", "notes_skip_all")]],
  };
  // The extra rows go just above Cancel, which stays last.
  return { text: one.text, buttons: [...one.buttons.slice(0, -1), ...all[field], ...one.buttons.slice(-1)] };
}

function questionForOne(field: TaskField, workId: string, b: (text: string, value: string) => InlineButton): { text: string; buttons: InlineButton[][] } {
  switch (field) {
    case "name":
      return { text: "What's the task?", buttons: [cancelRow(workId)] };
    case "due":
      return {
        text: 'When is it due? Tap one, or type a date (e.g. "Friday", "12 Dec").',
        buttons: [[b("Today", "due_today"), b("Tomorrow", "due_tomorrow"), b("In a week", "due_week")], [b("No date", "due_none")], cancelRow(workId)],
      };
    case "priority":
      return { text: "What priority?", buttons: [[b("High", "pri_High"), b("Medium", "pri_Medium"), b("Low", "pri_Low")], [b("Skip", "pri_skip")], cancelRow(workId)] };
    case "category":
      return {
        text: "Which category?",
        buttons: [
          [b("Africon", "cat_0"), b("ENIG", "cat_1")],
          [b("Admin & follow-up", "cat_2"), b("Personal", "cat_3")],
          [b("Skip", "cat_skip")],
          cancelRow(workId),
        ],
      };
    case "notes":
      return { text: "Any comments? Type them, or tap Skip.", buttons: [[b("Skip", "notes_skip")], cancelRow(workId)] };
  }
}

/** Asks the next unsettled detail, or shows the final draft when none is left. */
async function askNext(env: Env, state: WorkState, now: Date = new Date()): Promise<WorkState> {
  const guide = operationsOf(state).guide!;
  const next = guide.draft.name === undefined ? "name" : FIELD_ORDER.find((field) => !guide.asked.includes(field));
  if (!next) return sendFinalCard(env, state, now);
  return ask(env, state, next);
}

async function ask(env: Env, state: WorkState, field: TaskField, prefix = ""): Promise<WorkState> {
  const guide = operationsOf(state).guide!;
  guide.current = field;
  state.awaiting = "task_field";
  state.stage = "awaiting_task_detail";
  const queue = state.operations?.importQueue;
  const question = questionFor(field, state.workId, Boolean(queue && queue.remaining.length > 0));
  await say(env, state, `${prefix}${question.text}`, question.buttons);
  return state;
}

async function sendFinalCard(env: Env, state: WorkState, _now: Date): Promise<WorkState> {
  const guide = operationsOf(state).guide!;
  const draft = guide.draft;
  guide.current = undefined;
  guide.returnToCard = false;
  state.awaiting = undefined;
  const name = draft.name!;
  const message = [
    "*New task — draft*",
    `Name: ${escapeTelegramMarkdown(name)}`,
    `Due: ${draft.due ? formatDate(draft.due) : "none"}`,
    `Priority: ${draft.priority ?? "none"}`,
    `Category: ${draft.category ? escapeTelegramMarkdown(draft.category) : "none"}`,
    `Comments: ${draft.notes ? escapeTelegramMarkdown(draft.notes) : "none"}`,
    "",
    "Nothing is saved until you tap ✅ Save. Tap ✏️ Edit to change a detail.",
  ].join("\n");
  return sendCard(env, state, { kind: "create", ...draft, name }, message, `New task: ${name}`);
}

/** Martin's typed answer to the current question. An answer that can't be read is asked again; nothing advances on a guess. */
export async function handleTaskFieldReply(env: Env, state: WorkState, text: string, now: Date = new Date()): Promise<WorkState> {
  const guide = state.operations?.guide;
  const field = guide?.current;
  if (!guide || !field) {
    state.awaiting = undefined;
    await sendHatMessage(env, target(state), "I'm not waiting for a task detail any more. Start again with \"add …\".");
    return state;
  }
  if (/^\s*(?:cancel|stop|quit)\s*[.!]*\s*$/i.test(text)) return handleGuideTap(env, state, "cancel", now);
  // "resend" (or "?") repeats the waiting question, e.g. when Telegram dropped it.
  if (/^\s*(?:resend|again|\?)\s*$/i.test(text)) return ask(env, state, field);
  const today = localDate(now, taskTimeZone(env));
  const skip = SKIP_WORDS.test(text);
  switch (field) {
    case "name": {
      const name = extractQuoted(text).quoted ?? tidy(text.replace(COMMAND_WORD, ""));
      if (!name) return ask(env, state, field, "I didn't catch a name. ");
      guide.draft.name = name.slice(0, 200);
      break;
    }
    case "due": {
      if (skip) {
        guide.draft.due = undefined;
        break;
      }
      const due = parseDue(text, today).due;
      if (!due) return ask(env, state, field, "I didn't catch a date. ");
      guide.draft.due = due;
      break;
    }
    case "priority": {
      if (skip) {
        guide.draft.priority = undefined;
        break;
      }
      const priority = parsePriority(text).priority;
      if (!priority) return ask(env, state, field, "I didn't catch that. ");
      guide.draft.priority = priority;
      break;
    }
    case "category": {
      if (skip) {
        guide.draft.category = undefined;
        break;
      }
      const category = parseCategory(text).category;
      if (!category) return ask(env, state, field, "That isn't one of the categories. ");
      guide.draft.category = category;
      break;
    }
    case "notes":
      guide.draft.notes = skip ? undefined : text.trim().slice(0, 2000) || undefined;
      break;
  }
  return settled(env, state, field, now);
}

/** Records a detail as answered and moves on: back to the draft after an edit, else to the next question. */
async function settled(env: Env, state: WorkState, field: TaskField, now: Date): Promise<WorkState> {
  const guide = operationsOf(state).guide!;
  if (!guide.asked.includes(field)) guide.asked.push(field);
  guide.current = undefined;
  return guide.returnToCard ? sendFinalCard(env, state, now) : askNext(env, state, now);
}

/** A tap on a question's button (due_/pri_/cat_/notes_), the ✏️ menu (ed_) or ❌ on a question. */
async function handleGuideTap(env: Env, state: WorkState, value: string, now: Date): Promise<WorkState> {
  const guide = operationsOf(state).guide;
  if (!guide) {
    await sendHatMessage(env, target(state), "This question has already been answered. Nothing was changed.");
    return state;
  }
  if (value === "cancel") {
    const queue = operationsOf(state).importQueue;
    operationsOf(state).guide = undefined;
    operationsOf(state).importQueue = undefined;
    operationsOf(state).pendingTask = undefined;
    state.pendingActionSummary = undefined;
    state.awaiting = undefined;
    state.stage = "cancelled";
    operationsOf(state).notice = undefined;
    await say(env, state, queue ? `Stopped. ${savedLine(queue)} The rest were not added.` : "Cancelled. Nothing was saved.");
    return state;
  }
  if (value.startsWith("ed_")) {
    const field = value.slice(3) as TaskField;
    if (!FIELD_ORDER.includes(field) || operationsOf(state).pendingTask || guide.current) {
      await sendHatMessage(env, target(state), "That edit button is out of date. Nothing was changed.");
      return state;
    }
    guide.returnToCard = true;
    return ask(env, state, field);
  }
  const forAll = value.endsWith("_all");
  const body = forAll ? value.slice(0, -4) : value;
  const [kind, choice] = [body.slice(0, body.indexOf("_")), body.slice(body.indexOf("_") + 1)];
  const field: TaskField | undefined = ({ due: "due", pri: "priority", cat: "category", notes: "notes" } as const)[kind as "due"];
  if (!field || guide.current !== field) {
    await sendHatMessage(env, target(state), "That question has already been answered. Nothing was changed.");
    return state;
  }
  const today = localDate(now, taskTimeZone(env));
  if (field === "due") {
    const dates: Record<string, string | undefined> = { today, tomorrow: addDays(today, 1), week: addDays(today, 7), none: undefined };
    if (!(choice in dates)) return state;
    guide.draft.due = dates[choice];
  } else if (field === "priority") {
    guide.draft.priority = PRIORITIES.find((p) => p === choice);
  } else if (field === "category") {
    guide.draft.category = choice === "skip" ? undefined : TASK_CATEGORIES[Number(choice)];
  } else {
    guide.draft.notes = undefined;
  }
  const queue = operationsOf(state).importQueue;
  if (forAll && queue) {
    if (!queue.sameForAll.fields.includes(field)) queue.sameForAll.fields.push(field);
    queue.sameForAll.values[field] = guide.draft[field] as never;
  }
  state.awaiting = undefined;
  return settled(env, state, field, now);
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
    return stop(env, state, 'I couldn\'t see what to change. Try "done 2", "done: <task>", "move <task> to Friday" or "<task> high priority". Nothing was changed.');
  }
  // "done 2", "done 1 3 4", "move 3 to Monday": numbers from the last list shown (Martin, 2026-12-09).
  const numbers = listNumbersIn(reference);
  if (numbers) return changeByNumbers(env, state, numbers, changes);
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

/** The list numbers a change names ("2", "1 3 4", "1, 3 and 4"), or undefined when it names a task by words. Pure. */
export function listNumbersIn(reference: string): number[] | undefined {
  if (!/^\s*#?\d{1,3}(?:\s*(?:,|and|&|\s)\s*#?\d{1,3})*\s*$/i.test(reference)) return undefined;
  return [...new Set((reference.match(/\d{1,3}/g) ?? []).map(Number))];
}

async function changeByNumbers(env: Env, state: WorkState, numbers: number[], changes: { status?: string; due?: string; priority?: string }): Promise<WorkState> {
  let listed: ListedTask[] = [];
  try {
    listed = JSON.parse((await kvGet(env, LIST_NUMBERS_KEY)) ?? "[]") as ListedTask[];
  } catch {
    listed = [];
  }
  if (listed.length === 0) return stop(env, state, 'Send "list" first, so the numbers match what you see. Nothing was changed.');
  const missing = numbers.filter((n) => !listed.some((t) => t.n === n));
  if (missing.length) {
    return stop(env, state, `There's no task ${missing.join(", ")} in your last list (it has ${listed.length}). Send "list" to see the current numbers. Nothing was changed.`);
  }
  const items: NonNullable<OperationsWorkState["pendingMany"]>["items"] = [];
  const closed: string[] = [];
  for (const n of numbers) {
    const entry = listed.find((t) => t.n === n)!;
    let row: ReturnType<typeof toOpenTask>;
    try {
      row = toOpenTask(await getPage(env, entry.id, workSessionContext(state)));
    } catch (err) {
      console.error(`Task Manager: could not read task ${entry.id}`, err);
      return stop(env, state, "I couldn't read those tasks just now, so nothing was changed. Please try again shortly.");
    }
    if (row.status === "Done" || row.status === "Archived") {
      closed.push(`${n}. ${escapeTelegramMarkdown(row.name)} (already ${row.status.toLowerCase()})`);
      continue;
    }
    items.push({ n, pageId: entry.id, name: row.name, before: { status: row.status, due: row.due, priority: row.priority } });
  }
  if (items.length === 0) return stop(env, state, `Nothing to change:\n${closed.join("\n")}`);
  const what = [
    changes.status ? `Status → ${changes.status}` : null,
    changes.due ? `Due → ${formatDate(changes.due)}` : null,
    changes.priority ? `Priority → ${changes.priority}` : null,
  ].filter(Boolean);
  if (items.length === 1) {
    // One task: the ordinary single-task card.
    const [only] = items;
    const lines = [`*Change task — ${escapeTelegramMarkdown(only!.name)}*`];
    if (changes.status) lines.push(`Status: ${only!.before.status || "none"} → ${changes.status}`);
    if (changes.due) lines.push(`Due: ${only!.before.due ? formatDate(only!.before.due) : "none"} → ${formatDate(changes.due)}`);
    if (changes.priority) lines.push(`Priority: ${only!.before.priority ?? "none"} → ${changes.priority}`);
    if (closed.length) lines.push("", `Left out: ${closed.join("; ")}`);
    lines.push("", "Nothing is changed until you tap ✅ Save.");
    return sendCard(env, state, { kind: "update", pageId: only!.pageId, name: only!.name, before: only!.before, changes }, lines.join("\n"), `Change task: ${only!.name}`);
  }
  const message = [
    `*Change ${items.length} tasks — ${what.join(", ")}*`,
    "",
    ...items.map((i) => `${i.n}. ${escapeTelegramMarkdown(shortLabel(i.name))}`),
    ...(closed.length ? ["", `Left out: ${closed.join("; ")}`] : []),
    "",
    "Nothing is changed until you tap ✅ Save.",
  ].join("\n");
  return sendManyCard(env, state, items, changes, message, `✅ Save ${items.length}`, "❌ Cancel");
}

type ManyItems = NonNullable<OperationsWorkState["pendingMany"]>["items"];

/** Stages one change for several tasks and sends its card (✅ / ❌ → handleManyTap). Writes nothing. */
async function sendManyCard(
  env: Env,
  state: WorkState,
  items: ManyItems,
  changes: { status?: string; due?: string; priority?: string },
  message: string,
  okLabel: string,
  noLabel: string,
): Promise<WorkState> {
  const buttons: InlineButton[][] = [
    [
      { text: okLabel, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:manyok` },
      { text: noLabel, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:manyno` },
    ],
  ];
  operationsOf(state).pendingMany = { items, changes };
  state.stage = "awaiting_task_approval";
  state.pendingActionSummary = { label: `Change ${items.length} tasks`, message, buttons, createdAt: new Date().toISOString() };
  await say(env, state, message, buttons);
  return state;
}

/**
 * The evening Drive check's offer (Martin, 2026-12-09): open tasks whose
 * post-date folder in Drive now holds finished files, on one card -- ✅ Mark
 * N done or ❌ Not now. Called through the Operations manifest's
 * `offerDoneTasks` operation on a Work created by doneCheck.ts. Writes nothing.
 */
export async function offerDoneTasks(env: Env, state: WorkState, items: ManyItems, message: string): Promise<WorkState> {
  if (items.length === 0) throw new Error("offerDoneTasks: nothing to offer");
  return sendManyCard(env, state, items, { status: "Done" }, message, `✅ Mark ${items.length} done`, "❌ Not now");
}

/** ✅ / ❌ on a several-tasks card: each task is re-read, changed only if nobody changed it since, and read back. */
async function handleManyTap(env: Env, state: WorkState, approved: boolean): Promise<WorkState> {
  const ops = operationsOf(state);
  const pending = ops.pendingMany;
  ops.pendingMany = undefined;
  state.pendingActionSummary = undefined;
  if (!pending) {
    await say(env, state, "There's no pending change on this card any more. Nothing was changed.");
    return state;
  }
  if (!approved) {
    state.stage = "cancelled";
    await say(env, state, "Cancelled. Nothing was changed.");
    return state;
  }
  const dataSourceId = env.TASKS_DATA_SOURCE_ID ?? "";
  const done: string[] = [];
  const skipped: string[] = [];
  for (const item of pending.items) {
    const single: PendingTask = { kind: "update", pageId: item.pageId, name: item.name, before: item.before, changes: pending.changes };
    try {
      const row = toOpenTask(await getPage(env, item.pageId, workSessionContext(state)));
      if (row.status !== item.before.status || row.due !== item.before.due || row.priority !== item.before.priority) {
        skipped.push(`${item.n}. ${escapeTelegramMarkdown(item.name)} (changed since)`);
        continue;
      }
      const proof = mintApprovalProofForWork(state, dataSourceId);
      await updatePage(env, item.pageId, propertiesFor(single), workSessionContext(state, proof));
      const after = await getPage(env, item.pageId, workSessionContext(state));
      if (readBackDifferences(after, single).length) skipped.push(`${item.n}. ${escapeTelegramMarkdown(item.name)} (saved, but check it in Notion)`);
      else done.push(`${item.n}. ${escapeTelegramMarkdown(shortLabel(item.name))}`);
    } catch (err) {
      console.error(`Task Manager: change failed for ${item.pageId}`, err);
      skipped.push(`${item.n}. ${escapeTelegramMarkdown(item.name)} (not changed: the write failed)`);
    }
  }
  state.stage = skipped.length ? "cancelled" : "complete";
  await logActivity(env, {
    entry: `Tasks changed by number: ${done.length} of ${pending.items.length}`,
    type: skipped.length ? "Blocker" : "Activity",
    area: "Operations",
    activity: "Approved by Martin in Telegram; each task re-read, updated and read back.",
    decisionRationale: skipped.length ? `${skipped.length} task(s) not cleanly changed.` : undefined,
    outcome: skipped.length ? "Blocked" : "Complete",
    workId: state.workId,
  });
  const lines = [`✅ Updated ${done.length} of ${pending.items.length}:`, ...done];
  if (skipped.length) lines.push("", "⚠️ Not changed:", ...skipped);
  await say(env, state, lines.join("\n"));
  return state;
}

/** ✏️'s reply: Martin's corrected wording, redrafted by the same Action's entry. */
export async function handleTaskEditReply(env: Env, state: WorkState, text: string): Promise<WorkState> {
  state.awaiting = undefined;
  return handleUpdateTaskRequest(env, state, text);
}

function propertiesFor(pending: PendingTask): NotionProperties {
  const props: NotionProperties = {};
  if (pending.kind === "create") {
    props["Task name"] = title(pending.name);
    props["Status"] = { status: { name: "Not started" } };
    props["Source"] = select("Telegram");
    if (pending.due) props["Due"] = { date: { start: pending.due } };
    if (pending.priority) props["Priority"] = select(pending.priority);
    if (pending.category) props["Category"] = select(pending.category);
    if (pending.notes) props["Notes"] = richText(pending.notes);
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
  if (pending.kind === "create") {
    if (pending.category && page.properties?.["Category"]?.select?.name !== pending.category) diffs.push("Category");
    if (pending.notes && plainText(page.properties?.["Notes"]).trim() !== pending.notes.trim()) diffs.push("Comments");
  }
  return diffs;
}

/**
 * Martin's ✅ / ✏️ / ❌ on a task card -- the only code path that writes to
 * the Tasks database. The staged draft is consumed first, so a second tap is a no-op.
 */
export async function handleTaskCardTap(env: Env, state: WorkState, approved: boolean, value?: string, now: Date = new Date()): Promise<WorkState> {
  if (value && value.startsWith("fmt_")) return handleFormatTap(env, state, value, now);
  if (value && value.startsWith("nd_")) return handleNudgeTap(env, state, value, now);
  if (value && value.startsWith("ho_")) return handleHandOffTap(env, state, value, now);
  if (value === "manyok" || value === "manyno") return handleManyTap(env, state, value === "manyok");
  if (value === "saveall" || value === "bulkok" || value === "bulkback") return handleBulkTap(env, state, value, now);
  if (value && value !== "approve" && value !== "reject" && value !== "edit") return handleGuideTap(env, state, value, now);
  const pending = state.operations?.pendingTask;
  const stagedSummary = state.pendingActionSummary;
  operationsOf(state).pendingTask = undefined;
  state.pendingActionSummary = undefined;
  // Save or Cancel ends the guided add; ✏️ keeps it for the detail being changed.
  if (value !== "edit") operationsOf(state).guide = undefined;

  if (!pending) {
    await sendHatMessage(env, target(state), "There's no pending task on this card any more. Nothing was changed.");
    return state;
  }
  if (value === "edit" && pending.kind === "create") {
    // Keep the draft: Martin picks the one detail to change, answers it, and gets the draft back.
    const guide = (operationsOf(state).guide ??= { draft: { ...pending }, asked: [...FIELD_ORDER] });
    guide.draft = { name: pending.name, due: pending.due, priority: pending.priority, category: pending.category, notes: pending.notes };
    state.stage = "awaiting_task_edit";
    const b = (text: string, field: TaskField): InlineButton => ({ text, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:ed_${field}` });
    await sendHatMessage(env, target(state), "What do you want to change?", [
      [b("Name", "name"), b("Due date", "due"), b("Priority", "priority")],
      [b("Category", "category"), b("Comments", "notes")],
      cancelRow(state.workId),
    ]);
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
    if (state.operations?.importQueue) {
      note(state, `Skipped: ${escapeTelegramMarkdown(pending.name)}`);
      return advanceImport(env, state, false, now);
    }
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
    return state.operations?.importQueue ? advanceImport(env, state, true, now) : state;
  }
  await logActivity(env, {
    entry: pending.kind === "create" ? "Task added" : "Task changed",
    type: "Activity",
    area: "Operations",
    activity: "Approved by Martin in Telegram; written to the Tasks database and read back.",
    outcome: "Complete",
    workId: state.workId,
  });
  const done = pending.kind === "create" ? `✅ Saved: ${escapeTelegramMarkdown(pending.name)}` : `✅ Updated: ${escapeTelegramMarkdown(pending.name)}`;
  if (state.operations?.importQueue) {
    note(state, done);
    return advanceImport(env, state, true, now);
  }
  await say(env, state, done);
  return state;
}

// --- tasks from a Google Sheet or Doc (Stage 3b) ------------------------------

function savedLine(queue: TaskImportQueue): string {
  return `Saved ${queue.saved} of ${queue.total} task${queue.total === 1 ? "" : "s"}.`;
}

/**
 * Starts going through tasks found in a file: each one keeps what the file
 * gave (name, and a date if it had one) and is asked the rest, then shown
 * for ✅. Writes nothing. Called by taskImport.ts once the file is read.
 */
export async function startTaskImport(env: Env, state: WorkState, items: TaskDraft[], intro: string, now: Date = new Date()): Promise<WorkState> {
  operationsOf(state).importQueue = { remaining: [...items], total: items.length, done: 0, saved: 0, sameForAll: { fields: [], values: {} } };
  await say(env, state, intro);
  return nextImported(env, state, now);
}

/**
 * The one list every task still to save is shown on, with ✅ Save all and a
 * way back to going through them one by one. Writes nothing.
 */
async function sendBulkList(env: Env, state: WorkState, pending: PendingTask & { kind: "create" }, queue: TaskImportQueue, backLabel: string, weekly = false): Promise<WorkState> {
  const tasks: TaskDraft[] = [pending, ...remainingDrafts(queue)];
  // The details every task shares, on one line; a detail that differs between tasks is left off it.
  const same = (pick: (t: TaskDraft) => string | undefined) => {
    const values = new Set(tasks.map(pick));
    return values.size === 1 ? [...values][0] : null;
  };
  const due = same((t) => t.due);
  const priority = same((t) => t.priority);
  const category = same((t) => t.category);
  const notes = same((t) => t.notes);
  const shared = [
    weekly && due ? `All due ${formatDate(due)}` : null,
    priority !== null ? `Priority: ${priority ?? "none"}` : null,
    category !== null ? `Category: ${category ? escapeTelegramMarkdown(category) : "none"}` : null,
    !weekly && notes !== null ? `Comments: ${notes ? escapeTelegramMarkdown(notes) : "none"}` : null,
  ].filter(Boolean);
  const message = [
    `*Save all ${tasks.length} task${tasks.length === 1 ? "" : "s"}?*`,
    ...(shared.length ? [shared.join(" · ")] : []),
    "",
    ...groupedPostLines(tasks),
    "",
    "Nothing is saved until you tap ✅ Save all.",
  ].join("\n");
  const buttons: InlineButton[][] = [
    [
      { text: `✅ Save all ${tasks.length}`, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:bulkok` },
      { text: backLabel, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:bulkback` },
    ],
  ];
  if (weekly) buttons.push([{ text: "❌ Not now", callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:cancel` }]);
  state.stage = "awaiting_bulk_task_approval";
  state.pendingActionSummary = { label: `Save ${tasks.length} tasks`, message, buttons, createdAt: new Date().toISOString() };
  await say(env, state, message, buttons);
  return state;
}

/**
 * The Sunday offer (Martin, 2026-12-08): next week's new posts from the
 * Weekly calendars list, each with its calendar's default category and
 * priority, on one list -- ✅ Save all, ⏭ Go through them, or ❌ Not now.
 * Called through the Operations manifest's `offerWeeklyTasks` operation on a
 * Work created by weeklyCalendars.ts. Writes nothing.
 */
export async function offerWeeklyTasks(env: Env, state: WorkState, items: TaskDraft[], intro: string, existing: { name: string }[] = []): Promise<WorkState> {
  // Unclear formats are asked first (Martin, 2026-12-09); posts are then split into Static/Video tasks.
  if (items.some(needsFormatAnswer)) return askNextFormat(env, state, { items, next: { kind: "weekly", intro } }, existing);
  return offerExpanded(env, state, withoutExisting(expandFormats(items), existing).fresh, intro);
}

async function offerExpanded(env: Env, state: WorkState, items: TaskDraft[], intro: string): Promise<WorkState> {
  const ops = operationsOf(state);
  if (items.length === 0) {
    state.stage = "complete";
    await say(env, state, `${intro}\n\nEverything here is already in Tasks. Nothing new to add.`);
    return state;
  }
  const [first, ...rest] = items;
  if (!first?.name) throw new Error("offerWeeklyTasks: no tasks to offer");
  // Priority, category and comments are settled for every task (from the calendar, comments none),
  // so going through them one by one asks nothing and ⏩ Save all remaining stays offered.
  ops.importQueue = { remaining: rest, total: items.length, done: 0, saved: 0, sameForAll: { fields: [...BULK_FIELDS], values: {} } };
  ops.pendingTask = { ...first, kind: "create", name: first.name };
  ops.guide = { draft: { ...first }, asked: [...FIELD_ORDER] };
  note(state, intro);
  return sendBulkList(env, state, ops.pendingTask, ops.importQueue, "⏭ Go through them", true);
}

// --- Static / Video format questions (Martin, 2026-12-09) ----------------------------

function needsFormatAnswer(item: TaskDraft): boolean {
  return !item.formatChoice && classifyFormat(item.format) === "ask";
}

/**
 * The import from a link, format-aware: asks about unclear formats first,
 * then splits the posts into Static/Video tasks, leaves out any already in
 * Tasks, and starts the usual one-at-a-time import. Writes nothing.
 */
export async function startImportWithFormats(
  env: Env,
  state: WorkState,
  items: TaskDraft[],
  next: { kind: "import"; title?: string; label: string; leftOut: number; more: string },
  existing: { name: string }[],
  now: Date = new Date(),
): Promise<WorkState> {
  if (items.some(needsFormatAnswer)) return askNextFormat(env, state, { items, next }, existing);
  return finishImport(env, state, items, next, existing, now);
}

async function finishImport(
  env: Env,
  state: WorkState,
  items: TaskDraft[],
  next: { kind: "import"; title?: string; label: string; leftOut: number; more: string },
  existing: { name: string }[],
  now: Date,
): Promise<WorkState> {
  const split = withoutExisting(expandFormats(items), existing);
  const leftOut = next.leftOut + split.leftOut;
  if (split.fresh.length === 0) {
    state.stage = "cancelled";
    await say(env, state, "Everything in that file for the period is already in Tasks. Nothing new to add.");
    return state;
  }
  const intro = [
    `📅 *${escapeTelegramMarkdown(next.title ?? "Calendar")}* — ${next.label}`,
    `${countLine(split.fresh.length, leftOut)}${next.more}`,
    "",
    ...groupedPostLines(split.fresh),
    "",
    'I\'ll go through them one at a time — or set priority/category "for all" and ⏩ Save all.',
  ].join("\n");
  return startTaskImport(env, state, split.fresh, intro, now);
}

async function askNextFormat(env: Env, state: WorkState, questions: FormatQuestions, existing: { name: string }[]): Promise<WorkState> {
  const ops = operationsOf(state);
  ops.formatQuestions = { ...questions, existing };
  const unclear = questions.items.filter((i) => classifyFormat(i.format) === "ask");
  const index = questions.items.findIndex(needsFormatAnswer);
  const item = questions.items[index]!;
  const position = unclear.indexOf(item) + 1;
  const date = item.postDate ?? item.due;
  const b = (text: string, value: string): InlineButton => ({ text, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:${value}` });
  state.stage = "awaiting_format_answer";
  await say(
    env,
    state,
    [
      `🎞 *Format check* (${position} of ${unclear.length})`,
      "",
      `${escapeTelegramMarkdown(shortLabel(item.name ?? ""))}${date ? ` · ${formatDate(date)}` : ""}`,
      `The calendar says "${escapeTelegramMarkdown(item.format ?? "")}". Which is it?`,
    ].join("\n"),
    [[b("🖼 Static", "fmt_static"), b("🎬 Video", "fmt_video"), b("Both", "fmt_both")], [b("❌ Cancel", "fmt_cancel")]],
  );
  return state;
}

/** 🖼 / 🎬 / Both on a format question: record it, then ask the next one or carry on. Writes nothing. */
async function handleFormatTap(env: Env, state: WorkState, value: string, now: Date): Promise<WorkState> {
  const ops = operationsOf(state);
  const questions = ops.formatQuestions;
  if (!questions) {
    await say(env, state, "That question has already been answered. Nothing was changed.");
    return state;
  }
  const existing = questions.existing ?? [];
  if (value === "fmt_cancel") {
    ops.formatQuestions = undefined;
    state.stage = "cancelled";
    await say(env, state, "Cancelled. Nothing was added.");
    return state;
  }
  const choice = ({ fmt_static: "static", fmt_video: "video", fmt_both: "both" } as const)[value as "fmt_static"];
  const index = questions.items.findIndex(needsFormatAnswer);
  if (!choice || index < 0) return state;
  questions.items[index] = { ...questions.items[index]!, formatChoice: choice };
  if (questions.items.some(needsFormatAnswer)) return askNextFormat(env, state, questions, existing);
  ops.formatQuestions = undefined;
  return questions.next.kind === "import"
    ? finishImport(env, state, questions.items, questions.next, existing, now)
    : offerExpanded(env, state, withoutExisting(expandFormats(questions.items), existing).fresh, questions.next.intro);
}

// --- handing a task to another Hat in Workspace (Martin, 2026-12-10) -----------------------

/** Every Hat Workspace can start, from the Unit manifests (read at call time: the registry imports this module). */
async function handOffDestinations(): Promise<Destination[]> {
  const { findUnitManifest } = await import("../registry");
  return destinationsFrom(Object.fromEntries(["Marketing", "Business Development", "Sales", "Strategy", "Finance"].map((u) => [u, findUnitManifest(u as never)])));
}

const HAND_OFF_WORDS: Record<string, string> = {
  EMAIL_DETECTED: "an email address",
  PHONE_DETECTED: "a phone number",
  ADDRESS_DETECTED: "an address",
  NAME_FIELD_DETECTED: "a \"Name:\" field",
  TITLE_NAME_DETECTED: "a person's name with a title",
  CONTACT_CONTEXT_NAME_DETECTED: "a contact's name",
  COMPANY_SUFFIX_DETECTED: "a company name (Ltd, Inc, …)",
};

/** Test-only seam, as elsewhere in the Runtime: replaces the Workspace start so a test can see what would be sent. */
type HandOffDispatch = (env: Env, chatId: number, threadId: number | undefined, text: string, decision: { mode: "cowork"; unit: never; hat?: string }) => Promise<void>;
let handOffDispatchOverride: HandOffDispatch | undefined;
export function setHandOffDispatchForTest(fn: HandOffDispatch | undefined): void {
  handOffDispatchOverride = fn;
}

/** Why the text may not be sent (in plain words, never quoting it), or null when it may. Pure. */
export function handOffBlockReason(text: string): string | null {
  // The shared check misses a local number written with spaces ("0244 123 456"); a hand-off is stricter.
  if (/\b0\d{2,3}[\s-]\d{3}[\s-]\d{3,4}\b/.test(text)) return HAND_OFF_WORDS.PHONE_DETECTED!;
  const hit = classifyOutboundText(text, false);
  return hit.classification === "DEFINITELY_PROHIBITED" ? (HAND_OFF_WORDS[hit.reasonCategory] ?? "personal details") : null;
}

/** "hand 2 to Marketing" -> the list number and who it names (a Unit or a Hat), if anyone. Pure. */
export function parseHandOff(text: string): { n?: number; unit?: string; hat?: string; unknown?: string } {
  const m = text.match(/^\s*hand(?:\s*off)?\b[\s:,\-–—]*#?(\d{1,3})?\b[\s:,\-–—]*(?:(?:to|in|with|for|over\s+to)\s+)?(.*)$/i);
  if (!m) return {};
  const n = m[1] ? Number(m[1]) : undefined;
  const dest = (m[2] ?? "").replace(/[.!\s]+$/, "").trim();
  if (!dest) return { n };
  const who = resolveAddressee(dest);
  return who ? { n, unit: who.unit, hat: who.hat } : { n, unknown: dest };
}

function handOffText(task: { name: string; notes?: string }): string {
  return task.notes ? `${task.name}. ${task.notes}` : task.name;
}

/** hand_off's entry: pick the task by its list number, show the exact text and where it goes. Writes nothing. */
export async function handleHandOffRequest(env: Env, state: WorkState, text: string, now: Date = new Date()): Promise<WorkState> {
  if (!env.TASKS_DATA_SOURCE_ID) return stop(env, state, NOT_CONFIGURED);
  if (!(await definitionReadable(env))) return stop(env, state, NO_DEFINITION);
  if (!env.WORKSPACE_TOPIC_ID) return stop(env, state, "The Workspace topic isn't configured for this worker, so I can't start work there.");
  const parsed = parseHandOff(text);
  if (parsed.n === undefined) return stop(env, state, 'Say which task by its number from "list", e.g. "hand 2 to Marketing". Nothing was started.');
  if (parsed.unknown) {
    return stop(env, state, `I don't know a Unit or Hat called "${escapeTelegramMarkdown(parsed.unknown.slice(0, 40))}". Try a Unit (Marketing, Business Development, Strategy, Finance) or a Hat's name, or leave it out and I'll suggest one. Nothing was started.`);
  }
  if (parsed.unit === "Sales" && parsed.hat !== "Lead Generation Specialist") {
    return stop(env, state, "Sales direct entry is paused (only its Lead Generation Specialist can be started from here). Pick another Unit. Nothing was started.");
  }
  if (parsed.unit === "Operations" || parsed.unit === "Creative & Design") {
    return stop(env, state, `${parsed.unit} can't be started from Workspace yet. Pick another Unit. Nothing was started.`);
  }
  let listed: ListedTask[] = [];
  try {
    listed = JSON.parse((await kvGet(env, LIST_NUMBERS_KEY)) ?? "[]") as ListedTask[];
  } catch {
    listed = [];
  }
  const entry = listed.find((t) => t.n === parsed.n);
  if (!entry) return stop(env, state, listed.length ? `There's no task ${parsed.n} in your last list (it has ${listed.length}). Send "list" for the current numbers. Nothing was started.` : 'Send "list" first, so the number matches what you see. Nothing was started.');
  let row: ReturnType<typeof toOpenTask>;
  try {
    row = toOpenTask(await getPage(env, entry.id, workSessionContext(state)));
  } catch (err) {
    console.error(`Task Manager hand-off: could not read ${entry.id}`, err);
    return stop(env, state, "I couldn't read that task just now, so nothing was started. Please try again shortly.");
  }
  if (row.status === "Done" || row.status === "Archived") return stop(env, state, `${escapeTelegramMarkdown(shortLabel(row.name))} is already ${row.status.toLowerCase()}. Nothing was started.`);
  // Only ENIG business work is handed to another Unit (Martin, 2026-12-10); Africon, admin and personal tasks stay here.
  if (row.category !== "ENIG") return stop(env, state, `${escapeTelegramMarkdown(shortLabel(row.name))} isn't an ENIG task, and only ENIG business work can be handed to another Unit. Change its category to ENIG first if it is. Nothing was started.`);
  operationsOf(state).handOff = {
    pageId: entry.id,
    name: row.name,
    before: { status: row.status, due: row.due, priority: row.priority },
    text: handOffText(row),
    unit: parsed.unit,
    hat: parsed.hat,
  };
  void now;
  // No Unit named: suggest where it should go (never from text that holds contact details or a company name).
  const pending = operationsOf(state).handOff!;
  if (!pending.unit && !handOffBlockReason(pending.text)) {
    pending.suggested = await suggestDestinations(env, pending.text, await handOffDestinations());
  }
  return sendHandOffCard(env, state);
}

async function sendHandOffCard(env: Env, state: WorkState): Promise<WorkState> {
  const pending = operationsOf(state).handOff!;
  const b = (label: string, value: string): InlineButton => ({ text: label, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:${value}` });
  state.stage = "awaiting_handoff_approval";
  if (!pending.unit) {
    const all = await handOffDestinations();
    const suggested = pending.more ? [] : (pending.suggested ?? []).filter((s) => all[s.i]);
    const title = escapeTelegramMarkdown(shortLabel(pending.name));
    if (suggested.length) {
      const lines = suggested.map((s, k) => `${k + 1}. ${escapeTelegramMarkdown(all[s.i]!.unit)} — ${escapeTelegramMarkdown(all[s.i]!.hat)}: ${escapeTelegramMarkdown(s.reason)}`);
      const rows = [...suggested.map((s) => [b(`${all[s.i]!.hat}`, `ho_d_${s.i}`)]), [b("Other…", "ho_more"), b("❌ Cancel", "ho_no")]];
      await say(env, state, `*Who should pick this up?*\n\n${title}\n\nSuggested:\n${lines.join("\n")}\n\nNothing starts until you choose and approve the text.`, rows);
      return state;
    }
    const rows = [...all.map((d, i) => [b(`${d.unit} — ${d.hat}`, `ho_d_${i}`)]), [b("❌ Cancel", "ho_no")]];
    await say(env, state, `*Who should pick this up?*\n\n${title}\n\n${pending.more ? "" : "I couldn't tell which Hat fits. "}Pick one; nothing starts until you approve the text.`, rows);
    return state;
  }
  const where = pending.hat ? `${pending.unit} — ${pending.hat}` : pending.unit;
  const blocked = handOffBlockReason(pending.text);
  const message = [
    `▶ *Hand to ${escapeTelegramMarkdown(where)}?*`,
    "",
    `Sent as: "${escapeTelegramMarkdown(pending.text)}"`,
    "",
    blocked
      ? `⛔ That text contains ${blocked}, which isn't shared with another Unit. Tap ✏️ Edit text and take it out.`
      : `It starts ${pending.unit} work in Workspace as if you'd typed it there${pending.hat ? "" : ", and that Unit picks its own Hat"}. The task is marked In progress. It goes to ${pending.unit}'s AI, so edit out any client names you don't want shared.`,
  ].join("\n");
  const actions = [...(blocked ? [] : [b("▶ Start", "ho_go")]), b("✏️ Edit text", "ho_edit"), b("❌ Cancel", "ho_no")];
  state.pendingActionSummary = { label: `Hand to ${where}`, message, buttons: [actions], createdAt: new Date().toISOString() };
  await say(env, state, message, [actions]);
  return state;
}

/** ✏️'s reply on a hand-off card: the new text, checked again before it can be sent. */
export async function handleHandOffTextReply(env: Env, state: WorkState, text: string): Promise<WorkState> {
  state.awaiting = undefined;
  const pending = state.operations?.handOff;
  const clean = text.replace(/\s+/g, " ").trim().slice(0, 1000);
  if (!pending || clean.length < 3) {
    await say(env, state, "I need a line of text to send. Nothing was changed.");
    return state;
  }
  pending.text = clean;
  if (!pending.unit && !handOffBlockReason(clean)) pending.suggested = await suggestDestinations(env, clean, await handOffDestinations());
  return sendHandOffCard(env, state);
}

async function handleHandOffTap(env: Env, state: WorkState, value: string, now: Date): Promise<WorkState> {
  const ops = operationsOf(state);
  const pending = ops.handOff;
  if (!pending) {
    await say(env, state, "That hand-off has already been dealt with. Nothing was started.");
    return state;
  }
  if (value === "ho_no") {
    ops.handOff = undefined;
    state.stage = "cancelled";
    state.pendingActionSummary = undefined;
    await say(env, state, "Cancelled. Nothing was started.");
    return state;
  }
  if (value === "ho_edit") {
    state.awaiting = "handoff_text";
    await say(env, state, "Send the text the way you want it sent. Nothing was started.");
    return state;
  }
  if (value === "ho_more") {
    pending.more = true;
    return sendHandOffCard(env, state);
  }
  const picked = value.match(/^ho_d_(\d{1,2})$/);
  if (picked) {
    const destination = (await handOffDestinations())[Number(picked[1])];
    if (!destination) return state;
    pending.unit = destination.unit;
    pending.hat = destination.hat;
    return sendHandOffCard(env, state);
  }
  if (value !== "ho_go" || !pending.unit || handOffBlockReason(pending.text)) {
    await say(env, state, "That button is out of date. Nothing was started.");
    return state;
  }
  // Consumed first: a second tap starts nothing.
  ops.handOff = undefined;
  state.pendingActionSummary = undefined;
  const label = escapeTelegramMarkdown(shortLabel(pending.name));
  let row: ReturnType<typeof toOpenTask>;
  try {
    row = toOpenTask(await getPage(env, pending.pageId, workSessionContext(state)));
  } catch (err) {
    console.error(`Task Manager hand-off: could not re-read ${pending.pageId}`, err);
    ops.handOff = pending;
    await say(env, state, "I couldn't re-read the task just now, so nothing was started. Tap ▶ Start again to retry.");
    return state;
  }
  if (row.status === "Done" || row.status === "Archived") {
    state.stage = "cancelled";
    await say(env, state, `${label} is already ${row.status.toLowerCase()}. Nothing was started.`);
    return state;
  }
  try {
    const dispatchCowork = handOffDispatchOverride ?? (await import("../../router")).dispatchCowork;
    await dispatchCowork(env, state.chatId, Number(env.WORKSPACE_TOPIC_ID), pending.text, { mode: "cowork", unit: pending.unit as never, ...(pending.hat ? { hat: pending.hat } : {}) });
  } catch (err) {
    console.error("Task Manager hand-off: Workspace start failed", err);
    ops.handOff = pending;
    await logActivity(env, { entry: "Task hand-off could not be started in Workspace", type: "Blocker", area: "Operations", decisionRationale: err instanceof Error ? err.message : String(err), outcome: "Blocked", workId: state.workId });
    await say(env, state, `⚠️ I couldn't start it in Workspace, so ${label} is unchanged. Tap ▶ Start to try again.`);
    return state;
  }
  let marked = row.status === "In progress";
  if (!marked) {
    const single: PendingTask = { kind: "update", pageId: pending.pageId, name: pending.name, before: pending.before, changes: { status: "In progress" } };
    try {
      const proof = mintApprovalProofForWork(state, env.TASKS_DATA_SOURCE_ID ?? "");
      await updatePage(env, pending.pageId, propertiesFor(single), workSessionContext(state, proof));
      marked = readBackDifferences(await getPage(env, pending.pageId, workSessionContext(state)), single).length === 0;
    } catch (err) {
      console.error(`Task Manager hand-off: could not mark ${pending.pageId} In progress`, err);
    }
  }
  state.stage = "complete";
  await logActivity(env, { entry: `Task handed to ${pending.unit} in Workspace`, type: "Activity", area: "Operations", activity: "Martin approved the exact text on a card; the work was started in Workspace as if typed there.", outcome: "Complete", workId: state.workId });
  await say(env, state, `▶ Started in Workspace: ${escapeTelegramMarkdown(pending.unit)}${pending.hat ? ` — ${escapeTelegramMarkdown(pending.hat)}` : ""}. ${label}${marked ? " is now In progress." : ` — I couldn't mark it In progress; please check it in Notion.`}`);
  void now;
  return state;
}

// --- the accountability partner's one-tap buttons (Martin, 2026-12-10) -------------------

const NUDGE_LABELS: Record<NudgeAct, string> = { done: "✅ Done", today: "Do it today", tom: "Tomorrow", drop: "🗑 Drop" };

/**
 * Sends a morning plan or evening wrap-up whose flagged tasks carry buttons.
 * A button is Martin's approval of the exact change its label names ("Done",
 * "Do it today", "Tomorrow", "Drop"), applied to that one task and no other.
 * `gap` adds the "Plan outbound for next week" button. Called through the
 * Operations manifest's `offerNudges` operation. Writes nothing.
 */
export async function offerNudges(env: Env, state: WorkState, text: string, items: NudgeItem[], gap = false): Promise<WorkState> {
  const ops = operationsOf(state);
  ops.nudges = { items, gap };
  const b = (label: string, value: string): InlineButton => ({ text: label, callback_data: `${TASK_CALLBACK_PREFIX}:${state.workId}:${value}` });
  const rows: InlineButton[][] = items.map((item) => item.acts.map((act) => b(`${item.n} · ${NUDGE_LABELS[act]}`, `nd_${act}_${item.n}`)));
  if (gap) rows.push([b("🧭 Plan outbound for next week", "gap_plan")]);
  state.stage = "awaiting_nudge_tap";
  await say(env, state, text, rows.length ? rows : undefined);
  return state;
}

/** One tap on a nudge button: re-read the task, change it only if nobody has since, read it back, and say so. */
async function handleNudgeTap(env: Env, state: WorkState, value: string, now: Date): Promise<WorkState> {
  const nudges = operationsOf(state).nudges;
  const m = value.match(/^nd_(done|today|tom|drop)_(\d{1,2})$/);
  const item = m && nudges?.items.find((i) => i.n === Number(m[2]) && i.acts.includes(m[1] as NudgeAct));
  if (!m || !item) {
    await say(env, state, "That button has already been used. Nothing was changed.");
    return state;
  }
  nudges!.items = nudges!.items.filter((i) => i !== item); // consumed first: a second tap does nothing
  const act = m[1] as NudgeAct;
  const today = localDate(now, taskTimeZone(env));
  const changes: { status?: string; due?: string } =
    act === "done" ? { status: "Done" } : act === "drop" ? { status: "Archived" } : { due: act === "today" ? today : addDays(today, 1) };
  const single: PendingTask = { kind: "update", pageId: item.pageId, name: item.name, before: item.before, changes };
  const label = escapeTelegramMarkdown(shortLabel(item.name));
  let row;
  try {
    row = toOpenTask(await getPage(env, item.pageId, workSessionContext(state)));
  } catch (err) {
    console.error(`Task Manager nudge: could not read ${item.pageId}`, err);
    nudges!.items.push(item);
    await say(env, state, `I couldn't read ${label} just now, so nothing was changed. Tap the button again to retry.`);
    return state;
  }
  if (row.status !== item.before.status || row.due !== item.before.due || row.priority !== item.before.priority) {
    await say(env, state, `${label} was changed after that message. Left alone.`);
    return state;
  }
  try {
    const proof = mintApprovalProofForWork(state, env.TASKS_DATA_SOURCE_ID ?? "");
    await updatePage(env, item.pageId, propertiesFor(single), workSessionContext(state, proof));
    const after = await getPage(env, item.pageId, workSessionContext(state));
    if (readBackDifferences(after, single).length) throw new Error("read-back did not match");
  } catch (err) {
    console.error(`Task Manager nudge: change failed for ${item.pageId}`, err);
    await logActivity(env, { entry: "Task change from a nudge needs checking", type: "Blocker", area: "Operations", decisionRationale: `The update or its read-back failed: ${err instanceof Error ? err.message : String(err)}`, outcome: "Blocked", workId: state.workId });
    await say(env, state, `⚠️ I couldn't confirm the change to ${label}. Please check it in Notion.`);
    return state;
  }
  await logActivity(env, { entry: "Task changed from a nudge", type: "Activity", area: "Operations", activity: "Martin tapped a button naming the exact change; the task was re-read, updated and read back.", outcome: "Complete", workId: state.workId });
  const said = act === "done" ? "marked Done" : act === "drop" ? "dropped" : act === "today" ? "due today" : "moved to tomorrow";
  await say(env, state, `${label} — ${said}.`);
  return state;
}

/** The remaining imported tasks as they would be saved: each with the "for all" answers filled in. */
function remainingDrafts(queue: TaskImportQueue): TaskDraft[] {
  return queue.remaining.map((item) => {
    const draft: TaskDraft = { ...item };
    for (const field of queue.sameForAll.fields) {
      if (draft[field] === undefined) draft[field] = queue.sameForAll.values[field] as never;
    }
    return draft;
  });
}

/**
 * "Save all remaining" (Martin, 2026-12-08): ⏩ shows every task that would be
 * saved and the shared details on one list; only ✅ Save all on that list
 * writes them, one by one, each with the approval proof and a read-back.
 * ↩ Back returns to the current task's card. Writes nothing before ✅.
 */
async function handleBulkTap(env: Env, state: WorkState, value: string, now: Date): Promise<WorkState> {
  const ops = operationsOf(state);
  const queue = ops.importQueue;
  const pending = ops.pendingTask;
  if (!queue || !pending || pending.kind !== "create") {
    await sendHatMessage(env, target(state), "That button is out of date. Nothing was saved.");
    return state;
  }
  if (value === "saveall") {
    if (saveAllCount(state) === 0) {
      await sendHatMessage(env, target(state), "That button is out of date. Nothing was saved.");
      return state;
    }
    return sendBulkList(env, state, pending, queue, "↩ Back");
  }
  if (value === "bulkback") {
    if (state.stage !== "awaiting_bulk_task_approval") {
      await sendHatMessage(env, target(state), "That button is out of date. Nothing was changed.");
      return state;
    }
    ops.pendingTask = undefined;
    ops.guide = { draft: { ...pending }, asked: [...FIELD_ORDER] };
    return sendFinalCard(env, state, now);
  }
  // bulkok: only from the list just shown. Consumed first, so a second tap writes nothing.
  if (state.stage !== "awaiting_bulk_task_approval") {
    await sendHatMessage(env, target(state), "That button is out of date. Nothing was saved.");
    return state;
  }
  const tasks: PendingTask[] = [pending, ...remainingDrafts(queue).map((d) => ({ ...d, kind: "create" as const, name: d.name ?? "(untitled task)" }))];
  ops.pendingTask = undefined;
  ops.guide = undefined;
  ops.importQueue = undefined;
  state.pendingActionSummary = undefined;
  state.awaiting = undefined;
  const dataSourceId = env.TASKS_DATA_SOURCE_ID ?? "";
  const failed: string[] = [];
  const unchecked: string[] = [];
  let saved = queue.saved;
  for (const task of tasks) {
    let pageId: string;
    try {
      const proof = mintApprovalProofForWork(state, dataSourceId);
      pageId = (await createPage(env, dataSourceId, propertiesFor(task), workSessionContext(state, proof))).id;
    } catch (err) {
      console.error("Task Manager: bulk Tasks write failed", err);
      failed.push(task.name);
      continue;
    }
    saved += 1;
    try {
      const after = await getPage(env, pageId, workSessionContext(state));
      if (readBackDifferences(after, task).length > 0) unchecked.push(task.name);
    } catch (err) {
      console.error(`Task Manager: bulk read-back failed for ${pageId}`, err);
      unchecked.push(task.name);
    }
  }
  state.stage = failed.length === 0 && unchecked.length === 0 ? "complete" : "cancelled";
  await logActivity(env, {
    entry: `Tasks added in bulk from a file: ${tasks.length - failed.length} of ${tasks.length}`,
    type: failed.length || unchecked.length ? "Blocker" : "Activity",
    area: "Operations",
    activity: "Approved by Martin in Telegram (Save all); written to the Tasks database one by one and read back.",
    decisionRationale: failed.length || unchecked.length ? `${failed.length} write(s) failed; ${unchecked.length} read-back(s) did not match.` : undefined,
    outcome: failed.length || unchecked.length ? "Blocked" : "Complete",
    workId: state.workId,
  });
  const notes = [
    failed.length ? `\n\n⚠️ Not saved (the write failed): ${failed.map(escapeTelegramMarkdown).join("; ")}. Add them again if you want them.` : "",
    unchecked.length ? `\n\n⚠️ Saved, but please check in Notion: ${unchecked.map(escapeTelegramMarkdown).join("; ")}.` : "",
  ].join("");
  await say(env, state, `Done. Saved ${saved} of ${queue.total} task${queue.total === 1 ? "" : "s"}.${notes}`);
  return state;
}

async function nextImported(env: Env, state: WorkState, now: Date): Promise<WorkState> {
  const queue = operationsOf(state).importQueue!;
  const item = queue.remaining.shift();
  if (!item) {
    operationsOf(state).importQueue = undefined;
    operationsOf(state).guide = undefined;
    state.awaiting = undefined;
    state.stage = "complete";
    await say(env, state, `Done. ${savedLine(queue)}`);
    return state;
  }
  const draft: TaskDraft = { ...item };
  for (const field of queue.sameForAll.fields) {
    if (draft[field] === undefined) draft[field] = queue.sameForAll.values[field] as never;
  }
  const asked = FIELD_ORDER.filter((field) => draft[field] !== undefined || queue.sameForAll.fields.includes(field));
  operationsOf(state).guide = { draft, asked };
  const position = queue.total - queue.remaining.length;
  note(state, `*Task ${position} of ${queue.total}:* ${escapeTelegramMarkdown(draft.name ?? "(no name)")}${draft.due ? ` · ${formatDate(draft.due)}` : ""}`);
  return askNext(env, state, now);
}

async function advanceImport(env: Env, state: WorkState, saved: boolean, now: Date): Promise<WorkState> {
  const queue = operationsOf(state).importQueue!;
  queue.done += 1;
  if (saved) queue.saved += 1;
  return nextImported(env, state, now);
}
