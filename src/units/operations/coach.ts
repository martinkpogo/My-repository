import type { Env } from "../../types";
import { systemContext } from "../../access";
import { generate } from "../../ai";
import { kvGet, kvPut } from "../../kvStore";
import { logActivity } from "../../log";
import { queryDataSource } from "../../notion";
import { getSessionStub, newWorkId, setActiveWorkId } from "../../sessionRouting";
import { sendMessage } from "../../telegram";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { localDate, rankByRules, taskTimeZone, toOpenTask, type OpenTask } from "./taskManager";
import { shortLabel } from "./taskListFormat";
import { localDayAndHour } from "./weeklyCalendars";
import { OFFER_NUDGES, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import type { NudgeAct, NudgeItem } from "./operationsState";

/**
 * The accountability partner (Martin, 2026-12-10: "proactive ... like an
 * accountability person"; firm-coach tone; 8am and 7pm, Monday to Saturday).
 *
 *  - 08:00 morning plan: what is due today (with where to start), and the
 *    tasks that are slipping (overdue, or untouched for a week), each with
 *    one-tap buttons;
 *  - 19:00 wrap-up: what got done today, what is still open from today (with
 *    buttons), what is overdue and what is due tomorrow; on Fridays, the ENIG
 *    gap check, with a button that plans the missing work;
 *  - Sunday review (reminders.ts): the weekly coaching note below.
 *
 * Every message is worded by fixed rules, so it arrives even when the AI is
 * blocked; only the weekly note asks the AI, with a rule-based fallback. A
 * button changes exactly the one task it names (taskWrites.ts handleNudgeTap).
 * It sees only Tasks: what Martin marks done or puts in the Drive folders
 * (doneCheck.ts), never what he does elsewhere.
 */

export const MORNING_HOUR = 8;
export const WRAP_UP_HOUR = 19;
/** Open tasks untouched this many days count as slipping. */
export const IDLE_DAYS = 7;
/** At most this many tasks get buttons in one message. */
export const MAX_FLAGGED = 3;
/** Days of Done work the Friday gap check looks back over. */
export const GAP_DAYS = 8;

const OUTBOUND = /\b(outbound|outreach|prospect|cold|campaign|leads?|sales|pitch|follow[- ]?up)\b/i;

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function dayName(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const label = (t: OpenTask) => escapeTelegramMarkdown(shortLabel(t.name));

export interface Flagged {
  task: OpenTask;
  kind: "late" | "idle";
  days: number;
}

/** Overdue tasks (oldest first), then ones untouched for a week, at most MAX_FLAGGED. Pure. */
export function slippingTasks(open: OpenTask[], today: string): Flagged[] {
  const late: Flagged[] = open
    .filter((t) => t.due !== undefined && t.due < today)
    .sort((a, b) => a.due!.localeCompare(b.due!))
    .map((task) => ({ task, kind: "late" as const, days: daysBetween(task.due!, today) }));
  const idle: Flagged[] = open
    .filter((t) => !(t.due !== undefined && t.due < today) && t.edited !== undefined && daysBetween(t.edited, today) >= IDLE_DAYS)
    .sort((a, b) => a.edited!.localeCompare(b.edited!))
    .map((task) => ({ task, kind: "idle" as const, days: daysBetween(task.edited!, today) }));
  return [...late, ...idle].slice(0, MAX_FLAGGED);
}

function nudgeItem(f: { task: OpenTask }, n: number, acts: NudgeAct[]): NudgeItem {
  return { n, pageId: f.task.id!, name: f.task.name, before: { status: f.task.status, due: f.task.due, priority: f.task.priority }, acts };
}

/** The 8am message and the tasks that carry buttons, or undefined when there is nothing to say. Pure. */
export function morningPlan(open: OpenTask[], today: string): { text: string; items: NudgeItem[] } | undefined {
  if (open.length === 0) return undefined;
  const ranked = rankByRules(open, today);
  const dueToday = ranked.filter((t) => t.due === today);
  const flagged = slippingTasks(open, today);
  const lines = [`☀️ *Today — ${dayName(today)}*`];
  if (dueToday.length) {
    const start = dueToday[0]!;
    lines.push("", `*Due today (${dueToday.length})*`, ...dueToday.slice(0, 6).map((t) => `• ${label(t)}${t === start ? " ← start here" : ""}`));
    if (dueToday.length > 6) lines.push(`• +${dueToday.length - 6} more`);
  } else {
    lines.push("", `Nothing due today. Start here: ${label(ranked[0]!)}.`);
  }
  if (flagged.length) {
    lines.push("", "⚠️ *Slipping*");
    flagged.forEach((f, i) =>
      lines.push(
        f.kind === "late"
          ? `${i + 1}. ${label(f.task)} — ${plural(f.days, "day", "days")} late. Decide: today, tomorrow, or drop it.`
          : `${i + 1}. ${label(f.task)} — untouched ${f.days} days. Start it, schedule it, or drop it.`,
      ),
    );
  }
  return { text: lines.join("\n"), items: flagged.map((f, i) => nudgeItem(f, i + 1, ["today", "tom", "drop"])) };
}

export interface GapCheck {
  /** Done tasks in the last GAP_DAYS days that were ENIG work. */
  enigDone: number;
  /** ... of which look like outbound sales work. */
  outboundDone: number;
}

/** The Friday gap check's line, and whether to offer the "plan outbound" button. Pure. */
export function gapLine(gap: GapCheck | undefined): { line?: string; button: boolean } {
  if (!gap) return { button: false };
  if (gap.enigDone === 0) return { line: `🎯 No ENIG task done in ${GAP_DAYS} days. Your own work doesn't schedule itself.`, button: true };
  if (gap.outboundDone === 0) return { line: `🎯 No ENIG outbound task done in ${GAP_DAYS} days. Pipeline doesn't fill itself.`, button: true };
  return { button: false };
}

/** The 7pm message and its button tasks, or undefined when there is nothing to say. Pure. */
export function wrapUp(
  doneToday: OpenTask[],
  open: OpenTask[],
  today: string,
  gap?: GapCheck,
): { text: string; items: NudgeItem[]; gap: boolean } | undefined {
  const stillOpen = rankByRules(open.filter((t) => t.due === today), today).slice(0, MAX_FLAGGED);
  const overdue = open.filter((t) => t.due !== undefined && t.due < today);
  const tomorrow = open.filter((t) => t.due === addDays(today, 1));
  const gapInfo = gapLine(gap);
  if (doneToday.length === 0 && stillOpen.length === 0 && overdue.length === 0 && tomorrow.length === 0 && !gapInfo.line) return undefined;
  const lines = [`🌙 *Wrap-up — ${dayName(today)}*`];
  lines.push("", doneToday.length ? `✅ Done today: ${doneToday.length} — ${doneToday.slice(0, 4).map((t) => escapeTelegramMarkdown(shortLabel(t.name))).join("; ")}${doneToday.length > 4 ? "; …" : ""}` : "✅ Done today: nothing marked done.");
  if (stillOpen.length) {
    lines.push("", `Still open from today (${stillOpen.length}). Close it or move it. Don't let it roll.`);
    stillOpen.forEach((t, i) => lines.push(`${i + 1}. ${label(t)}`));
  }
  if (overdue.length) lines.push("", `⚠️ Overdue: ${overdue.length}`);
  if (tomorrow.length) lines.push("", `📅 Due tomorrow (${tomorrow.length}): ${tomorrow.slice(0, 4).map(label).join("; ")}${tomorrow.length > 4 ? "; …" : ""}`);
  if (gapInfo.line) lines.push("", gapInfo.line);
  return { text: lines.join("\n"), items: stillOpen.map((t, i) => nudgeItem({ task: t }, i + 1, ["done", "tom", "drop"])), gap: gapInfo.button };
}

// --- reading Tasks -------------------------------------------------------------

const OPEN = { and: ["Done", "Archived"].map((status) => ({ property: "Status", status: { does_not_equal: status } })) };

async function readOpen(env: Env): Promise<OpenTask[]> {
  return (await queryDataSource(env, env.TASKS_DATA_SOURCE_ID!, systemContext(), OPEN, { pageSize: 100 })).map(toOpenTask);
}

async function readDoneSince(env: Env, fromIso: string): Promise<OpenTask[]> {
  return (
    await queryDataSource(
      env,
      env.TASKS_DATA_SOURCE_ID!,
      systemContext(),
      { and: [{ property: "Status", status: { equals: "Done" } }, { timestamp: "last_edited_time", last_edited_time: { on_or_after: fromIso } }] },
      { pageSize: 100 },
    )
  ).map(toOpenTask);
}

function target(env: Env): { chatId: number; threadId: number } | undefined {
  const chatId = env.TELEGRAM_GROUP_CHAT_ID ? Number(env.TELEGRAM_GROUP_CHAT_ID) : undefined;
  const threadId = env.TASKS_TOPIC_ID ? Number(env.TASKS_TOPIC_ID) : undefined;
  return chatId !== undefined && threadId !== undefined && env.TASKS_DATA_SOURCE_ID ? { chatId, threadId } : undefined;
}

async function claim(env: Env, key: string, now: Date): Promise<boolean> {
  if (await kvGet(env, key)) return false;
  await kvPut(env, key, now.toISOString(), { expirationTtl: 3 * 24 * 60 * 60 });
  return true;
}

/** Sends the text; with buttons, on a new Task Manager Work so a tap changes only the task it names. */
async function deliver(env: Env, to: { chatId: number; threadId: number }, text: string, items: NudgeItem[], gap: boolean): Promise<void> {
  if (items.length === 0 && !gap) {
    await sendMessage(env, to.chatId, `Hat: ${TASK_MANAGER_HAT_NAME}.\n\n${text}`, undefined, to.threadId);
    return;
  }
  try {
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, to.chatId, "Operations", TASK_MANAGER_HAT_NAME, to.threadId, { actionName: "update_task" });
    await setActiveWorkId(env, to.chatId, to.threadId, workId);
    if ((await stub.runUnitOperation("Operations", OFFER_NUDGES, { text, items, gap })) !== true) throw new Error("the message did not complete");
  } catch (err) {
    console.error("Accountability message: could not be sent with buttons", err);
    await logActivity(env, { entry: "Accountability message could not be sent with buttons", type: "Blocker", area: "Operations", decisionRationale: err instanceof Error ? err.message : String(err), outcome: "Blocked" }).catch(() => {});
    // Still say it, without buttons: a missed message is worse than a plain one.
    await sendMessage(env, to.chatId, `Hat: ${TASK_MANAGER_HAT_NAME}.\n\n${text}`, undefined, to.threadId).catch(() => {});
  }
}

/** 08:00, Monday to Saturday, once. */
export async function maybeSendMorningPlan(env: Env, now: Date = new Date()): Promise<void> {
  const to = target(env);
  if (!to) return;
  const zone = taskTimeZone(env);
  const { day, hour } = localDayAndHour(now, zone);
  if (day === 0 || hour < MORNING_HOUR || hour >= 12) return;
  const today = localDate(now, zone);
  if (!(await claim(env, `task_morning_plan:${today}`, now))) return;
  let plan: ReturnType<typeof morningPlan>;
  try {
    plan = morningPlan(await readOpen(env), today);
  } catch (err) {
    console.error("Morning plan: Tasks could not be read", err);
    return;
  }
  if (plan) await deliver(env, to, plan.text, plan.items, false);
}

/** 19:00, Monday to Saturday, once; Fridays include the ENIG gap check. */
export async function maybeSendWrapUp(env: Env, now: Date = new Date()): Promise<void> {
  const to = target(env);
  if (!to) return;
  const zone = taskTimeZone(env);
  const { day, hour } = localDayAndHour(now, zone);
  if (day === 0 || hour < WRAP_UP_HOUR) return;
  const today = localDate(now, zone);
  if (!(await claim(env, `task_wrap_up:${today}`, now))) return;
  let result: ReturnType<typeof wrapUp>;
  try {
    const open = await readOpen(env);
    const done = await readDoneSince(env, `${addDays(today, -GAP_DAYS)}T00:00:00Z`);
    const doneToday = done.filter((t) => t.edited === today);
    const enig = done.filter((t) => t.category === "ENIG");
    const gap: GapCheck | undefined = day === 5 ? { enigDone: enig.length, outboundDone: enig.filter((t) => OUTBOUND.test(t.name)).length } : undefined;
    result = wrapUp(doneToday, open, today, gap);
  } catch (err) {
    console.error("Wrap-up: Tasks could not be read", err);
    return;
  }
  if (result) await deliver(env, to, result.text, result.items, result.gap);
}

// --- the Sunday coaching note ------------------------------------------------------

/** "Freelance 5 · ENIG 1" for the Done tasks. Pure. */
export function categorySplit(done: OpenTask[]): string {
  const counts = new Map<string, number>();
  for (const t of done) counts.set(t.category ?? "No category", (counts.get(t.category ?? "No category") ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n}`).join(" · ");
}

/** The coaching suggestion by fixed rules, in the firm-coach tone. Pure. */
export function ruleSuggestion(done: OpenTask[], overdue: number): string {
  const enig = done.filter((t) => t.category === "ENIG").length;
  if (done.length === 0) return "Nothing finished this week. Pick one task tonight and finish it first thing Monday.";
  if (enig === 0) return "All your finished work was for other people. Book two ENIG sessions next week: outbound first.";
  if (overdue >= 3) return `You have ${overdue} overdue. Clear or drop them before you add anything new.`;
  return "Solid week. Hold the pace and put one ENIG step in every day.";
}

interface AiCoach {
  suggestion?: unknown;
}

/** The AI's one-or-two-sentence suggestion, used only when it is short plain text. Pure. */
export function acceptAiSuggestion(raw: AiCoach | null): string | null {
  if (!raw || typeof raw.suggestion !== "string") return null;
  const text = raw.suggestion.replace(/\s+/g, " ").trim();
  return text.length >= 10 && text.length <= 240 ? text : null;
}

/** The Sunday review's coaching note: the AI's suggestion, else the rule's. */
export async function coachingNote(env: Env, done: OpenTask[], open: OpenTask[], today: string): Promise<string> {
  const overdue = open.filter((t) => t.due !== undefined && t.due < today).length;
  let raw: AiCoach | null = null;
  try {
    raw = await generate<AiCoach>(env, {
      taskId: "operations.task_coach",
      mode: "json",
      parts: {
        persona: [
          "You are a firm, fair accountability coach for Martin, a solo consultant (agency freelance work plus his own ENIG consultancy: portfolio and outbound sales).",
          'Reply with JSON only: {"suggestion": string}. One or two short sentences with the single most useful change for next week, based only on the facts given. No praise padding, no invented facts.',
        ].join("\n"),
        situation: [`Done this week (${done.length}): ${categorySplit(done) || "none"}`, `Overdue now: ${overdue}`, `Open: ${open.length}`].join("\n"),
      },
      light: true,
    });
  } catch (err) {
    console.error("Coaching note: AI failed; using the rule", err);
  }
  return acceptAiSuggestion(raw) ?? ruleSuggestion(done, overdue);
}
