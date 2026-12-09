import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { acceptAiSuggestion, categorySplit, coachingNote, gapLine, maybeSendMorningPlan, maybeSendWrapUp, morningPlan, ruleSuggestion, slippingTasks, wrapUp } from "./coach";
import { operationsManifest } from "./operationsManifest";
import { handleTaskCardTap } from "./taskWrites";
import { runUnitOperationOnWork } from "../unitOperations";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";
import type { OpenTask } from "./taskManager";

/** Task Manager accountability partner (Martin, 2026-12-10). 2026-12-11 is a Friday. */

const TODAY = "2026-12-11";
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";
const t = (name: string, extra: Partial<OpenTask> = {}): OpenTask => ({ id: `id-${name}`, name, status: "Not started", ...extra });

test("Task Manager coach: slipping = overdue (oldest first) then untouched a week, at most 3", () => {
  const open = [
    t("Late 2d", { due: "2026-12-09" }),
    t("Late 9d", { due: "2026-12-02" }),
    t("Idle 10d", { edited: "2026-12-01" }),
    t("Idle 8d", { edited: "2026-12-03", due: "2026-12-20" }),
    t("Fresh", { edited: "2026-12-10" }),
  ];
  assert.deepStrictEqual(slippingTasks(open, TODAY).map((f) => [f.task.name, f.kind, f.days]), [["Late 9d", "late", 9], ["Late 2d", "late", 2], ["Idle 10d", "idle", 10]]);
});

test("Task Manager coach: the morning plan says where to start, and what is slipping, in the firm tone", () => {
  const plan = morningPlan(
    [t("META: Morning rush routine", { due: TODAY, priority: "High" }), t("Send 10 outbound messages", { due: TODAY }), t("Invoice the agency", { due: "2026-12-08" }), t("Plan January", { edited: "2026-12-01" })],
    TODAY,
  )!;
  assert.strictEqual(
    plan.text,
    [
      "☀️ *Today — Fri 11 Dec*",
      "",
      "*Due today (2)*",
      "• META · Morning rush routine",
      "• Send 10 outbound messages",
      "",
      "⚠️ *Slipping*",
      "1. Invoice the agency — 3 days late. Decide: today, tomorrow, or drop it.",
      "2. Plan January — untouched 10 days. Start it, schedule it, or drop it.",
    ].join("\n").replace("META · Morning rush routine", "META · Morning rush routine ← start here"),
  );
  assert.deepStrictEqual(plan.items.map((i) => [i.n, i.name, i.acts]), [[1, "Invoice the agency", ["today", "tom", "drop"]], [2, "Plan January", ["today", "tom", "drop"]]]);
  assert.strictEqual(morningPlan([t("Later", { due: "2026-12-20" })], TODAY)!.text, "☀️ *Today — Fri 11 Dec*\n\nNothing due today. Start here: Later.");
  assert.strictEqual(morningPlan([], TODAY), undefined);
});

test("Task Manager coach: the wrap-up lists what is done, what is still open from today, overdue and due tomorrow", () => {
  const r = wrapUp(
    [t("META: Static — Carousel", { status: "Done" })],
    [t("Send 10 outbound messages", { due: TODAY }), t("Invoice", { due: "2026-12-08" }), t("Review reel", { due: "2026-12-12" })],
    TODAY,
  )!;
  assert.strictEqual(
    r.text,
    "🌙 *Wrap-up — Fri 11 Dec*\n\n✅ Done today: 1 — META · Static — Carousel\n\nStill open from today (1). Close it or move it. Don't let it roll.\n1. Send 10 outbound messages\n\n⚠️ Overdue: 1\n\n📅 Due tomorrow (1): Review reel",
  );
  assert.deepStrictEqual(r.items.map((i) => [i.n, i.acts]), [[1, ["done", "tom", "drop"]]]);
  assert.strictEqual(wrapUp([], [], TODAY), undefined, "nothing to say, nothing sent");
});

