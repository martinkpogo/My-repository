/**
 * The Operations Unit's slice of a Work's saved state (`WorkState.operations`),
 * kept here so the Unit can change it without touching the shared Work shape.
 */

/** A task draft waiting for Martin's ✅ on its card. Nothing is written to Notion until he approves it. */
export type PendingTask =
  | { kind: "create"; name: string; due?: string; priority?: string; notes?: string }
  | {
      kind: "update";
      pageId: string;
      name: string;
      /** What the row showed when the card was sent, so a change made since is caught before writing. */
      before: { status: string; due?: string; priority?: string };
      changes: { status?: string; due?: string; priority?: string };
    };

export interface OperationsWorkState {
  pendingTask?: PendingTask;
}
