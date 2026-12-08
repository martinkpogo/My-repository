import type { Env, WorkState } from "../../types";
import type { ActionDefinition } from "../../hats/actionRegistry";
import type { HatManifest, UnitManifest } from "../unitManifest";
import * as taskManager from "./taskManager";
import { TASK_MANAGER_HAT_NAME } from "./taskManagerNames";

/**
 * The Operations Unit's manifest (Martin, 2026-12-08: Operations is a real
 * organizational Unit). The canonical definition is the Notion Unit page
 * "Operations" (ENIG HQ / 2. Organization); this manifest declares only what
 * is built in the Runtime.
 *
 * Built today: the Task Management Specialization's one Hat, Task Manager,
 * with one read Action (`list_open`, Stage 1). Not declared here:
 *   - the Chief of Staff Specialization's "ENIG" Hat, which runs as ENIG's own
 *     conversation (src/chat.ts, src/enigSuggestion.ts), outside the Action
 *     Registry, exactly as before this manifest existed;
 *   - Result Verification, a machinery responsibility performed by a Machinery
 *     Worker, which is not a Hat (see the Notion Unit page).
 *
 * Messages in the Tasks stream (TASKS_TOPIC_ID) are addressed to the Task
 * Manager by src/router.ts; "Operations, ..." or "Task Manager, ..." in the
 * Workspace stream reach it the same way any Unit or Hat is addressed. With
 * one Hat and one Action, resolution is structural: neither classification
 * task below is ever called, and both are registered unclassified (fail
 * closed) until Martin records a sensitivity decision for them.
 */
type TaskManagerAction = "list_open";

const taskManagerActions: ActionDefinition<TaskManagerAction>[] = [
  {
    name: "list_open",
    responsibility: "task_management",
    consequence: "read",
    requiresApproval: false,
    applicability: {
      mode: "any",
      conditions: [{ source: "work", field: "origin", operator: "equals", value: "direct_request" }],
    },
    description:
      "List Martin's open tasks from the Tasks database, grouped Overdue / Due today / Next 7 days / Later / No due date. Read-only: writes nothing and calls no AI provider.",
  },
];

async function taskManagerReadHandler(env: Env, actionName: TaskManagerAction, _text: string): Promise<string> {
  switch (actionName) {
    case "list_open":
      // Resolved at call time: taskManager.ts may still be loading when this module is evaluated.
      return taskManager.listOpenTasks(env);
    default:
      throw new Error(`${String(actionName)}: not a read action declared by the Task Manager Hat.`);
  }
}

/** Task Manager declares no "internal"/"write" Action yet (Stage 2). Fails closed rather than silently no-opping. */
async function taskManagerEntryHandler(_env: Env, _state: WorkState, actionName: TaskManagerAction): Promise<WorkState> {
  throw new Error(`${actionName}: Task Manager declares no write or internal action yet -- adding and changing tasks is not built.`);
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
  awaitingHandlers: {},
};

export const operationsManifest: UnitManifest = {
  unit: "Operations",
  hats: {
    [taskManagerHat.name]: taskManagerHat,
  },
  intakeClassificationTaskId: "operations.intake_classification",
  intakeIntroLine: "You route incoming Operations requests for ENIG to one of its Hats: Task Manager (Martin's own task list).",
  actionClassificationTaskId: "operations.hat_action_decision",
};
