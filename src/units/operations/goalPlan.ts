import type { Env, WorkState } from "../../types";
import { generate } from "../../ai";
import { getGovernance } from "../../governance";
import { sendHatMessage } from "../../telegram";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { localDate, taskTimeZone } from "./taskManager";
import { TASK_MANAGER_DEFINITION_PAGE_ID, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import { offerWeeklyTasks, parseDue } from "./taskWrites";
import type { TaskDraft } from "./operationsState";

/**
 * Break a goal into steps (Martin, 2026-12-10: "tasks I can perform in creating
 * portfolio and doing sales work"). He sends e.g.
 *   plan: outbound campaign for restaurants by 18 Dec
 * and gets a short list of ordered steps, each with a due date spread up to
 * the deadline, filed under ENIG, on the one list every other offer uses
 * (✅ Save all / ⏭ Go through them / ❌ Not now). Nothing is written without
 * that approval.
 *
 * The AI (`operations.task_plan`) drafts the steps; if it is blocked or its
 * answer isn't a clean list, a fixed checklist for the kind of goal
 * (outbound / portfolio / anything else) is used instead.
 */

/** Days to finish when the goal names no deadline. */
export const DEFAULT_PLAN_DAYS = 14;
export const MAX_PLAN_STEPS = 8;

const COMMAND = /^\s*plan\b[\s:,\-–—]*/i;

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** The goal in Martin's words and the deadline he gave, if any. Pure. */
export function parseGoal(text: string, today: string): { goal: string; deadline?: string } {
  const body = text.replace(COMMAND, "");
  const due = parseDue(body, today);
  const goal = due.rest.replace(/\s+/g, " ").replace(/^[\s,;:.\-–—]+|[\s,;:\-–—]+$/g, "").trim();
  return { goal, deadline: due.due };
}

/** A fixed checklist for the kind of goal. Pure. */
export function fixedSteps(goal: string): string[] {
  const short = goal.length > 50 ? `${goal.slice(0, 49).trimEnd()}…` : goal;
  if (/\b(outbound|outreach|prospect|cold|campaign|leads?|sales|pitch)\b/i.test(goal)) {
    return [`Build the target list — ${short}`, "Draft the outreach message", "Send the first batch", "Follow up with replies", "Review results and plan the next batch"];
  }
  if (/\b(portfolio|case study|sample|showcase|project page|website)\b/i.test(goal)) {
    return [`Choose the piece and outline it — ${short}`, "Draft it", "Review and polish", "Publish it"];
  }
  return [`Plan the work — ${short}`, "Do the main work", "Review it", "Finish and send"];
}

interface AiPlan {
  steps?: unknown;
}

/** Validates the AI's steps: 2-8 short strings, each used once. Anything else means they aren't used. Pure. */
export function acceptAiSteps(raw: AiPlan | null): string[] | null {
  if (!raw || !Array.isArray(raw.steps)) return null;
  const steps: string[] = [];
  for (const item of raw.steps as unknown[]) {
    const name = typeof item === "string" ? item.replace(/\s+/g, " ").trim() : "";
    if (!name || name.length > 120 || steps.some((s) => s.toLowerCase() === name.toLowerCase())) return null;
    steps.push(name);
  }
  return steps.length >= 2 && steps.length <= MAX_PLAN_STEPS ? steps : null;
}

/** Spreads steps from tomorrow to the deadline, evenly, the last on the deadline. Pure. */
export function planItems(steps: string[], today: string, deadline: string): TaskDraft[] {
  const end = deadline > today ? deadline : addDays(today, 1);
  const span = Math.max(1, daysBetween(today, end));
  return steps.map((name, i) => ({
    name,
    due: addDays(today, Math.min(span, Math.max(1, Math.round(((i + 1) * span) / steps.length)))),
    category: "ENIG",
    priority: "Medium",
  }));
}

/** plan_goal's entry: draft the steps and offer them on the usual list. Writes nothing. */
export async function handlePlanGoalRequest(env: Env, state: WorkState, text: string, now: Date = new Date()): Promise<WorkState> {
  const stop = async (message: string) => {
    state.stage = "cancelled";
    await sendHatMessage(env, { chatId: state.chatId, threadId: state.threadId, hat: TASK_MANAGER_HAT_NAME, workId: state.workId }, message);
    return state;
  };
  if (!env.TASKS_DATA_SOURCE_ID) return stop("The Tasks database isn't configured for this worker, so nothing was planned.");
  if (!(await getGovernance(env, TASK_MANAGER_DEFINITION_PAGE_ID, "Operations — Task Manager"))) {
    return stop("I couldn't read the Task Manager's definition in Notion (Operations — Task Manager), so nothing was planned. Try again shortly.");
  }
  const today = localDate(now, taskTimeZone(env));
  const { goal, deadline } = parseGoal(text, today);
  if (!goal) return stop('Tell me the goal, e.g. "plan: outbound campaign for restaurants by 18 Dec". Nothing was planned.');
  const end = deadline ?? addDays(today, DEFAULT_PLAN_DAYS);

  let raw: AiPlan | null = null;
  try {
    raw = await generate<AiPlan>(env, {
      taskId: "operations.task_plan",
      mode: "json",
      parts: {
        persona: [
          "You break one goal of Martin's into a short, ordered list of concrete steps for a solo consultant (his consultancy: portfolio pieces and outbound sales).",
          `Today is ${today}; the goal is due ${end}.`,
          `Reply with JSON only: {"steps": [string]} with 3 to ${MAX_PLAN_STEPS} steps, in the order to do them.`,
          "Each step: a short imperative task name under 12 words that stands on its own (e.g. \"Draft the outreach message\"). Do not invent names, numbers or facts he did not give.",
        ].join("\n"),
        situation: goal,
      },
      light: true,
    });
  } catch (err) {
    console.error("Task Manager plan_goal: AI failed; using the fixed checklist", err);
  }
  const aiSteps = acceptAiSteps(raw);
  const steps = aiSteps ?? fixedSteps(goal);
  const items = planItems(steps, today, end);
  const intro = [
    `🧭 *Plan — ${escapeTelegramMarkdown(goal.length > 60 ? `${goal.slice(0, 59).trimEnd()}…` : goal)}*`,
    `${steps.length} steps, ENIG, finishing ${new Date(`${items[items.length - 1]!.due}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}${aiSteps ? "" : " · standard checklist (the AI wasn't available)"}`,
  ].join("\n");
  return offerWeeklyTasks(env, state, items, intro);
}
