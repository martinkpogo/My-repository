import test from "node:test";
import assert from "node:assert";
import type { Env } from "../../types";
import { formatOpenTasks, listOpenTasks, localDate, rankByRules, toOpenTask, type OpenTask } from "./taskManager";
import { operationsManifest } from "./operationsManifest";
import { findUnitManifest } from "../registry";
import { resolveStreamForThread } from "../../sessionRouting";
import { routeIncomingText } from "../../router";
import { evaluateAccess, governedSourceForDataSourceId, userLookupContext, AccessDeniedError } from "../../access";

/**
 * Stage 1 of Operations / Task Management (docs/task-manager-unit-brief.md):
 * the Tasks stream, the Operations manifest's Task Manager Hat, and its one
 * read Action, list_open. Every test title starts "Task Manager S1:".
 */

const GROUP = -1004435157576;
const TASKS_TOPIC = 2456;
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";

function createMockKv() {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, val: string) => {
      store.set(key, val);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix?: string }) => ({
      keys: Array.from(store.keys())
        .filter((k) => !prefix || k.startsWith(prefix))
        .map((k) => ({ name: k })),
      list_complete: true,
    }),
  };
}

function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    MARTIN_TELEGRAM_USER_ID: "123456",
    TELEGRAM_GROUP_CHAT_ID: String(GROUP),
    WORKSPACE_TOPIC_ID: "604",
    OPERATIONS_TOPIC_ID: "588",
    TASKS_TOPIC_ID: String(TASKS_TOPIC),
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    TELEGRAM_BOT_TOKEN: "test-token",
    NOTION_TOKEN: "test-token",
    NOTION_VERSION: "2025-09-03",
    STATE_KV: createMockKv() as any,
    ...overrides,
  } as Env;
}

function taskPage(name: string, status: string, due?: string, priority?: string) {
  return {
    id: `page-${name}`,
    url: `https://notion.so/${name}`,
    properties: {
      "Task name": { title: [{ plain_text: name }] },
      Status: { status: { name: status } },
      Due: { date: due ? { start: due } : null },
      Priority: { select: priority ? { name: priority } : null },
    },
  };
}

interface FetchLog {
  urls: string[];
  telegramSends: { chat_id: number; message_thread_id?: number; text: string }[];
  notionBodies: any[];
}

