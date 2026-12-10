import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { acceptAiDraft, draftTaskByRules, extractQuoted, handleAddTaskRequest, handleTaskCardTap, handleTaskFieldReply, handleUpdateTaskRequest, matchTask, parseCategory, parseDue, parseTaskChange } from "./taskWrites";
import { operationsManifest, taskCommandFor, TASK_COMMAND_HINT } from "./operationsManifest";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";
import { resolveUnitRequest } from "../dispatch";
import { NO_ACTION_SKILLS } from "../../platform/skillRegistry";

/**
 * Task Manager, Stage 2: add and change tasks, each written only on Martin's ✅.
 * 2026-12-08 is a Tuesday.
 */

const TODAY = "2026-12-08";
const NOW = new Date(`${TODAY}T09:00:00Z`);
const GROUP = -1004435157576;
const TASKS_TOPIC = 2456;
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";

function kv(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed));
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async () => ({ keys: [], list_complete: true }),
  };
}

function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    MARTIN_TELEGRAM_USER_ID: "123456",
    TELEGRAM_GROUP_CHAT_ID: String(GROUP),
    WORKSPACE_TOPIC_ID: "604",
    TASKS_TOPIC_ID: String(TASKS_TOPIC),
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    // The Hat definition is already cached, so getGovernance reads it without Notion.
    STATE_KV: kv({ [`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`]: "task_manager:\n  purpose: test" }) as any,
    ...overrides,
  } as Env;
}

function workState(actionName: "add_task" | "update_task"): WorkState {
  return { workId: "w1", chatId: GROUP, threadId: TASKS_TOPIC, unit: "Operations", hat: "Task Manager", actionName, stage: "new" } as WorkState;
}

function taskPage(id: string, name: string, status: string, due?: string, priority?: string) {
  return {
    id,
    parent: { type: "data_source_id", data_source_id: TASKS_DS },
    properties: {
      "Task name": { title: [{ plain_text: name }] },
      Status: { status: { name: status } },
      Due: { date: due ? { start: due } : null },
      Priority: { select: priority ? { name: priority } : null },
    },
  };
}

interface Log {
  urls: string[];
  sends: { message_thread_id?: number; text: string; reply_markup?: any }[];
  notion: { method: string; url: string; body: any }[];
}

