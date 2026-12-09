import type { Env, WorkState } from "../../types";
import type { ActionDefinition } from "../../hats/actionRegistry";
import type { HatManifest, UnitManifest } from "../unitManifest";
import * as taskManager from "./taskManager";
import * as taskWrites from "./taskWrites";
import * as taskImport from "./taskImport";
import * as delivery from "./delivery";
import * as goalPlan from "./goalPlan";
import { OFFER_DONE_TASKS, OFFER_NUDGES, OFFER_WEEKLY_TASKS, TASK_CALLBACK_PREFIX, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import type { TaskDraft } from "./operationsState";

/**
 * The Operations Unit's manifest (Martin, 2026-12-08: Operations is a real
 * organizational Unit). The canonical definition is the Notion Unit page
 * "Operations" (ENIG HQ / 2. Organization); this manifest declares only what
 * is built in the Runtime.
 *
 * Built today: the Task Management Specialization's one Hat, Task Manager,
 * with one read Action (`list_open`, Stage 1) and two approval-gated write
 * Actions (`add_task`, `update_task`, Stage 2). Not declared here:
 *   - the Chief of Staff Specialization's "ENIG" Hat, which runs as ENIG's own
 *     conversation (src/chat.ts, src/enigSuggestion.ts), outside the Action
 *     Registry, exactly as before this manifest existed;
 *   - Result Verification, a machinery responsibility performed by a Machinery
 *     Worker, which is not a Hat (see the Notion Unit page).
 *
 * Messages in the Tasks stream (TASKS_TOPIC_ID) are addressed to the Task
 * Manager by src/router.ts; "Operations, ..." or "Task Manager, ..." in the
 * Workspace stream reach it the same way any Unit or Hat is addressed. With
 * one Hat, Organization resolution is structural. `hat_action_decision` is
 * business_sensitive / TOKEN_SAFE_RUNTIME (Martin, 2026-12-08); the intake
 * classification task is never called and stays unclassified (fail closed).
 */
type TaskManagerAction = "list_open" | "add_task" | "update_task" | "import_tasks" | "prioritise" | "delivery" | "plan_goal" | "hand_off";

/**
 * Each Action applies when the request names it (`requested_action`). In the
 * Tasks stream the fixed command words (taskCommandFor below: add / done /
 * move / list ...) name it with no AI; any other message is interpreted by
 * `operations.hat_action_decision`, and if that is blocked Martin is shown the
 * command words instead (Martin, 2026-12-08, option 1).
 */
const named = (action: TaskManagerAction) => ({
  mode: "all" as const,
  conditions: [{ source: "work" as const, field: "requested_action" as const, operator: "equals" as const, value: action }],
});

const taskManagerActions: ActionDefinition<TaskManagerAction>[] = [
  {
    name: "list_open",
    responsibility: "task_management",
    consequence: "read",
    requiresApproval: false,
    applicability: named("list_open"),
    description:
      "List Martin's open tasks from the Tasks database, grouped Overdue / Due today / Next 7 days / Later / No due date. Read-only: writes nothing and calls no AI provider.",
  },
  {
    name: "prioritise",
    responsibility: "task_management",
    consequence: "read",
    requiresApproval: false,
    applicability: named("prioritise"),
    description:
      "Suggest what Martin should do first: his open tasks in order, each with a short reason (overdue, due soon, priority). Read-only: changes nothing.",
  },
  {
    name: "delivery",
    responsibility: "task_management",
    consequence: "read",
    requiresApproval: false,
    applicability: named("delivery"),
    description:
      "Count what Martin delivered in a month (this month, or \"last month\"): tasks marked Done, per category, split into statics, videos and other work, ready for an invoice. Read-only.",
  },
  {
    name: "plan_goal",
    responsibility: "task_management",
    consequence: "write",
    requiresApproval: true,
    applicability: named("plan_goal"),
    description:
      "Break a goal Martin sends (e.g. \"plan: outbound campaign for restaurants by 18 Dec\") into ordered steps with due dates up to the deadline, filed under ENIG, shown on one list and saved only when Martin approves it.",
  },
  {
    name: "hand_off",
    responsibility: "task_management",
    consequence: "write",
    requiresApproval: true,
    applicability: named("hand_off"),
    description:
      "Hand one of Martin's listed tasks (by its number) to another Unit or Hat: shows the exact text and where it goes, and only on Martin's approval starts that work in Workspace as if he had typed it there, then marks the task In progress. Text containing contact details or company names is refused.",
  },
  {
    name: "add_task",
    responsibility: "task_management",
    consequence: "write",
    requiresApproval: true,
    applicability: named("add_task"),
    description:
      "Add a new task to the Tasks database: keeps what Martin's message says, asks for the name, due date, priority, category and comments one at a time, shows the final draft, and saves it only when Martin taps Save.",
  },
  {
    name: "update_task",
    responsibility: "task_management",
    consequence: "write",
    requiresApproval: true,
    applicability: named("update_task"),
    description:
      "Change one of Martin's open tasks -- mark it done or in progress, move its due date, or set its priority -- shown on a card and saved only when Martin taps Save.",
  },
  {
    name: "import_tasks",
    responsibility: "task_management",
    consequence: "write",
    requiresApproval: true,
    applicability: named("import_tasks"),
    description:
      "Add tasks from a Google Sheet or Doc Martin links to (e.g. a social media calendar): reads only that file, read-only, finds the tasks for the period he names, and goes through them one at a time with the guided questions, saving each only when Martin taps Save.",
  },
];

/** The fixed command words of the Tasks stream: the first word(s) of a message name the Action, with no AI. Undefined when none matches. */
export function taskCommandFor(text: string): TaskManagerAction | undefined {
  const t = text.trim();
  // A Google Sheet or Doc link means "tasks from this file", whatever words come with it.
  if (/https?:\/\/docs\.google\.com\/(?:spreadsheets|document)\/d\//i.test(t)) return "import_tasks";
  if (/^(?:prioriti[sz]e|priorities|what should i (?:do|work on)|what(?:'?s| is) (?:next|first)|what first|focus|plan my day)\b/i.test(t)) return "prioritise";
  if (/^(?:delivered|deliveries|delivery(?:\s+count)?|invoice(?:\s+summary)?|monthly\s+(?:count|summary)|what\s+(?:did|have)\s+i\s+(?:deliver|done|complete|finish))/i.test(t)) return "delivery";
  if (/^plan\b/i.test(t)) return "plan_goal";
  if (/^hand(?:\s*off)?\b/i.test(t)) return "hand_off";
  if (/^(?:list|show|open tasks|tasks|what'?s open|what is open)\b/i.test(t)) return "list_open";
  if (/^(?:add|new|todo|to-do|task)\b/i.test(t)) return "add_task";
  if (/^(?:done|mark|move|update|change|set|complete|finish(?:ed)?)\b/i.test(t)) return "update_task";
  return undefined;
}

/** Shown when no command word matched and the AI could not say which Action a message needs. */
export const TASK_COMMAND_HINT =
  'Start your message with one of: "add …" (new task), "done 2" / "move … to Friday" (change a task), "list" (open tasks), "what should I do first?" or "delivered" (this month\'s count). Or send a Google Sheet or Doc link to add tasks from it.';

async function taskManagerReadHandler(env: Env, actionName: TaskManagerAction, text: string): Promise<string> {
  switch (actionName) {
    case "list_open":
      // Resolved at call time: taskManager.ts may still be loading when this module is evaluated.
      return taskManager.listOpenTasks(env);
    case "prioritise":
      return taskManager.prioritiseTasks(env);
    case "delivery":
      return delivery.deliverySummary(env, text);
    default:
      throw new Error(`${String(actionName)}: not a read action declared by the Task Manager Hat.`);
  }
}

async function taskManagerEntryHandler(env: Env, state: WorkState, actionName: TaskManagerAction, text: string): Promise<WorkState> {
  switch (actionName) {
    case "add_task":
      return taskWrites.handleAddTaskRequest(env, state, text);
    case "update_task":
      return taskWrites.handleUpdateTaskRequest(env, state, text);
    case "import_tasks":
      return taskImport.handleImportTasksRequest(env, state, text);
    case "plan_goal":
      return goalPlan.handlePlanGoalRequest(env, state, text);
    case "hand_off":
      return taskWrites.handleHandOffRequest(env, state, text);
    default:
      throw new Error(`${actionName}: not a write action declared by the Task Manager Hat.`);
  }
}

const taskManagerHat: HatManifest<TaskManagerAction> = {
  name: TASK_MANAGER_HAT_NAME,
  specialization: "Task Management",
  responsibility:
    "Capture, track and prioritise Martin's own tasks in the Tasks database, writing only on Martin's approval; performs none of the tasks themselves.",
  actions: taskManagerActions,
  responsibilityId: "task_management",
  readHandler: taskManagerReadHandler,
  entryHandler: taskManagerEntryHandler,
  awaitingHandlers: {
    task_edit: (env, state, text) => taskWrites.handleTaskEditReply(env, state, text),
    task_field: (env, state, text) => taskWrites.handleTaskFieldReply(env, state, text),
    handoff_text: (env, state, text) => taskWrites.handleHandOffTextReply(env, state, text),
  },
  // Resolved at call time, like the handlers above.
  callbackHandlers: {
    [TASK_CALLBACK_PREFIX]: (env, state, approved, value) =>
      // The "Plan outbound for next week" button of the Friday wrap-up starts the goal planner on this Work.
      value === "gap_plan" ? goalPlan.handlePlanGoalRequest(env, state, "plan: outbound outreach for next week") : taskWrites.handleTaskCardTap(env, state, approved, value),
  },
};

export const operationsManifest: UnitManifest = {
  unit: "Operations",
  hats: {
    [taskManagerHat.name]: taskManagerHat,
  },
  operations: {
    /** The Sunday offer of next week's calendar posts (weeklyCalendars.ts), run on the Work created for it. */
    [OFFER_WEEKLY_TASKS]: {
      run: async (env, state, input: { items: TaskDraft[]; intro: string; existing?: { name: string }[] }) => ({
        state: await taskWrites.offerWeeklyTasks(env, state, input.items, input.intro, input.existing),
        result: true,
      }),
      failed: false,
    },
    /** The morning plan's and evening wrap-up's message with one-tap buttons (coach.ts), run on the Work created for it. */
    [OFFER_NUDGES]: {
      run: async (env, state, input: { text: string; items: Parameters<typeof taskWrites.offerNudges>[3]; gap?: boolean }) => ({
        state: await taskWrites.offerNudges(env, state, input.text, input.items, input.gap),
        result: true,
      }),
      failed: false,
    },
    /** The evening Drive check's offer to mark tasks done (doneCheck.ts), run on the Work created for it. */
    [OFFER_DONE_TASKS]: {
      run: async (env, state, input: { items: Parameters<typeof taskWrites.offerDoneTasks>[2]; message: string }) => ({
        state: await taskWrites.offerDoneTasks(env, state, input.items, input.message),
        result: true,
      }),
      failed: false,
    },
  },
  intakeClassificationTaskId: "operations.intake_classification",
  intakeIntroLine: "You route incoming Operations requests for ENIG to one of its Hats: Task Manager (Martin's own task list).",
  actionClassificationTaskId: "operations.hat_action_decision",
};
