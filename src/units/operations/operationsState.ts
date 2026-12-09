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
  /** For a post from a calendar: the day it goes out, when that differs from the due date (the Sunday check's Friday). Never saved. */
  postDate?: string;
  /** For a post from a calendar: its Format cell (e.g. "Reel / Carousel"). Never saved. */
  format?: string;
  /** Martin's answer when the format was unclear ("Reel / Carousel"). Never saved. */
  formatChoice?: "static" | "video" | "both";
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

/**
 * Tasks found in a Google Sheet or Doc (Stage 3b), gone through one at a time
 * with the guided questions. `sameForAll` holds the answers Martin gave with a
 * "same for all remaining" button: those details are not asked again.
 */
export interface TaskImportQueue {
  /** The tasks not yet started, in order. */
  remaining: TaskDraft[];
  total: number;
  /** How many have been finished (saved or skipped), and how many of those were saved. */
  done: number;
  saved: number;
  sameForAll: { fields: TaskField[]; values: TaskDraft };
}

/** Calendar posts waiting for Martin to say Static, Video or Both before they are offered. */
export interface FormatQuestions {
  items: TaskDraft[];
  /** What happens once every unclear format is answered. */
  next: { kind: "import"; title?: string; label: string; leftOut: number; more: string } | { kind: "weekly"; intro: string };
  /** Task names already in Tasks, to leave out once the posts are split into Static/Video tasks. */
  existing?: { name: string }[];
}

/** A task being handed to another Unit/Hat in Workspace (Martin, 2026-12-10), waiting for his approval of the exact text. */
export interface PendingHandOff {
  pageId: string;
  name: string;
  before: { status: string; due?: string; priority?: string };
  /** Exactly what will be sent; Martin can edit it. */
  text: string;
  unit?: string;
  hat?: string;
  /** Where the Task Manager suggests it goes: indexes into the Hat list, each with a reason. */
  suggested?: { i: number; reason: string }[];
  /** Martin asked to see every Hat. */
  more?: boolean;
}

/** What a nudge button does to its task. */
export type NudgeAct = "done" | "today" | "tom" | "drop";

/** A task a morning or evening message flagged, with one-tap buttons. */
export interface NudgeItem {
  n: number;
  pageId: string;
  name: string;
  before: { status: string; due?: string; priority?: string };
  acts: NudgeAct[];
}

export interface OperationsWorkState {
  pendingTask?: PendingTask;
  guide?: TaskGuide;
  importQueue?: TaskImportQueue;
  formatQuestions?: FormatQuestions;
  /** The tasks the latest morning plan / wrap-up flagged. A button is Martin's approval of the exact change it names. */
  nudges?: { items: NudgeItem[]; gap?: boolean };
  handOff?: PendingHandOff;
  /** One change to several tasks picked by their list numbers ("done 1 3 4"), waiting for ✅. */
  pendingMany?: {
    items: { n: number; pageId: string; name: string; before: { status: string; due?: string; priority?: string } }[];
    changes: { status?: string; due?: string; priority?: string };
  };
  /** Lines waiting to go out with the next message (see taskWrites.ts say), so each step is one Telegram message. */
  notice?: string;
}
