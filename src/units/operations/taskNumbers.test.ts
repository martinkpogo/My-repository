import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { handleTaskCardTap, handleUpdateTaskRequest, listNumbersIn } from "./taskWrites";
import { listOpenTasks, LIST_NUMBERS_KEY } from "./taskManager";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";

/** Task Manager: change tasks by their list number (Martin, 2026-12-09). 2026-12-09 is a Wednesday. */

const NOW = new Date("2026-12-09T09:00:00Z");
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";

function kv() {
  const store = new Map<string, string>([[`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`, "task_manager:\n  purpose: test"]]);
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async () => ({ keys: [], list_complete: true }),
  };
}

function fakeEnv(store = kv()): Env {
  return {
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    MORNING_BRIEF_TIMEZONE: "Africa/Accra",
    STATE_KV: store as any,
  } as Env;
}

const work = (): WorkState => ({ workId: "w1", chatId: -100, threadId: 2456, unit: "Operations", hat: "Task Manager", actionName: "update_task", stage: "new" }) as WorkState;

interface Row {
  id: string;
  name: string;
  status: string;
  due?: string;
  priority?: string;
}

function page(r: Row) {
  return {
    id: r.id,
    parent: { type: "data_source_id", data_source_id: TASKS_DS },
    properties: {
      "Task name": { title: [{ plain_text: r.name }] },
      Status: { status: { name: r.status } },
      Due: { date: r.due ? { start: r.due } : null },
      Priority: { select: r.priority ? { name: r.priority } : null },
    },
  };
}

