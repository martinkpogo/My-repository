import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { acceptAiDraft, draftTaskByRules, handleAddTaskRequest, handleTaskCardTap, handleTaskEditReply, handleUpdateTaskRequest, matchTask, parseDue, parseTaskChange } from "./taskWrites";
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

test("Task Manager S2: the no-AI draft keeps his words as the name and finds the date and priority", () => {
  assert.deepStrictEqual(draftTaskByRules("add: send the invoice by Friday, high", TODAY), { name: "send the invoice", due: "2026-12-11", priority: "High" });
  assert.deepStrictEqual(draftTaskByRules("add call the printer tomorrow", TODAY), { name: "call the printer", due: "2026-12-09", priority: undefined });
  assert.deepStrictEqual(draftTaskByRules("todo: renew domain on 3 Jan low priority", TODAY), { name: "renew domain", due: "2027-01-03", priority: "Low" });
  assert.deepStrictEqual(draftTaskByRules("add: book venue urgent", TODAY), { name: "book venue", due: undefined, priority: "High" });
  assert.deepStrictEqual(draftTaskByRules("add tidy the drive", TODAY), { name: "tidy the drive", due: undefined, priority: undefined });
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

test("Task Manager S2: an AI suggestion is only used when well formed; bad dates and priorities are dropped", () => {
  assert.deepStrictEqual(acceptAiDraft({ name: "Send invoice", due: "2026-12-11", priority: "high" }, TODAY), { name: "Send invoice", due: "2026-12-11", priority: "High" });
  assert.deepStrictEqual(acceptAiDraft({ name: "Send invoice", due: "Friday", priority: "urgent!" }, TODAY), { name: "Send invoice", due: undefined, priority: undefined });
  assert.strictEqual(acceptAiDraft({ name: "" }, TODAY), null);
  assert.strictEqual(acceptAiDraft({ due: "2026-12-11" }, TODAY), null);
  assert.strictEqual(acceptAiDraft(null, TODAY), null);
});

// --- manifest ----------------------------------------------------------------

test("Task Manager S2: the Hat declares list_open (read) and two approval-gated writes, each applying only when named", () => {
  const hat = operationsManifest.hats["Task Manager"];
  assert.deepStrictEqual(
    hat.actions.map((a: any) => [a.name, a.consequence, a.requiresApproval]),
    [["list_open", "read", false], ["add_task", "write", true], ["update_task", "write", true]],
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

test("Task Manager S2: add_task with the AI blocked drafts by rules, sends a ✅/✏️/❌ card in the Tasks topic, and writes nothing", async (t) => {
  const log = mockFetch(t, () => ({}));
  const state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add: send the invoice by Friday, high", NOW);
  assert.strictEqual(state.stage, "awaiting_task_approval");
  assert.deepStrictEqual(state.operations?.pendingTask, { kind: "create", name: "send the invoice", due: "2026-12-11", priority: "High" });
  const card = log.sends.at(-1)!;
  assert.strictEqual(card.message_thread_id, TASKS_TOPIC);
  assert.match(card.text, /Drafted without AI/);
  assert.deepStrictEqual(card.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data), ["taskcard:w1:approve", "taskcard:w1:edit", "taskcard:w1:reject"]);
  assert.strictEqual(writes(log).length, 0, "nothing is written before ✅");
});

test("Task Manager S2: add_task fails closed with no draft when the Hat definition can't be read", async (t) => {
  const log = mockFetch(t, () => {
    throw new Error("notion down");
  });
  const state = await handleAddTaskRequest(fakeEnv({ STATE_KV: kv() as any }), workState("add_task"), "add: x", NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /couldn't read the Task Manager's definition/);
  assert.strictEqual(state.operations?.pendingTask, undefined);
});

test("Task Manager S2: ✅ creates exactly the drafted task in the Tasks database, reads it back and confirms", async (t) => {
  const created = taskPage("new-page", "send the invoice", "Not started", "2026-12-11", "High");
  const log = mockFetch(t, (method) => (method === "POST" ? created : created));
  const state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add: send the invoice by Friday, high", NOW);
  const after = await handleTaskCardTap(fakeEnv(), state, true, "approve");
  const create = log.notion.find((c) => c.method === "POST" && c.url.endsWith("/pages"))!;
  assert.deepStrictEqual(create.body.parent, { type: "data_source_id", data_source_id: TASKS_DS });
  assert.deepStrictEqual(create.body.properties["Task name"], { title: [{ text: { content: "send the invoice" } }] });
  assert.deepStrictEqual(create.body.properties.Status, { status: { name: "Not started" } });
  assert.deepStrictEqual(create.body.properties.Due, { date: { start: "2026-12-11" } });
  assert.deepStrictEqual(create.body.properties.Priority, { select: { name: "High" } });
  assert.deepStrictEqual(create.body.properties.Source, { select: { name: "Telegram" } });
  assert.strictEqual(after.stage, "complete");
  assert.match(log.sends.at(-1)!.text, /✅ Saved/);
  assert.strictEqual(after.operations?.pendingTask, undefined);
});

test("Task Manager S2: a second ✅ on the same card writes nothing", async (t) => {
  const created = taskPage("new-page", "x", "Not started");
  const log = mockFetch(t, () => created);
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add: x", NOW);
  state = await handleTaskCardTap(fakeEnv(), state, true, "approve");
  const before = writes(log).length;
  await handleTaskCardTap(fakeEnv(), state, true, "approve");
  assert.strictEqual(writes(log).length, before);
  assert.match(log.sends.at(-1)!.text, /no pending task/);
});

test("Task Manager S2: ❌ writes nothing", async (t) => {
  const log = mockFetch(t, () => ({}));
  const state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add: x", NOW);
  const after = await handleTaskCardTap(fakeEnv(), state, false, "reject");
  assert.strictEqual(after.stage, "cancelled");
  assert.strictEqual(writes(log).length, 0);
  assert.match(log.sends.at(-1)!.text, /Nothing was saved/);
});

test("Task Manager S2: ✏️ waits for the corrected wording and redrafts it on a new card, still writing nothing", async (t) => {
  const log = mockFetch(t, () => ({}));
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add: sned invoice", NOW);
  state = await handleTaskCardTap(fakeEnv(), state, false, "edit");
  assert.strictEqual(state.awaiting, "task_edit");
  assert.strictEqual(state.operations?.pendingTask, undefined);
  state = await handleTaskEditReply(fakeEnv(), state, "send invoice on Monday");
  assert.strictEqual(state.awaiting, undefined);
  assert.deepStrictEqual(state.operations?.pendingTask, { kind: "create", name: "send invoice", due: "2026-12-14", priority: undefined });
  assert.strictEqual(writes(log).length, 0);
});

test("Task Manager S2: a failed write is reported, logged without the task name, and the card stays usable", async (t) => {
  const log = mockFetch(t, (method, url) => {
    if (method === "POST" && url.endsWith("/pages")) throw new Error("boom");
    return {};
  });
  let state = await handleAddTaskRequest(fakeEnv(), workState("add_task"), "add: call Kofi at Acme", NOW);
  state = await handleTaskCardTap(fakeEnv(), state, true, "approve");
  assert.match(log.sends.at(-1)!.text, /write to the Tasks database failed/);
  assert.ok(state.operations?.pendingTask, "the draft is restaged for a retry");
  const logWrites = log.notion.filter((c) => c.body?.parent?.data_source_id === "activity-log-ds");
  assert.strictEqual(logWrites.length, 1, "the failure was logged");
  const logged = JSON.stringify(logWrites);
  assert.ok(!logged.includes("Kofi") && !logged.includes("Acme"), "task names never reach the Activity Log");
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