function mockFetch(t: any, notion: (url: string, body: any) => Response): FetchLog {
  const log: FetchLog = { urls: [], telegramSends: [], notionBodies: [] };
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    log.urls.push(u);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (u.includes("api.telegram.org")) {
      if (u.endsWith("/sendMessage")) log.telegramSends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (u.includes("api.notion.com")) {
      log.notionBodies.push(body);
      return notion(u, body);
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return log;
}

function notionRows(rows: any[]) {
  return () => new Response(JSON.stringify({ results: rows }), { status: 200 });
}

// --- the Stream --------------------------------------------------------------

test("Task Manager S1: topic 2456 resolves to the tasks Stream; Workspace and Operations are unchanged", () => {
  const env = fakeEnv();
  assert.strictEqual(resolveStreamForThread(env, TASKS_TOPIC), "tasks");
  assert.strictEqual(resolveStreamForThread(env, 604), "workspace");
  assert.strictEqual(resolveStreamForThread(env, 588), "operations");
  assert.strictEqual(resolveStreamForThread(env, 999), "unmapped");
});

test("Task Manager S1: without TASKS_TOPIC_ID, topic 2456 stays unmapped", () => {
  assert.strictEqual(resolveStreamForThread(fakeEnv({ TASKS_TOPIC_ID: undefined }), TASKS_TOPIC), "unmapped");
});

// --- the manifest ------------------------------------------------------------

test("Task Manager S1: Operations is registered with one Hat, Task Manager, whose read Actions are list_open, prioritise and delivery", () => {
  assert.strictEqual(findUnitManifest("Operations"), operationsManifest);
  assert.deepStrictEqual(Object.keys(operationsManifest.hats), ["Task Manager"]);
  const hat = operationsManifest.hats["Task Manager"];
  assert.deepStrictEqual(
    hat.actions.filter((a: any) => a.consequence === "read").map((a: any) => [a.name, a.requiresApproval]),
    [["list_open", false], ["prioritise", false], ["delivery", false]],
  );
});

// --- Access ------------------------------------------------------------------

test("Task Manager S1: the Tasks database is a governed source -- readable by a user lookup, never writable by one", () => {
  const env = fakeEnv();
  assert.strictEqual(governedSourceForDataSourceId(env, TASKS_DS), "tasks");
  assert.doesNotThrow(() => evaluateAccess(env, { operation: "read", dataSourceId: TASKS_DS }, userLookupContext()));
  assert.throws(() => evaluateAccess(env, { operation: "create", dataSourceId: TASKS_DS }, userLookupContext()), AccessDeniedError);
});

test("Task Manager S1: with no TASKS_DATA_SOURCE_ID, no Tasks source exists and a read of that id is denied", () => {
  const env = fakeEnv({ TASKS_DATA_SOURCE_ID: undefined });
  assert.strictEqual(governedSourceForDataSourceId(env, TASKS_DS), undefined);
  assert.throws(() => evaluateAccess(env, { operation: "read", dataSourceId: TASKS_DS }, userLookupContext()), AccessDeniedError);
});

// --- formatting (pure) -------------------------------------------------------

test("Task Manager S1: open tasks are grouped Overdue / Due today / Next 7 days / Later / No due date, Done and Archived left out", () => {
  const tasks: OpenTask[] = [
    { name: "Later thing", status: "Not started", due: "2026-12-30" },
    { name: "Week low", status: "Not started", due: "2026-12-10", priority: "Low" },
    { name: "Week high", status: "In progress", due: "2026-12-10", priority: "High" },
    { name: "Today", status: "Not started", due: "2026-12-08" },
    { name: "Late", status: "Not started", due: "2026-12-01", priority: "High" },
    { name: "Someday", status: "Not started" },
    { name: "Finished", status: "Done", due: "2026-12-08" },
    { name: "Shelved", status: "Archived" },
  ];
  const text = formatOpenTasks(tasks, "2026-12-08");
  assert.match(text, /^📋 6 open tasks\n\n/);
  const order = ["🔴 Overdue", "1. Late", "🔴 Due today", "2. Today", "🟡 Next 7 days", "3. Week high", "4. Week low", "⚪ Later", "5. Later thing", "⚪ No due date", "6. Someday"];
  let at = -1;
  for (const piece of order) {
    const next = text.indexOf(piece, at + 1);
    assert.ok(next > at, `"${piece}" appears in order`);
    at = next;
  }
  assert.doesNotMatch(text, /Finished|Shelved/);
  assert.match(text, /🟡 Next 7 days\n\n3\. Week high\n   Thu 10 Dec · High · in progress\n\n4\. Week low\n   Thu 10 Dec · Low\n\n⚪ Later/);
  assert.match(text, /🔴 Due today\n\n2\. Today\n\n🟡/, "no line under a task with nothing more to say");
});

test("Task Manager S1: Martin's live list, in his layout (2026-12-09)", () => {
  const tasks: OpenTask[] = [
    { name: "META: Introducing Yedent Foods social impact mission: caring for the less privileged", status: "Not started", due: "2026-12-09", priority: "High" },
    { name: "META: Morning school rush routine with ReadyTOM", status: "Not started", due: "2026-12-11", priority: "High" },
    { name: "Weekend family breakfast vibe", status: "Not started", due: "2026-12-21", priority: "High" },
  ];
  assert.strictEqual(
    formatOpenTasks(tasks, "2026-12-09"),
    [
      "📋 3 open tasks",
      "",
      "🔴 Due today",
      "",
      "1. META · Introducing Yedent Foods social impact mission",
      "   High",
      "",
      "🟡 Next 7 days",
      "",
      "2. META · Morning school rush routine with ReadyTOM",
      "   Fri 11 Dec · High",
      "",
      "⚪ Later",
      "",
      "3. Weekend family breakfast vibe",
      "   Mon 21 Dec · High",
    ].join("\n"),
  );
});

test("Task Manager S1: an empty list says so plainly", () => {
  assert.strictEqual(formatOpenTasks([], "2026-12-08"), "No open tasks in the Tasks database.");
  assert.strictEqual(formatOpenTasks([{ name: "x", status: "Done" }], "2026-12-08"), "No open tasks in the Tasks database.");
});

test("Task Manager S1: task names are escaped for Telegram Markdown", () => {
  assert.match(formatOpenTasks([{ name: "fix *bold* _x_", status: "Not started" }], "2026-12-08"), /fix \\\*bold\\\* \\_x\\_/);
});

test("Task Manager S1: a Notion row is read from Task name, Status, Due and Priority", () => {
  // Stage 2A: a time-bearing Due keeps its full value in dueAt; `due` stays the date.
  assert.deepStrictEqual(toOpenTask(taskPage("Call bank", "In progress", "2026-12-09T10:00:00.000+00:00", "High") as any), {
    id: "page-Call bank",
    name: "Call bank",
    status: "In progress",
    due: "2026-12-09",
    dueAt: "2026-12-09T10:00:00.000+00:00",
    priority: "High",
  });
  assert.deepStrictEqual(toOpenTask({ id: "x", url: "", properties: {} } as any), { id: "x", name: "(untitled task)", status: "", due: undefined, priority: undefined });
});

test("Task Manager S1: 'today' is judged in the morning brief's time zone", () => {
  const now = new Date("2026-12-08T23:30:00Z");
  assert.strictEqual(localDate(now, "UTC"), "2026-12-08");
  assert.strictEqual(localDate(now, "Asia/Tokyo"), "2026-12-09");
});

// --- the read ----------------------------------------------------------------

test("Task Manager S1: list_open fails closed with no Notion call when TASKS_DATA_SOURCE_ID is missing", async (t) => {
  const log = mockFetch(t, notionRows([]));
  const reply = await listOpenTasks(fakeEnv({ TASKS_DATA_SOURCE_ID: undefined }));
  assert.match(reply, /isn't configured/);
  assert.strictEqual(log.urls.filter((u) => u.includes("api.notion.com")).length, 0);
});

test("Task Manager S1: list_open queries only the Tasks data source, excluding Done and Archived", async (t) => {
  const log = mockFetch(t, notionRows([taskPage("Pay rent", "Not started", "2026-12-08", "High")]));
  const reply = await listOpenTasks(fakeEnv(), new Date("2026-12-08T09:00:00Z"));
  const queries = log.urls.filter((u) => u.includes("/query"));
  assert.deepStrictEqual(queries, [`https://api.notion.com/v1/data_sources/${TASKS_DS}/query`]);
  assert.deepStrictEqual(log.notionBodies[0].filter, {
    and: [
      { property: "Status", status: { does_not_equal: "Done" } },
      { property: "Status", status: { does_not_equal: "Archived" } },
    ],
  });
  assert.strictEqual(log.notionBodies[0].page_size, 100);
  assert.match(reply, /🔴 Due today\n\n1\. Pay rent\n   High/);
});

test("Task Manager S1: list_open explains how to share the database when Notion can't see it", async (t) => {
  mockFetch(t, () => new Response("{}", { status: 404 }));
  assert.match(await listOpenTasks(fakeEnv()), /Connections and add the ENIG integration/);
});

test("Task Manager S1: list_open reports any other Notion failure instead of an empty list", async (t) => {
  mockFetch(t, () => new Response("{}", { status: 500 }));
  const reply = await listOpenTasks(fakeEnv());
  assert.match(reply, /couldn't read the Tasks database/);
  assert.doesNotMatch(reply, /No open tasks/);
});

// --- end to end through the router -------------------------------------------

test("Task Manager S1: a message in the Tasks topic is answered in that topic, never the Workspace, with no AI call", async (t) => {
  const log = mockFetch(t, notionRows([taskPage("Send invoice", "Not started", undefined, "Medium")]));
  await routeIncomingText(fakeEnv(), GROUP, "what's open?", TASKS_TOPIC);
  const answer = log.telegramSends.find((m) => m.text.includes("Send invoice"));
  assert.ok(answer, "the task list was sent");
  assert.strictEqual(answer!.chat_id, GROUP);
  assert.strictEqual(answer!.message_thread_id, TASKS_TOPIC);
  assert.ok(log.telegramSends.every((m) => m.message_thread_id === TASKS_TOPIC), "nothing went to another topic");
  assert.ok(
    log.urls.every((u) => u.includes("api.telegram.org") || u.includes("api.notion.com")),
    "only Telegram and Notion were called -- no AI provider",
  );
});

test("Task Manager S1: the Operations stream still refuses interactive requests", async (t) => {
  const log = mockFetch(t, notionRows([]));
  await routeIncomingText(fakeEnv(), GROUP, "what's open?", 588);
  assert.strictEqual(log.telegramSends.length, 1);
  assert.match(log.telegramSends[0].text, /reserved for background operational telemetry/);
  assert.strictEqual(log.urls.filter((u) => u.includes("api.notion.com")).length, 0);
});

// --- Stage 2A: the full Due date-time ------------------------------------------

test("Stage 2A: a date-only Due keeps its date and carries no dueAt", () => {
  const row = toOpenTask(taskPage("Pay invoice", "Not started", "2026-12-15") as any);
  assert.strictEqual(row.due, "2026-12-15");
  assert.ok(!("dueAt" in row), "date-only rows add no field, so every existing reader and formatter is untouched");
});

test("Stage 2A: a time-bearing Due keeps its full value in dueAt and the date in due", () => {
  const row = toOpenTask(taskPage("Call the bank", "Not started", "2026-12-11T15:30:00.000+00:00") as any);
  assert.strictEqual(row.due, "2026-12-11");
  assert.strictEqual(row.dueAt, "2026-12-11T15:30:00.000+00:00", "the stored date-time is never truncated");
  assert.strictEqual(toOpenTask(taskPage("No date", "Not started") as any).dueAt, undefined);
});

test("Stage 2A: the open-task list and the fixed-rule order still use the date part alone", () => {
  const late = toOpenTask(taskPage("Late with a time", "Not started", "2026-12-09T23:00:00.000+00:00") as any);
  const later = toOpenTask(taskPage("Later", "Not started", "2026-12-15") as any);
  const text = formatOpenTasks([later, late], "2026-12-11");
  assert.ok(text.indexOf("Late with a time") < text.indexOf("Later"), "overdue is grouped first, ordered by date only");
  assert.match(text, /Wed 9 Dec/, "the overdue line still shows the date");
  assert.ok(!text.includes("23:00"), "the Due time is never rendered in the list");
  assert.deepStrictEqual(rankByRules([later, late], "2026-12-11").map((x) => x.name), ["Late with a time", "Later"]);
});