/** A small Tasks database: query, read a page, update a page (applying the change). */
function mockNotion(t: any, rows: Row[]) {
  const log = { sends: [] as any[], patches: [] as { id: string; body: any }[] };
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
    if (u.includes("api.telegram.org")) {
      if (u.endsWith("/sendMessage")) log.sends.push(body);
      return ok({ ok: true, result: { message_id: 1 } });
    }
    if (u.includes(`/data_sources/${TASKS_DS}/query`)) return ok({ results: [...byId.values()].filter((r) => r.status !== "Done" && r.status !== "Archived").map(page) });
    const m = u.match(/\/pages\/([^/?]+)$/);
    if (m && method === "GET") return ok(page(byId.get(m[1]!)!));
    if (m && method === "PATCH") {
      log.patches.push({ id: m[1]!, body });
      const r = byId.get(m[1]!)!;
      if (body.properties.Status) r.status = body.properties.Status.status.name;
      if (body.properties.Due) r.due = body.properties.Due.date.start;
      return ok(page(r));
    }
    if (u.endsWith("/pages") && method === "POST") return ok({ id: "log", properties: {} }); // Activity Log
    throw new Error(`unexpected ${method} ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return { log, byId };
}

const ROWS: Row[] = [
  { id: "p-later", name: "Weekend family breakfast vibe", status: "Not started", due: "2026-12-21", priority: "High" },
  { id: "p-today", name: "META: Social impact mission", status: "Not started", due: "2026-12-09", priority: "High" },
  { id: "p-fri", name: "META: Morning school rush routine", status: "Not started", due: "2026-12-11", priority: "High" },
];

const buttons = (m: any) => (m.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data);

test("Task Manager numbers: list numbers are read from 'done 2', 'done 1 3 4', '1, 3 and 4'; words are not numbers", () => {
  assert.deepStrictEqual(listNumbersIn("2"), [2]);
  assert.deepStrictEqual(listNumbersIn("1 3 4"), [1, 3, 4]);
  assert.deepStrictEqual(listNumbersIn("1, 3 and 4"), [1, 3, 4]);
  assert.deepStrictEqual(listNumbersIn("#2"), [2]);
  assert.strictEqual(listNumbersIn("send invoice"), undefined);
  assert.strictEqual(listNumbersIn("2 posts"), undefined);
});

test("Task Manager numbers: 'list' remembers what each number stands for, in the order shown", async (t) => {
  mockNotion(t, ROWS);
  const store = kv();
  const reply = await listOpenTasks(fakeEnv(store), NOW);
  assert.match(reply, /1\. META · Social impact mission[\s\S]*2\. META · Morning school rush routine[\s\S]*3\. Weekend family breakfast vibe/);
  assert.deepStrictEqual(JSON.parse(store.store.get(LIST_NUMBERS_KEY)!), [
    { n: 1, id: "p-today", name: "META: Social impact mission" },
    { n: 2, id: "p-fri", name: "META: Morning school rush routine" },
    { n: 3, id: "p-later", name: "Weekend family breakfast vibe" },
  ]);
});

test("Task Manager numbers: 'done 2' shows the usual card for task 2 and writes only on ✅", async (t) => {
  const { log, byId } = mockNotion(t, ROWS);
  const store = kv();
  await listOpenTasks(fakeEnv(store), NOW);
  let state = await handleUpdateTaskRequest(fakeEnv(store), work(), "done 2", NOW);
  assert.match(log.sends.at(-1).text, /Change task — META: Morning school rush routine\*\nStatus: Not started → Done/);
  assert.strictEqual(log.patches.length, 0);
  state = await handleTaskCardTap(fakeEnv(store), state, true, "approve");
  assert.deepStrictEqual(log.patches.map((p) => [p.id, p.body.properties]), [["p-fri", { Status: { status: { name: "Done" } } }]]);
  assert.strictEqual(byId.get("p-fri")!.status, "Done");
});

test("Task Manager numbers: 'done 1 3' is one card for both; ✅ changes each and reports", async (t) => {
  const { log, byId } = mockNotion(t, ROWS);
  const store = kv();
  await listOpenTasks(fakeEnv(store), NOW);
  let state = await handleUpdateTaskRequest(fakeEnv(store), work(), "done 1 3", NOW);
  const card = log.sends.at(-1);
  assert.match(card.text, /Change 2 tasks — Status → Done\*\n\n1\. META · Social impact mission\n3\. Weekend family breakfast vibe/);
  assert.deepStrictEqual(buttons(card), ["taskcard:w1:manyok", "taskcard:w1:manyno"]);
  assert.strictEqual(log.patches.length, 0, "nothing before ✅");
  state = await handleTaskCardTap(fakeEnv(store), state, true, "manyok");
  assert.deepStrictEqual(log.patches.map((p) => p.id), ["p-today", "p-later"]);
  assert.strictEqual(byId.get("p-fri")!.status, "Not started", "task 2 untouched");
  assert.match(log.sends.at(-1).text, /✅ Updated 2 of 2:/);
  await handleTaskCardTap(fakeEnv(store), state, true, "manyok");
  assert.strictEqual(log.patches.length, 2, "a second tap changes nothing");
});

test("Task Manager numbers: 'move 3 to Monday' moves task 3", async (t) => {
  const { log } = mockNotion(t, ROWS);
  const store = kv();
  await listOpenTasks(fakeEnv(store), NOW);
  const state = await handleUpdateTaskRequest(fakeEnv(store), work(), "move 3 to Monday", NOW);
  assert.match(log.sends.at(-1).text, /Change task — Weekend family breakfast vibe\*\nDue: Mon, 21 Dec 2026 → Mon, 14 Dec 2026/);
  await handleTaskCardTap(fakeEnv(store), state, true, "approve");
  assert.deepStrictEqual(log.patches[0]!.body.properties, { Due: { date: { start: "2026-12-14" } } });
});

test("Task Manager numbers: ❌ changes nothing; a task changed since the card is left alone", async (t) => {
  const { log, byId } = mockNotion(t, ROWS);
  const store = kv();
  await listOpenTasks(fakeEnv(store), NOW);
  let state = await handleUpdateTaskRequest(fakeEnv(store), work(), "done 1 2", NOW);
  await handleTaskCardTap(fakeEnv(store), state, false, "manyno");
  assert.strictEqual(log.patches.length, 0);
  state = await handleUpdateTaskRequest(fakeEnv(store), work(), "done 1 2", NOW);
  byId.get("p-today")!.due = "2026-12-10"; // edited in Notion after the card was sent
  await handleTaskCardTap(fakeEnv(store), state, true, "manyok");
  assert.deepStrictEqual(log.patches.map((p) => p.id), ["p-fri"]);
  assert.match(log.sends.at(-1).text, /Updated 1 of 2[\s\S]*Not changed:\n1\. META: Social impact mission \(changed since\)/);
});

test("Task Manager numbers: without a recent list, or with a number not in it, nothing is changed", async (t) => {
  const { log } = mockNotion(t, ROWS);
  const store = kv();
  let state = await handleUpdateTaskRequest(fakeEnv(store), work(), "done 2", NOW);
  assert.match(log.sends.at(-1).text, /Send "list" first/);
  await listOpenTasks(fakeEnv(store), NOW);
  state = await handleUpdateTaskRequest(fakeEnv(store), work(), "done 7", NOW);
  assert.match(log.sends.at(-1).text, /There's no task 7 in your last list \(it has 3\)/);
  assert.strictEqual(state.stage, "cancelled");
  assert.strictEqual(log.patches.length, 0);
});
