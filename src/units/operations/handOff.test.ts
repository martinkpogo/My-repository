import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { handleHandOffRequest, handleHandOffTextReply, handleTaskCardTap, handOffBlockReason, parseHandOff, setHandOffDispatchForTest } from "./taskWrites";
import { taskCommandFor } from "./operationsManifest";
import { LIST_NUMBERS_KEY } from "./taskManager";
import { destinationsFrom, type Destination } from "./handOffRoute";
import { findUnitManifest } from "../registry";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";

/** Task Manager: hand a task to another Hat in Workspace (Martin, 2026-12-10). */

const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";
const WORKSPACE = 604;
const NOW = new Date("2026-12-10T09:00:00Z");

test("Task Manager hand-off: command words and who a message names", () => {
  assert.strictEqual(taskCommandFor("hand 2 to Marketing"), "hand_off");
  assert.strictEqual(taskCommandFor("Hand off 3 to Business Development"), "hand_off");
  assert.strictEqual(taskCommandFor("handle the invoice"), undefined);
  assert.deepStrictEqual(parseHandOff("hand 2 to Marketing"), { n: 2, unit: "Marketing", hat: undefined });
  assert.deepStrictEqual(parseHandOff("hand off #3 to Business Development"), { n: 3, unit: "Business Development", hat: undefined });
  assert.deepStrictEqual(parseHandOff("hand 4 to the Lead Generation Specialist".replace("the ", "")), { n: 4, unit: "Sales", hat: "Lead Generation Specialist" });
  assert.deepStrictEqual(parseHandOff("hand 2"), { n: 2 });
  assert.deepStrictEqual(parseHandOff("hand 2 to Narnia"), { n: 2, unknown: "Narnia" });
});

test("Task Manager hand-off: text with contact details or company names is refused, in plain words", () => {
  assert.strictEqual(handOffBlockReason("Draft three posts about the school rush"), null);
  assert.match(handOffBlockReason("Email kofi@acme.com about the deck")!, /email address/);
  assert.match(handOffBlockReason("Pitch deck for Acme Foods Ltd")!, /company name/);
  assert.match(handOffBlockReason("Call 0244 123 456 on Friday")!, /phone number/);
});