test("Task Manager coach: the gap check names the gap and offers the button only when outbound is missing", () => {
  assert.match(gapLine({ enigDone: 0, outboundDone: 0 }).line!, /No ENIG task done in 8 days/);
  assert.match(gapLine({ enigDone: 3, outboundDone: 0 }).line!, /No ENIG outbound task done in 8 days/);
  assert.deepStrictEqual(gapLine({ enigDone: 3, outboundDone: 1 }), { button: false });
  assert.strictEqual(gapLine({ enigDone: 0, outboundDone: 0 }).button, true);
  assert.strictEqual(gapLine(undefined).button, false);
  assert.match(wrapUp([], [], TODAY, { enigDone: 0, outboundDone: 0 })!.text, /🎯 No ENIG task done/);
});

test("Task Manager coach: the weekly note -- split, rule suggestions, and an AI answer only when it is short plain text", () => {
  const done = [t("a", { category: "Freelance" }), t("b", { category: "Freelance" }), t("c", { category: "ENIG" })];
  assert.strictEqual(categorySplit(done), "Freelance 2 · ENIG 1");
  assert.match(ruleSuggestion([], 0), /Nothing finished this week/);
  assert.match(ruleSuggestion([t("a", { category: "Freelance" })], 0), /Book two ENIG sessions/);
  assert.match(ruleSuggestion(done, 4), /4 overdue/);
  assert.match(ruleSuggestion(done, 0), /Solid week/);
  assert.strictEqual(acceptAiSuggestion({ suggestion: "Block Tuesday and Thursday mornings for outbound." }), "Block Tuesday and Thursday mornings for outbound.");
  assert.strictEqual(acceptAiSuggestion({ suggestion: "x" }), null);
  assert.strictEqual(acceptAiSuggestion({ suggestion: "y".repeat(300) }), null);
  assert.strictEqual(acceptAiSuggestion(null), null);
});

// --- the jobs and the buttons -----------------------------------------------------

