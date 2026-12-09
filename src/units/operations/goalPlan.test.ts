import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { acceptAiSteps, fixedSteps, handlePlanGoalRequest, parseGoal, planItems } from "./goalPlan";
import { handleTaskCardTap, parseCategory } from "./taskWrites";
import { taskCommandFor } from "./operationsManifest";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";

/** Task Manager: break a goal into steps, and the ENIG category (Martin, 2026-12-10). 2026-12-10 is a Thursday. */

const TODAY = "2026-12-10";
const NOW = new Date(`${TODAY}T09:00:00Z`);
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";

test("Task Manager plan: 'plan …' names the action; 'plan my day' still prioritises", () => {
  assert.strictEqual(taskCommandFor("plan: outbound campaign for restaurants by 18 Dec"), "plan_goal");
  assert.strictEqual(taskCommandFor("Plan a portfolio case study"), "plan_goal");
  assert.strictEqual(taskCommandFor("plan my day"), "prioritise");
});

test("Task Manager plan: the goal and its deadline are read from his words", () => {
  assert.deepStrictEqual(parseGoal("plan: outbound campaign for restaurants by 18 Dec", TODAY), { goal: "outbound campaign for restaurants", deadline: "2026-12-18" });
  assert.deepStrictEqual(parseGoal("plan portfolio case study", TODAY), { goal: "portfolio case study", deadline: undefined });
});

test("Task Manager plan: the fixed checklist depends on the kind of goal", () => {
  assert.strictEqual(fixedSteps("outbound campaign for restaurants")[0], "Build the target list — outbound campaign for restaurants");
  assert.strictEqual(fixedSteps("outbound campaign for restaurants").length, 5);
  assert.strictEqual(fixedSteps("portfolio case study for a bakery")[3], "Publish it");
  assert.strictEqual(fixedSteps("tidy my notes").length, 4);
});

test("Task Manager plan: an AI list is used only when it is 2-8 distinct short steps", () => {
  assert.deepStrictEqual(acceptAiSteps({ steps: ["Research", "Draft"] }), ["Research", "Draft"]);
  assert.strictEqual(acceptAiSteps({ steps: ["Only one"] }), null);
  assert.strictEqual(acceptAiSteps({ steps: ["A step", "a step"] }), null, "a repeat");
  assert.strictEqual(acceptAiSteps({ steps: ["ok", 5] }), null);
  assert.strictEqual(acceptAiSteps({ steps: Array.from({ length: 9 }, (_, i) => `Step ${i}`) }), null);
  assert.strictEqual(acceptAiSteps(null), null);
});

test("Task Manager plan: steps are spread from tomorrow to the deadline, the last on the deadline, filed under ENIG", () => {
  const items = planItems(["a", "b", "c", "d"], TODAY, "2026-12-18");
  assert.deepStrictEqual(items.map((i) => i.due), ["2026-12-12", "2026-12-14", "2026-12-16", "2026-12-18"]);
  assert.ok(items.every((i) => i.category === "ENIG" && i.priority === "Medium"));
  assert.deepStrictEqual(planItems(["a", "b"], TODAY, "2026-12-09").map((i) => i.due), ["2026-12-11", "2026-12-11"], "a past deadline: tomorrow");
});

test("Task Manager plan: ENIG is a category Martin can name", () => {
  assert.strictEqual(parseCategory("enig").category, "ENIG");
});

function setup(t: any) {
  const store = new Map<string, string>([[`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`, "task_manager:\n  purpose: test"]]);
  const env = {
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    MORNING_BRIEF_TIMEZONE: "UTC",
    STATE_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async () => {} } as any,
  } as Env;
  const log = { sends: [] as any[], creates: [] as any[] };
  const pages = new Map<string, any>();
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
    if (u.endsWith("/pages") && method === "POST") {
      if (body.parent.data_source_id !== TASKS_DS) return ok({ id: "log" });
      log.creates.push(body.properties);
      const id = `new-${log.creates.length}`;
      pages.set(id, body.properties);
      return ok({ id, parent: body.parent, properties: echo(body.properties) });
    }
    const m = u.match(/\/pages\/([^/?]+)$/);
    if (m && method === "GET") return ok({ id: m[1], parent: { type: "data_source_id", data_source_id: TASKS_DS }, properties: echo(pages.get(m[1]!)) });
    throw new Error(`blocked: ${u}`); // the AI provider is refused, as a blocked call would be
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  const work = { workId: "w1", chatId: -100, threadId: 2456, unit: "Operations", hat: "Task Manager", actionName: "plan_goal", stage: "new" } as WorkState;
  return { env, log, work };
}

function echo(p: any) {
  return {
    "Task name": { title: [{ plain_text: p["Task name"].title[0].text.content }] },
    Status: { status: { name: "Not started" } },
    Due: { date: p.Due?.date ?? null },
    Priority: { select: p.Priority?.select ?? null },
    Category: { select: p.Category?.select ?? null },
    Notes: { rich_text: [] },
  };
}

test("Task Manager plan: with the AI blocked, the checklist is offered on one list under ENIG -- nothing written; ✅ saves each step", async (t) => {
  const { env, log, work } = setup(t);
  const state = await handlePlanGoalRequest(env, work, "plan: outbound campaign for restaurants by 18 Dec", NOW);
  const list = log.sends.at(-1);
  assert.match(list.text, /🧭 \*Plan — outbound campaign for restaurants\*\n5 steps, ENIG, finishing Fri 18 Dec · standard checklist \(the AI wasn't available\)/);
  assert.match(list.text, /Save all 5 tasks\?/);
  assert.match(list.text, /• Build the target list — outbound campaign for/);
  assert.strictEqual(log.creates.length, 0, "nothing before ✅");
  await handleTaskCardTap(env, state, true, "bulkok");
  assert.strictEqual(log.creates.length, 5);
  assert.ok(log.creates.every((p) => p.Category.select.name === "ENIG" && p.Priority.select.name === "Medium"));
  assert.strictEqual(log.creates.at(-1).Due.date.start, "2026-12-18");
});

test("Task Manager plan: with no goal named, nothing is planned", async (t) => {
  const { env, log, work } = setup(t);
  const state = await handlePlanGoalRequest(env, work, "plan:", NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1).text, /Tell me the goal/);
  assert.strictEqual(log.creates.length, 0);
});