function setup(t: any, row = { id: "p-1", name: "Draft the portfolio case study outline", status: "Not started", due: "2026-12-12" as string | undefined, notes: "", category: "ENIG" as string }) {
  const store = new Map<string, string>([
    [`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`, "task_manager:\n  purpose: test"],
    [LIST_NUMBERS_KEY, JSON.stringify([{ n: 1, id: "p-1", name: row.name }])],
  ]);
  const env = {
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    WORKSPACE_TOPIC_ID: String(WORKSPACE),
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    MORNING_BRIEF_TIMEZONE: "UTC",
    STATE_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async () => {} } as any,
  } as Env;
  const log = { sends: [] as any[], patches: [] as any[], dispatched: [] as { text: string; threadId: number | undefined; decision: any }[] };
  setHandOffDispatchForTest(async (_e, _chat, threadId, text, decision) => void log.dispatched.push({ text, threadId, decision }));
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
    const m = u.match(/\/pages\/([^/?]+)$/);
    if (m && (method === "GET" || method === "PATCH")) {
      if (method === "PATCH") {
        log.patches.push(body.properties);
        if (body.properties.Status) row.status = body.properties.Status.status.name;
      }
      return ok({
        id: row.id,
        parent: { type: "data_source_id", data_source_id: TASKS_DS },
        properties: {
          "Task name": { title: [{ plain_text: row.name }] },
          Status: { status: { name: row.status } },
          Due: { date: row.due ? { start: row.due } : null },
          Priority: { select: null },
          Category: { select: { name: row.category } },
          Notes: { rich_text: row.notes ? [{ plain_text: row.notes }] : [] },
        },
      });
    }
    if (u.endsWith("/pages") && method === "POST") return ok({ id: "log", properties: {} });
    throw new Error(`unexpected ${method} ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
    setHandOffDispatchForTest(undefined);
  });
  const work = { workId: "w1", chatId: -100, threadId: 2456, unit: "Operations", hat: "Task Manager", actionName: "hand_off", stage: "new" } as WorkState;
  return { env, log, work, row };
}

const destinations = (): Destination[] => destinationsFrom(Object.fromEntries(["Marketing", "Business Development", "Sales", "Strategy", "Finance"].map((u) => [u, findUnitManifest(u as never)])));
const labels = (m: any) => (m.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.text);
const tap = (env: Env, work: WorkState, value: string) => handleTaskCardTap(env, work, false, value, NOW);

test("Task Manager hand-off: the card shows the exact text; ▶ starts it in the Workspace topic as typed, marks the task In progress, and a second tap does nothing", async (t) => {
  const { env, log, work, row } = setup(t);
  let state = await handleHandOffRequest(env, work, "hand 1 to Marketing", NOW);
  const card = log.sends.at(-1);
  assert.match(card.text, /▶ \*Hand to Marketing\?\*\n\nSent as: "Draft the portfolio case study outline"/);
  assert.deepStrictEqual(labels(card), ["▶ Start", "✏️ Edit text", "❌ Cancel"]);
  assert.strictEqual(log.dispatched.length, 0, "nothing starts before ▶");
  state = await tap(env, state, "ho_go");
  assert.deepStrictEqual(log.dispatched, [{ text: "Draft the portfolio case study outline", threadId: WORKSPACE, decision: { mode: "cowork", unit: "Marketing" } }]);
  assert.deepStrictEqual(log.patches, [{ Status: { status: { name: "In progress" } } }]);
  assert.strictEqual(row.status, "In progress");
  assert.match(log.sends.at(-1).text, /▶ Started in Workspace: Marketing\. Draft the portfolio case study outline is now In progress\./);
  await tap(env, state, "ho_go");
  assert.strictEqual(log.dispatched.length, 1, "a second tap starts nothing");
  assert.match(log.sends.at(-1).text, /already been dealt with/);
});

test("Task Manager hand-off: with no Unit named it suggests Hats from the task, you pick one, then approve the text", async (t) => {
  const { env, log, work } = setup(t);
  let state = await handleHandOffRequest(env, work, "hand 1", NOW);
  const suggestion = log.sends.at(-1);
  assert.match(suggestion.text, /Who should pick this up\?[\s\S]*Suggested:\n1\. Marketing — Content Strategist: content themes, briefs and pieces/);
  assert.deepStrictEqual(labels(suggestion), ["Content Strategist", "Other…", "❌ Cancel"]);
  assert.strictEqual(log.dispatched.length, 0);
  const i = destinations().findIndex((d) => d.hat === "Content Strategist");
  state = await tap(env, state, `ho_d_${i}`);
  assert.match(log.sends.at(-1).text, /▶ \*Hand to Marketing — Content Strategist\?\*/);
  state = await tap(env, state, "ho_go");
  assert.deepStrictEqual(log.dispatched[0]!.decision, { mode: "cowork", unit: "Marketing", hat: "Content Strategist" });
});

test("Task Manager hand-off: 'Other…' lists every Hat Workspace can start; ❌ starts nothing", async (t) => {
  const { env, log, work } = setup(t);
  let state = await handleHandOffRequest(env, work, "hand 1", NOW);
  state = await tap(env, state, "ho_more");
  const list = labels(log.sends.at(-1));
  assert.ok(list.includes("Business Development — Partnerships Manager") && list.includes("Strategy — Strategy Analyst") && list.includes("Finance — Payments Clerk") && list.includes("Sales — Lead Generation Specialist"));
  assert.ok(!list.some((l: string) => /Sales Executive|Task Manager/.test(l)), "paused or Operations Hats are not offered");
  await tap(env, state, "ho_no");
  assert.strictEqual(log.dispatched.length, 0);
  assert.strictEqual(log.patches.length, 0);
  assert.match(log.sends.at(-1).text, /Cancelled\. Nothing was started\./);
});

test("Task Manager hand-off: an outbound task is suggested to the Lead Generation Specialist, and a Hat can be named directly", async (t) => {
  const { env, log, work } = setup(t, { id: "p-1", name: "Find new leads for outbound outreach", status: "Not started", due: undefined, notes: "", category: "ENIG" });
  await handleHandOffRequest(env, { ...work }, "hand 1", NOW);
  assert.match(log.sends.at(-1).text, /1\. Sales — Lead Generation Specialist: finding and preparing leads/);
  const named = setup(t);
  const state = await handleHandOffRequest(named.env, named.work, "hand 1 to Partnerships Manager", NOW);
  assert.match(named.log.sends.at(-1).text, /Hand to Business Development — Partnerships Manager\?/);
  await tap(named.env, state, "ho_go");
  assert.deepStrictEqual(named.log.dispatched[0]!.decision, { mode: "cowork", unit: "Business Development", hat: "Partnerships Manager" });
});

test("Task Manager hand-off: text with a company name has no ▶ until it is edited", async (t) => {
  const { env, log, work } = setup(t, { id: "p-1", name: "Pitch deck for Acme Foods Ltd", status: "Not started", due: undefined, notes: "", category: "ENIG" });
  let state = await handleHandOffRequest(env, work, "hand 1 to Business Development", NOW);
  assert.match(log.sends.at(-1).text, /⛔ That text contains a company name/);
  assert.deepStrictEqual(labels(log.sends.at(-1)), ["✏️ Edit text", "❌ Cancel"]);
  await tap(env, state, "ho_go");
  assert.strictEqual(log.dispatched.length, 0, "even a stale ▶ cannot send it");
  state = await tap(env, state, "ho_edit");
  assert.strictEqual(state.awaiting, "handoff_text");
  state = await handleHandOffTextReply(env, state, "Pitch deck for a food manufacturer");
  assert.deepStrictEqual(labels(log.sends.at(-1)), ["▶ Start", "✏️ Edit text", "❌ Cancel"]);
  await tap(env, state, "ho_go");
  assert.strictEqual(log.dispatched[0]!.text, "Pitch deck for a food manufacturer");
});

test("Task Manager hand-off: Sales, an unknown name, a missing number and a closed task are refused, starting nothing", async (t) => {
  const { env, log, work } = setup(t);
  for (const [text, pattern] of [
    ["hand 1 to Sales", /Sales direct entry is paused/],
    ["hand 1 to Narnia", /I don't know a Unit or Hat called "Narnia"/],
    ["hand to Marketing", /Say which task by its number/],
    ["hand 9 to Marketing", /There's no task 9 in your last list/],
  ] as const) {
    const state = await handleHandOffRequest(env, { ...work }, text, NOW);
    assert.strictEqual(state.stage, "cancelled", text);
    assert.match(log.sends.at(-1).text, pattern, text);
  }
  const closed = setup(t, { id: "p-1", name: "Old task", status: "Done", due: undefined, notes: "", category: "ENIG" });
  await handleHandOffRequest(closed.env, closed.work, "hand 1 to Marketing", NOW);
  assert.match(closed.log.sends.at(-1).text, /already done/);
  assert.strictEqual(log.dispatched.length + closed.log.dispatched.length, 0);
});

test("Task Manager hand-off: only ENIG tasks can be handed off; an Africon task is refused and nothing starts", async (t) => {
  const africon = setup(t, { id: "p-1", name: "Prepare the monthly report", status: "Not started", due: undefined, notes: "", category: "Africon" });
  const state = await handleHandOffRequest(africon.env, africon.work, "hand 1 to Marketing", NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(africon.log.sends.at(-1).text, /isn't an ENIG task/);
  assert.strictEqual(africon.log.dispatched.length, 0);
  assert.deepStrictEqual(africon.log.patches, []);
});

test("Task Manager hand-off: if Workspace can't start it, the task is untouched and ▶ can be tried again", async (t) => {
  const { env, log, work, row } = setup(t);
  let state = await handleHandOffRequest(env, work, "hand 1 to Strategy", NOW);
  setHandOffDispatchForTest(async () => {
    throw new Error("boom");
  });
  state = await tap(env, state, "ho_go");
  assert.match(log.sends.at(-1).text, /couldn't start it in Workspace, so .* is unchanged/);
  assert.strictEqual(row.status, "Not started");
  assert.strictEqual(log.patches.length, 0);
  setHandOffDispatchForTest(async (_e, _c, threadId, text) => void log.dispatched.push({ text, threadId, decision: {} }));
  await tap(env, state, "ho_go");
  assert.strictEqual(log.dispatched.length, 1);
});