/** Telegram succeeds; Notion is answered by `notion`; any other host (an AI provider) is refused, as a blocked call would be. */
function mockFetch(t: any, notion: (method: string, url: string, body: any) => any): Log {
  const log: Log = { urls: [], sends: [], notion: [] };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    log.urls.push(u);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (u.includes("api.telegram.org")) {
      if (u.endsWith("/sendMessage")) log.sends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (u.includes("api.notion.com")) {
      const method = init?.method ?? "GET";
      log.notion.push({ method, url: u, body });
      return new Response(JSON.stringify(notion(method, u, body)), { status: 200 });
    }
    throw new Error(`blocked: ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return log;
}

/** Writes to the Tasks database (Activity Log entries are not task writes). */
const writes = (log: Log) =>
  log.notion.filter((c) => (c.method === "POST" && c.url.endsWith("/pages") && c.body?.parent?.data_source_id === TASKS_DS) || c.method === "PATCH");

// --- command words and parsing ----------------------------------------------

test("Task Manager S2: command words name the Action with no AI; anything else is left to interpretation", () => {
  assert.strictEqual(taskCommandFor("add: call the printer"), "add_task");
  assert.strictEqual(taskCommandFor("New task review the deck"), "add_task");
  assert.strictEqual(taskCommandFor("done: call the printer"), "update_task");
  assert.strictEqual(taskCommandFor("mark call the printer done"), "update_task");
  assert.strictEqual(taskCommandFor("move call the printer to Friday"), "update_task");
  assert.strictEqual(taskCommandFor("list"), "list_open");
  assert.strictEqual(taskCommandFor("what's open?"), "list_open");
  assert.strictEqual(taskCommandFor("I need to remember the printer"), undefined);
  assert.strictEqual(taskCommandFor("address the printer issue"), undefined, "a word that only starts with a command word is not one");
});

test("Task Manager S2: due dates -- weekdays are the next one after today, past day-months roll to next year, nonsense is ignored", () => {
  assert.strictEqual(parseDue("on Tuesday", TODAY).due, "2026-12-15", "today's own weekday means next week");
  assert.strictEqual(parseDue("by wed", TODAY).due, "2026-12-09");
  assert.strictEqual(parseDue("Dec 20", TODAY).due, "2026-12-20");
  assert.strictEqual(parseDue("2027-02-01", TODAY).due, "2027-02-01");
  assert.strictEqual(parseDue("31 Feb", TODAY).due, undefined);
  assert.strictEqual(parseDue("no date here", TODAY).due, undefined);
});

test("Task Manager S2: a change names its task and what to change", () => {
  assert.deepStrictEqual(parseTaskChange("mark send the invoice done", TODAY), { reference: "send the invoice", changes: { status: "Done" } });
  assert.deepStrictEqual(parseTaskChange("done: send the invoice", TODAY), { reference: "send the invoice", changes: { status: "Done" } });
  assert.deepStrictEqual(parseTaskChange("move send the invoice to Friday", TODAY), { reference: "send the invoice", changes: { due: "2026-12-11" } });
  assert.deepStrictEqual(parseTaskChange("mark send the invoice in progress, high", TODAY), {
    reference: "send the invoice",
    changes: { status: "In progress", priority: "High" },
  });
});

test("Task Manager S2: a task is matched only when exactly one open task fits", () => {
  const tasks = [{ name: "Send invoice to Acme" }, { name: "Send invoice to Kofi" }, { name: "Call printer" }];
  assert.strictEqual(matchTask(tasks, "call printer").match?.name, "Call printer");
  assert.strictEqual(matchTask(tasks, "send invoice").match, undefined);
  assert.strictEqual(matchTask(tasks, "send invoice").candidates.length, 2);
  assert.strictEqual(matchTask(tasks, "acme").match?.name, "Send invoice to Acme");
  assert.strictEqual(matchTask(tasks, "").match, undefined);
});

// --- manifest ----------------------------------------------------------------

test("Task Manager S2: the Hat declares list_open (read) and approval-gated writes, each applying only when named", () => {
  const hat = operationsManifest.hats["Task Manager"];
  assert.deepStrictEqual(
    hat.actions.map((a: any) => [a.name, a.consequence, a.requiresApproval]),
    [["list_open", "read", false], ["prioritise", "read", false], ["delivery", "read", false], ["plan_goal", "write", true], ["hand_off", "write", true], ["add_task", "write", true], ["update_task", "write", true], ["import_tasks", "write", true]],
  );
  for (const a of hat.actions) {
    assert.deepStrictEqual(a.applicability.conditions, [{ source: "work", field: "requested_action", operator: "equals", value: a.name }]);
  }
  assert.ok(hat.callbackHandlers?.taskcard, "the card's buttons are declared");
  assert.ok(hat.awaitingHandlers.task_edit, "the ✏️ reply is declared");
});

test("Task Manager S2: the entry handler refuses list_open, which is a read", async () => {
  const hat = operationsManifest.hats["Task Manager"];
  await assert.rejects(() => hat.entryHandler(fakeEnv(), workState("add_task"), "list_open", "list", NO_ACTION_SKILLS), /not a write action/);
});

// --- routing -----------------------------------------------------------------

test("Task Manager S2: a command word resolves to the write Action with no AI call, for the caller to start the Work", async (t) => {
  const log = mockFetch(t, () => ({}));
  const result = await resolveUnitRequest(fakeEnv(), operationsManifest, { chatId: GROUP, threadId: TASKS_TOPIC }, "add: call the printer", "Task Manager", "thread", {
    requestedAction: taskCommandFor("add: call the printer"),
    clarifyHint: TASK_COMMAND_HINT,
  });
  assert.strictEqual(result.kind, "continue");
  assert.strictEqual((result as any).actionName, "add_task");
  assert.ok(log.urls.every((u) => u.includes("api.telegram.org") || u.includes("api.notion.com")), "no AI provider was called");
  assert.strictEqual(writes(log).length, 0);
});

test("Task Manager S2: with no command word and the AI blocked, Martin gets the command words in the Tasks topic", async (t) => {
  const log = mockFetch(t, () => ({}));
  const result = await resolveUnitRequest(fakeEnv(), operationsManifest, { chatId: GROUP, threadId: TASKS_TOPIC }, "hmm the printer thing", "Task Manager", "thread", {
    requestedAction: taskCommandFor("hmm the printer thing"),
    clarifyHint: TASK_COMMAND_HINT,
  });
  assert.strictEqual(result.kind, "handled");
  const reply = log.sends.find((m) => m.text.includes("Start your message with one of"));
  assert.ok(reply, "the hint was sent");
  assert.strictEqual(reply!.message_thread_id, TASKS_TOPIC);
  assert.strictEqual(writes(log).length, 0);
});

// --- add_task ----------------------------------------------------------------

test("Task Manager S2: add_task fails closed with no draft when the Hat definition can't be read", async (t) => {
  const log = mockFetch(t, () => {
    throw new Error("notion down");
  });
  const state = await handleAddTaskRequest(fakeEnv({ STATE_KV: kv() as any }), workState("add_task"), "add: x", NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /couldn't read the Task Manager's definition/);
  assert.strictEqual(state.operations?.pendingTask, undefined);
});

// --- update_task -------------------------------------------------------------

test("Task Manager S2: update_task finds the one open task and shows the change on a card, writing nothing", async (t) => {
  const log = mockFetch(t, () => ({ results: [taskPage("p1", "Send invoice", "Not started", "2026-12-09"), taskPage("p2", "Call printer", "Not started")] }));
  const state = await handleUpdateTaskRequest(fakeEnv(), workState("update_task"), "move send invoice to Friday", NOW);
  assert.strictEqual(state.stage, "awaiting_task_approval");
  assert.deepStrictEqual(state.operations?.pendingTask, {
    kind: "update",
    pageId: "p1",
    name: "Send invoice",
    before: { status: "Not started", due: "2026-12-09", priority: undefined },
    changes: { due: "2026-12-11" },
  });
  assert.match(log.sends.at(-1)!.text, /Due: Wed, 9 Dec 2026 → Fri, 11 Dec 2026/);
  assert.strictEqual(writes(log).length, 0);
  assert.ok(log.urls.every((u) => u.includes("api.telegram.org") || u.includes("api.notion.com")), "no AI");
});

test("Task Manager S2: update_task stops when the name fits several tasks, or none", async (t) => {
  const log = mockFetch(t, () => ({ results: [taskPage("p1", "Send invoice A", "Not started"), taskPage("p2", "Send invoice B", "Not started")] }));
  let state = await handleUpdateTaskRequest(fakeEnv(), workState("update_task"), "done: send invoice", NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /More than one open task matches/);
  state = await handleUpdateTaskRequest(fakeEnv(), workState("update_task"), "done: water the plants", NOW);
  assert.match(log.sends.at(-1)!.text, /couldn't find an open task/);
  assert.strictEqual(writes(log).length, 0);
});

test("Task Manager S2: ✅ on a change re-reads the task, updates only the changed property, and reads it back", async (t) => {
  let current = taskPage("p1", "Send invoice", "Not started");
  const log = mockFetch(t, (method) => {
    if (method === "PATCH") current = taskPage("p1", "Send invoice", "Done");
    return method === "POST" ? { results: [current] } : current;
  });
  let state = await handleUpdateTaskRequest(fakeEnv(), workState("update_task"), "mark send invoice done", NOW);
  state = await handleTaskCardTap(fakeEnv(), state, true, "approve");
  const patch = log.notion.find((c) => c.method === "PATCH")!;
  assert.match(patch.url, /\/pages\/p1$/);
  assert.deepStrictEqual(patch.body.properties, { Status: { status: { name: "Done" } } });
  assert.strictEqual(state.stage, "complete");
  assert.match(log.sends.at(-1)!.text, /✅ Updated/);
});

test("Task Manager S2: a task edited after the card was sent is not overwritten", async (t) => {
  let current = taskPage("p1", "Send invoice", "Not started");
  const log = mockFetch(t, (method) => (method === "POST" ? { results: [current] } : current));
  let state = await handleUpdateTaskRequest(fakeEnv(), workState("update_task"), "mark send invoice done", NOW);
  current = taskPage("p1", "Send invoice", "In progress");
  state = await handleTaskCardTap(fakeEnv(), state, true, "approve");
  assert.strictEqual(log.notion.filter((c) => c.method === "PATCH").length, 0);
  assert.match(log.sends.at(-1)!.text, /edited after the card was sent/);
});

// --- guided add (Martin, 2026-12-08) -----------------------------------------

const buttonsOf = (m: { reply_markup?: any }) => (m.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data as string);
const tap = (state: WorkState, value: string) => handleTaskCardTap(fakeEnv(), state, value === "approve", value, NOW);
const reply = (state: WorkState, text: string) => handleTaskFieldReply(fakeEnv(), state, text, NOW);

test("Task Manager S3a: the no-AI draft keeps his words as the name and finds the date, priority and (outside a quoted name) category", () => {
  assert.deepStrictEqual(draftTaskByRules("add: send the invoice by Friday, high", TODAY), { name: "send the invoice", due: "2026-12-11", priority: "High", category: undefined });
  assert.deepStrictEqual(draftTaskByRules("add call the printer tomorrow", TODAY), { name: "call the printer", due: "2026-12-09", priority: undefined, category: undefined });
  assert.deepStrictEqual(draftTaskByRules("todo: renew domain on 3 Jan low priority", TODAY), { name: "renew domain", due: "2027-01-03", priority: "Low", category: undefined });
  assert.deepStrictEqual(draftTaskByRules('add "Call printer about the Friday banner" tomorrow, client work', TODAY), {
    name: "Call printer about the Friday banner",
    due: "2026-12-09",
    priority: undefined,
    category: "ENIG",
  });
  assert.deepStrictEqual(draftTaskByRules("add", TODAY), { name: undefined, due: undefined, priority: undefined, category: undefined });
});

test("Task Manager S3a: quoted text is the exact name -- straight, curly and single quotes, apostrophes left alone", () => {
  assert.strictEqual(extractQuoted('add "Review Kofi\'s deck" Friday').quoted, "Review Kofi's deck");
  assert.strictEqual(extractQuoted("add “Pay rent” tomorrow").quoted, "Pay rent");
  assert.strictEqual(extractQuoted("add 'Pay rent' tomorrow").quoted, "Pay rent");
  assert.strictEqual(extractQuoted("add Martin's rent tomorrow").quoted, undefined);
  assert.deepStrictEqual(parseTaskChange('done: "Pay rent"', TODAY), { reference: "Pay rent", changes: { status: "Done" } });
});

test("Task Manager S3a: categories are matched loosely to the four options", () => {
  assert.strictEqual(parseCategory("africon").category, "Africon");
  assert.strictEqual(parseCategory("Freelance").category, "ENIG");
  assert.strictEqual(parseCategory("client").category, "ENIG");
  assert.strictEqual(parseCategory("follow up").category, "Admin & follow-up");
  assert.strictEqual(parseCategory("admin").category, "Admin & follow-up");
  assert.strictEqual(parseCategory("personal").category, "Personal");
  assert.strictEqual(parseCategory("marketing").category, undefined);
});

test("Task Manager S3a: an AI suggestion is used only when well formed, and never keeps a leading 'add'", () => {
  assert.deepStrictEqual(acceptAiDraft({ name: "Add test task", due: "2026-12-11", priority: "high", category: "personal" }, TODAY), {
    name: "test task",
    due: "2026-12-11",
    priority: "High",
    category: "Personal",
  });
  assert.deepStrictEqual(acceptAiDraft({ name: "Send invoice", due: "Friday", priority: "urgent!", category: "Sales" }, TODAY), {
    name: "Send invoice",
    due: undefined,
    priority: undefined,
    category: undefined,
  });
  assert.strictEqual(acceptAiDraft({ name: "add" }, TODAY), null);
  assert.strictEqual(acceptAiDraft(null, TODAY), null);
});

test("Task Manager S3a: a bare 'add' asks name, due date, priority, category and comments one at a time, then shows the final draft -- writing nothing", async (t) => {
  const log = mockFetch(t, () => ({}));
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add", NOW);
  assert.match(log.sends.at(-1)!.text, /What's the task\?/);
  assert.strictEqual(state.awaiting, "task_field");
  state = await reply(state, "Call the printer");
  assert.match(log.sends.at(-1)!.text, /When is it due\?/);
  assert.deepStrictEqual(buttonsOf(log.sends.at(-1)!), ["taskcard:w1:due_today", "taskcard:w1:due_tomorrow", "taskcard:w1:due_week", "taskcard:w1:due_none", "taskcard:w1:cancel"]);
  state = await tap(state, "due_tomorrow");
  assert.match(log.sends.at(-1)!.text, /What priority\?/);
  state = await tap(state, "pri_High");
  assert.match(log.sends.at(-1)!.text, /Which category\?/);
  state = await tap(state, "cat_2");
  assert.match(log.sends.at(-1)!.text, /Any comments\?/);
  state = await reply(state, "Ask about the banner size");
  const card = log.sends.at(-1)!;
  assert.match(card.text, /New task — draft/);
  assert.match(card.text, /Name: Call the printer/);
  assert.match(card.text, /Due: Wed, 9 Dec 2026/);
  assert.match(card.text, /Priority: High/);
  assert.match(card.text, /Category: Admin & follow-up/);
  assert.match(card.text, /Comments: Ask about the banner size/);
  assert.deepStrictEqual(buttonsOf(card), ["taskcard:w1:approve", "taskcard:w1:edit", "taskcard:w1:reject"]);
  assert.strictEqual(state.stage, "awaiting_task_approval");
  assert.strictEqual(state.awaiting, undefined);
  assert.strictEqual(writes(log).length, 0, "nothing is written before ✅");
});

test("Task Manager S3a: details given up front are not asked again (AI blocked: drafted by rules)", async (t) => {
  const log = mockFetch(t, () => ({}));
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add: send the invoice by Friday, high", NOW);
  assert.match(log.sends.at(-1)!.text, /Which category\?/, "name, due and priority were already given");
  state = await reply(state, "freelance");
  state = await tap(state, "notes_skip");
  assert.deepStrictEqual(state.operations?.pendingTask, { kind: "create", name: "send the invoice", due: "2026-12-11", priority: "High", category: "ENIG", notes: undefined });
});

test("Task Manager S3a: an answer that can't be read is asked again; skip words leave a detail empty", async (t) => {
  const log = mockFetch(t, () => ({}));
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), 'add "Pay rent"', NOW);
  state = await reply(state, "sometime soon");
  assert.match(log.sends.at(-1)!.text, /I didn't catch a date\. When is it due\?/);
  state = await reply(state, "no date");
  state = await reply(state, "skip");
  state = await reply(state, "marketing");
  assert.match(log.sends.at(-1)!.text, /That isn't one of the categories\. Which category\?/);
  state = await reply(state, "personal");
  state = await reply(state, "skip");
  assert.deepStrictEqual(state.operations?.pendingTask, { kind: "create", name: "Pay rent", due: undefined, priority: undefined, category: "Personal", notes: undefined });
});

test("Task Manager S3a: a stale question button does nothing", async (t) => {
  const log = mockFetch(t, () => ({}));
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), 'add "Pay rent"', NOW);
  state = await tap(state, "due_none");
  state = await tap(state, "due_today");
  assert.match(log.sends.at(-1)!.text, /already been answered/);
  assert.strictEqual(state.operations?.guide?.draft.due, undefined);
});

test("Task Manager S3a: ❌ on a question cancels the add, writing nothing", async (t) => {
  const log = mockFetch(t, () => ({}));
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add", NOW);
  state = await tap(state, "cancel");
  assert.strictEqual(state.stage, "cancelled");
  assert.strictEqual(state.awaiting, undefined);
  assert.match(log.sends.at(-1)!.text, /Cancelled\. Nothing was saved\./);
  assert.strictEqual(writes(log).length, 0);
});

async function finalDraft(t: any, notion: (method: string, url: string, body: any) => any = () => ({})) {
  const log = mockFetch(t, notion);
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), '"Call Kofi at Acme" tomorrow high', NOW);
  state = await tap(state, "cat_2");
  state = await reply(state, "about the banner");
  return { log, state };
}

test("Task Manager S3a: ✏️ on the final draft changes one detail and shows the draft again, still writing nothing", async (t) => {
  const { log, state: drafted } = await finalDraft(t);
  let state = await tap(drafted, "edit");
  assert.match(log.sends.at(-1)!.text, /What do you want to change\?/);
  assert.ok(buttonsOf(log.sends.at(-1)!).includes("taskcard:w1:ed_due"));
  state = await tap(state, "ed_due");
  assert.match(log.sends.at(-1)!.text, /When is it due\?/);
  state = await reply(state, "Friday");
  assert.match(log.sends.at(-1)!.text, /New task — draft/);
  assert.match(log.sends.at(-1)!.text, /Due: Fri, 11 Dec 2026/);
  assert.match(log.sends.at(-1)!.text, /Category: Admin & follow-up/, "the other details are kept");
  assert.strictEqual(state.operations?.pendingTask?.kind, "create");
  assert.strictEqual(writes(log).length, 0);
});

test("Task Manager S3a: ✅ creates exactly the final draft -- name, due, priority, category, comments, source -- and reads it back", async (t) => {
  const saved = {
    ...taskPage("new-page", "Call Kofi at Acme", "Not started", "2026-12-09", "High"),
  } as any;
  saved.properties.Category = { select: { name: "Admin & follow-up" } };
  saved.properties.Notes = { rich_text: [{ plain_text: "about the banner" }] };
  const { log, state: drafted } = await finalDraft(t, () => saved);
  const state = await tap(drafted, "approve");
  const create = log.notion.find((c) => c.method === "POST" && c.url.endsWith("/pages") && c.body?.parent?.data_source_id === TASKS_DS)!;
  assert.deepStrictEqual(create.body.properties, {
    "Task name": { title: [{ text: { content: "Call Kofi at Acme" } }] },
    Status: { status: { name: "Not started" } },
    Source: { select: { name: "Telegram" } },
    Due: { date: { start: "2026-12-09" } },
    Priority: { select: { name: "High" } },
    Category: { select: { name: "Admin & follow-up" } },
    Notes: { rich_text: [{ text: { content: "about the banner" } }] },
  });
  assert.strictEqual(state.stage, "complete");
  assert.match(log.sends.at(-1)!.text, /✅ Saved/);
  assert.strictEqual(state.operations?.guide, undefined);
  const before = writes(log).length;
  await tap(state, "approve");
  assert.strictEqual(writes(log).length, before, "a second ✅ writes nothing");
});

test("Task Manager S3a: ❌ on the final draft writes nothing", async (t) => {
  const { log, state: drafted } = await finalDraft(t);
  const state = await tap(drafted, "reject");
  assert.strictEqual(state.stage, "cancelled");
  assert.strictEqual(writes(log).length, 0);
  assert.match(log.sends.at(-1)!.text, /Nothing was saved/);
});

test("Task Manager S3a: a failed write is reported, logged without the task name, and the draft stays usable", async (t) => {
  const { log, state: drafted } = await finalDraft(t, (method, url, body) => {
    if (method === "POST" && url.endsWith("/pages") && body?.parent?.data_source_id === TASKS_DS) throw new Error("boom");
    return {};
  });
  const state = await tap(drafted, "approve");
  assert.match(log.sends.at(-1)!.text, /write to the Tasks database failed/);
  assert.ok(state.operations?.pendingTask, "the draft is restaged for a retry");
  const logWrites = log.notion.filter((c) => c.body?.parent?.data_source_id === "activity-log-ds");
  assert.strictEqual(logWrites.length, 1, "the failure was logged");
  assert.ok(!JSON.stringify(logWrites).includes("Kofi") && !JSON.stringify(logWrites).includes("Acme"), "task names never reach the Activity Log");
});