function setup(t: any, rows: any[]) {
  const store = new Map<string, string>([[`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`, "task_manager:\n  purpose: test"]]);
  const works = new Map<string, WorkState>();
  let env: Env;
  const session = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      init: async (workId: string, chatId: number, unit: any, hat: any, threadId: any, extra: any) => void works.set(workId, { workId, chatId, unit, hat, threadId, actionName: extra?.actionName, stage: "new" } as WorkState),
      runUnitOperation: (unit: any, name: string, input: unknown) =>
        runUnitOperationOnWork(env, unit, name, input, async (fn) => {
          const next = await fn(works.get(id)!);
          works.set(id, next);
          return next;
        }),
    }),
  };
  env = {
    TELEGRAM_GROUP_CHAT_ID: "-100",
    TASKS_TOPIC_ID: "2456",
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    MORNING_BRIEF_TIMEZONE: "UTC",
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    STATE_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async () => {} } as any,
    WORK_SESSION: session as any,
  } as Env;
  const log = { sends: [] as any[], patches: [] as { id: string; props: any }[], creates: [] as any[] };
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
    if (u.includes(`/data_sources/${TASKS_DS}/query`)) {
      const wantDone = JSON.stringify(body.filter).includes('"equals":"Done"');
      return ok({ results: [...byId.values()].filter((r) => (wantDone ? r.status === "Done" : r.status !== "Done" && r.status !== "Archived")).map(page) });
    }
    const m = u.match(/\/pages\/([^/?]+)$/);
    if (m && method === "GET") return ok(page(byId.get(m[1]!)));
    if (m && method === "PATCH") {
      log.patches.push({ id: m[1]!, props: body.properties });
      const r = byId.get(m[1]!);
      if (body.properties.Status) r.status = body.properties.Status.status.name;
      if (body.properties.Due) r.due = body.properties.Due.date.start;
      return ok(page(r));
    }
    if (u.endsWith("/pages") && method === "POST") {
      if (body.parent.data_source_id !== TASKS_DS) return ok({ id: "log", properties: {} });
      log.creates.push(body.properties);
      const id = `new-${log.creates.length}`;
      byId.set(id, { id, name: body.properties["Task name"].title[0].text.content, status: "Not started", due: body.properties.Due?.date?.start, category: body.properties.Category?.select?.name, edited: "2026-12-11" });
      return ok(page(byId.get(id)));
    }
    throw new Error(`unexpected ${method} ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return { env, works, log, byId };
}

function page(r: any) {
  return {
    id: r.id,
    last_edited_time: `${r.edited ?? "2026-12-11"}T08:00:00.000Z`,
    parent: { type: "data_source_id", data_source_id: TASKS_DS },
    properties: {
      "Task name": { title: [{ plain_text: r.name }] },
      Status: { status: { name: r.status } },
      Due: { date: r.due ? { start: r.due } : null },
      Priority: { select: null },
      Category: { select: r.category ? { name: r.category } : null },
      Notes: { rich_text: [] },
    },
  };
}

const ROWS = [
  { id: "p-late", name: "Invoice the agency", status: "Not started", due: "2026-12-08", edited: "2026-12-08" },
  { id: "p-today", name: "Send 10 outbound messages", status: "Not started", due: TODAY, edited: TODAY },
];
const labels = (m: any) => (m.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.text);
const values = (m: any) => (m.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data);

test("Task Manager coach: the morning plan goes out Monday-Saturday from 08:00, once, on a Work whose buttons carry the exact change", async (tt) => {
  const { env, works, log } = setup(tt, ROWS);
  await maybeSendMorningPlan(env, new Date("2026-12-11T07:30:00Z"));
  await maybeSendMorningPlan(env, new Date("2026-12-13T08:30:00Z")); // a Sunday
  assert.strictEqual(log.sends.length, 0);
  await maybeSendMorningPlan(env, new Date("2026-12-11T08:05:00Z"));
  await maybeSendMorningPlan(env, new Date("2026-12-11T08:35:00Z"));
  assert.strictEqual(log.sends.length, 1);
  const m = log.sends[0];
  assert.strictEqual(m.message_thread_id, 2456);
  assert.match(m.text, /Send 10 outbound messages ← start here/);
  assert.deepStrictEqual(labels(m), ["1 · Do it today", "1 · Tomorrow", "1 · 🗑 Drop"]);
  const work = [...works.values()][0]!;
  assert.deepStrictEqual(values(m), [`taskcard:${work.workId}:nd_today_1`, `taskcard:${work.workId}:nd_tom_1`, `taskcard:${work.workId}:nd_drop_1`]);
  assert.strictEqual(log.patches.length, 0, "the message itself changes nothing");
});

test("Task Manager coach: a button changes exactly its task, once; a task changed since is left alone", async (tt) => {
  const { env, works, log, byId } = setup(tt, ROWS);
  await maybeSendMorningPlan(env, new Date("2026-12-11T08:05:00Z"));
  let work = [...works.values()][0]!;
  work = await handleTaskCardTap(env, work, false, "nd_tom_1", new Date("2026-12-11T08:10:00Z"));
  assert.deepStrictEqual(log.patches, [{ id: "p-late", props: { Due: { date: { start: "2026-12-12" } } } }]);
  assert.match(log.sends.at(-1).text, /Invoice the agency — moved to tomorrow\./);
  await handleTaskCardTap(env, work, false, "nd_tom_1", new Date("2026-12-11T08:11:00Z"));
  assert.strictEqual(log.patches.length, 1, "a second tap changes nothing");
  assert.match(log.sends.at(-1).text, /already been used/);

  // A task edited in Notion after the message is not overwritten.
  const second = setup(tt, ROWS);
  await maybeSendMorningPlan(second.env, new Date("2026-12-11T08:05:00Z"));
  second.byId.get("p-late").due = "2026-12-10";
  await handleTaskCardTap(second.env, [...second.works.values()][0]!, false, "nd_drop_1", new Date("2026-12-11T08:10:00Z"));
  assert.strictEqual(second.log.patches.length, 0);
  assert.match(second.log.sends.at(-1).text, /was changed after that message\. Left alone\./);
  assert.strictEqual(byId.get("p-today").status, "Not started", "no other task is touched");
});

test("Task Manager coach: the wrap-up from 19:00, Done and Drop buttons; nothing sent on Sunday or when there is nothing to say", async (tt) => {
  const { env, works, log, byId } = setup(tt, [...ROWS, { id: "p-done", name: "META: Static — Carousel", status: "Done", due: TODAY, edited: TODAY, category: "Freelance" }]);
  await maybeSendWrapUp(env, new Date("2026-12-11T18:30:00Z"));
  await maybeSendWrapUp(env, new Date("2026-12-13T19:30:00Z"));
  assert.strictEqual(log.sends.length, 0);
  await maybeSendWrapUp(env, new Date("2026-12-11T19:05:00Z"));
  await maybeSendWrapUp(env, new Date("2026-12-11T19:35:00Z"));
  assert.strictEqual(log.sends.length, 1, "once");
  const m = log.sends[0];
  assert.match(m.text, /✅ Done today: 1 — META · Static — Carousel/);
  assert.deepStrictEqual(labels(m).slice(0, 3), ["1 · ✅ Done", "1 · Tomorrow", "1 · 🗑 Drop"]);
  await handleTaskCardTap(env, [...works.values()][0]!, false, "nd_done_1", new Date("2026-12-11T19:10:00Z"));
  assert.deepStrictEqual(log.patches, [{ id: "p-today", props: { Status: { status: { name: "Done" } } } }]);
  assert.strictEqual(byId.get("p-today").status, "Done");
  assert.match(log.sends.at(-1).text, /Send 10 outbound messages — marked Done\./);
  const quiet = setup(tt, []);
  await maybeSendWrapUp(quiet.env, new Date("2026-12-10T19:05:00Z")); // a Thursday with nothing at all
  assert.strictEqual(quiet.log.sends.length, 0);
});

test("Task Manager coach: Friday's wrap-up names the ENIG gap, and its button plans outbound work for approval", async (tt) => {
  const { env, works, log } = setup(tt, [{ id: "p-fr", name: "META: Video — Reel", status: "Done", due: TODAY, edited: TODAY, category: "Freelance" }]);
  await maybeSendWrapUp(env, new Date("2026-12-11T19:05:00Z"));
  const m = log.sends[0];
  assert.match(m.text, /🎯 No ENIG task done in 8 days/);
  const work = [...works.values()][0]!;
  assert.ok(labels(m).includes("🧭 Plan outbound for next week"));
  const handler = operationsManifest.hats["Task Manager"]!.callbackHandlers!.taskcard!;
  await handler(env, work, false, "gap_plan");
  const list = log.sends.at(-1);
  assert.match(list.text, /🧭 \*Plan — outbound outreach for next week\*/);
  assert.match(list.text, /Save all 5 tasks\?/);
  assert.strictEqual(log.creates.length, 0, "nothing before approval");
  await handler(env, work, true, "bulkok");
  assert.strictEqual(log.creates.length as number, 5);
  assert.ok(log.creates.every((p) => p.Category.select.name === "ENIG"));
  // A Saturday has no gap check.
  const sat = setup(tt, [{ id: "p-x", name: "Task", status: "Not started", due: "2026-12-12" }]);
  await maybeSendWrapUp(sat.env, new Date("2026-12-12T19:05:00Z"));
  assert.ok(!sat.log.sends[0].text.includes("🎯"));
});

test("Task Manager coach: the coaching note falls back to the rule when the AI is blocked", async () => {
  const note = await coachingNote({ NOTION_TOKEN: "t", STATE_KV: { get: async () => null, put: async () => {}, delete: async () => {} } as any } as Env, [{ ...t("a"), category: "Freelance" }], [], TODAY);
  assert.match(note, /Book two ENIG sessions/);
});
