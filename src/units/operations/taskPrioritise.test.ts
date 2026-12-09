import test from "node:test";
import assert from "node:assert";
import type { Env } from "../../types";
import { acceptAiOrder, prioritiseTasks, rankByRules, ruleReason, type OpenTask } from "./taskManager";
import { taskCommandFor } from "./operationsManifest";

/** Task Manager, Stage 4 (Martin, 2026-12-09): what to do first. 2026-12-09 is a Wednesday. */

const TODAY = "2026-12-09";
const NOW = new Date(`${TODAY}T08:00:00Z`);
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";

const t = (name: string, due?: string, priority?: string, status = "Not started"): OpenTask => ({ name, due, priority, status });

test("Task Manager S4: 'what should I do first?' and its variants name prioritise, with no AI", () => {
  for (const text of ["what should I do first?", "What should I work on", "prioritise", "prioritize my tasks", "priorities", "what's next", "focus", "plan my day"]) {
    assert.strictEqual(taskCommandFor(text), "prioritise", text);
  }
  assert.strictEqual(taskCommandFor("list"), "list_open");
});

test("Task Manager S4: the rule order -- overdue (oldest first), due today, then by date and priority, undated last", () => {
  const ranked = rankByRules(
    [
      t("Later low", "2026-12-20", "Low"),
      t("No date high", undefined, "High"),
      t("Today", TODAY),
      t("Overdue new", "2026-12-08"),
      t("Overdue old", "2026-12-01"),
      t("Later high", "2026-12-20", "High"),
      t("No date", undefined),
    ],
    TODAY,
  );
  assert.deepStrictEqual(ranked.map((x) => x.name), ["Overdue old", "Overdue new", "Today", "Later high", "Later low", "No date high", "No date"]);
});

test("Task Manager S4: a rule reason comes from the task's own date, priority and status", () => {
  assert.strictEqual(ruleReason(t("a", "2026-12-08", "High"), TODAY), "overdue since Tue 8 Dec, High priority");
  assert.strictEqual(ruleReason(t("a", TODAY, undefined, "In progress"), TODAY), "due today, in progress");
  assert.strictEqual(ruleReason(t("a", undefined, "Low"), TODAY), "no due date, Low priority");
});

test("Task Manager S4: an AI order is used only when it names real tasks, each once", () => {
  assert.deepStrictEqual(acceptAiOrder({ order: [{ n: 2, reason: "Due today" }, { n: 1, reason: "" }] }, 3), [
    { index: 1, reason: "Due today" },
    { index: 0, reason: undefined },
  ]);
  assert.strictEqual(acceptAiOrder({ order: [{ n: 4 }] }, 3), null, "no such task");
  assert.strictEqual(acceptAiOrder({ order: [{ n: 1 }, { n: 1 }] }, 3), null, "a task twice");
  assert.strictEqual(acceptAiOrder({ order: [] }, 3), null);
  assert.strictEqual(acceptAiOrder(null, 3), null);
});

function env(): Env {
  return { TASKS_DATA_SOURCE_ID: TASKS_DS, NOTION_TOKEN: "t", NOTION_VERSION: "2025-09-03", MORNING_BRIEF_TIMEZONE: "Africa/Accra" } as Env;
}

const row = (name: string, due?: string, priority?: string) => ({
  id: name,
  properties: {
    "Task name": { title: [{ plain_text: name }] },
    Status: { status: { name: "Not started" } },
    Due: { date: due ? { start: due } : null },
    Priority: { select: priority ? { name: priority } : null },
  },
});

function mockNotion(tt: any, rows: any[] | "fail") {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    urls.push(u);
    if (u.includes(`/data_sources/${TASKS_DS}/query`)) {
      if ((init?.method ?? "GET") !== "POST") throw new Error("only a query");
      return rows === "fail" ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ results: rows }), { status: 200 });
    }
    throw new Error(`blocked: ${u}`); // any AI provider is refused, as a blocked call would be
  }) as any;
  tt.after(() => {
    globalThis.fetch = original;
  });
  return urls;
}

test("Task Manager S4: with the AI blocked, the open tasks are ordered by the rules, with reasons, and nothing is written", async (tt) => {
  const urls = mockNotion(tt, [row("Edit reel", "2026-12-12", "Medium"), row("Send invoice", "2026-12-07", "High"), row("Call printer", TODAY)]);
  const reply = await prioritiseTasks(env(), NOW);
  assert.strictEqual(
    reply,
    "*What to do first* (3 open)\n\n1. Send invoice — overdue since Mon 7 Dec, High priority\n2. Call printer — due today\n3. Edit reel — due Sat 12 Dec, Medium priority\n\n(Ordered by date and priority: the AI wasn't available.)",
  );
  assert.ok(urls.every((u) => u.includes("api.notion.com")), "only the Tasks query reached Notion");
});

test("Task Manager S4: no open tasks, or an unreadable database, is said plainly", async (tt) => {
  mockNotion(tt, []);
  assert.match(await prioritiseTasks(env(), NOW), /No open tasks/);
  mockNotion(tt, "fail");
  assert.match(await prioritiseTasks(env(), NOW), /couldn't read the Tasks database/);
});
