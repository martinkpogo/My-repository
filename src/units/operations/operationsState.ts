/**
 * The Operations Unit's slice of a Work's saved state (`WorkState.operations`),
 * kept here so the Unit can change it without touching the shared Work shape.
 */

/** A detail of a new task the guided add asks for. */
export type TaskField = "name" | "due" | "priority" | "category" | "notes";

/** A new task being put together. Every field is optional until the final draft. */
export interface TaskDraft {
  name?: string;
  /** "YYYY-MM-DD". */
  due?: string;
  priority?: string;
  category?: string;
  notes?: string;
}

/** A task draft waiting for Martin's ✅ on its card. Nothing is written to Notion until he approves it. */
export type PendingTask =
  | ({ kind: "create"; name: string } & Omit<TaskDraft, "name">)
  | {
      kind: "update";
      pageId: string;
      name: string;
      /** What the row showed when the card was sent, so a change made since is caught before writing. */
      before: { status: string; due?: string; priority?: string };
      changes: { status?: string; due?: string; priority?: string };
    };

/** The guided add's progress: the draft so far, the details already settled, and the question waiting for an answer. */
export interface TaskGuide {
  draft: TaskDraft;
  asked: TaskField[];
  current?: TaskField;
  /** Set when Martin is changing one detail from the final draft's ✏️: answer it, then show the draft again. */
  returnToCard?: boolean;
}

export interface OperationsWorkState {
  pendingTask?: PendingTask;
  guide?: TaskGuide;
}
