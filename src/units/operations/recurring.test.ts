import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { fallsOn, maybeOfferRecurring, toRecurringTask, type RecurringTask } from "./recurring";
import { handleTaskCardTap } from "./taskWrites";
import { runUnitOperationOnWork } from "../unitOperations";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";

/** Task Manager recurring tasks (Martin, 2026-12-09). 2026-12-09 is a Wednesday. */

const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";
const LIST_DS = "431cb004-e583-81c0-a025-000b65f8ef06";

const row = (p: Record<string, any>) => ({
  id: p.Task,
  properties: {
    Task: { title: [{ plain_text: p.Task }] },
    Repeat: { select: p.Repeat ? { name: p.Repeat } : null },
    Day: { select: p.Day ? { name: p.Day } : null },
    "Day of month": { number: p.DayOfMonth ?? null },
    Starts: { date: p.Starts ? { start: p.Starts } : null },
    Category: { select: p.Category ? { name: p.Category } : null },
    Priority: { select: p.Priority ? { name: p.Priority } : null },
    Active: { checkbox: true },
  },
});

test("Task Manager recurring: a row needs a name and a valid schedule", () => {
  assert.deepStrictEqual(toRecurringTask(row({ Task: "Invoice the agency", Repeat: "Weekly", Day: "Fri", Category: "Freelance" }) as any), {
    name: "Invoice the agency",
    repeat: "Weekly",
    day: "Fri",
    dayOfMonth: undefined,
    starts: undefined,
    category: "Freelance",
    priority: undefined,
  });
  assert.strictEqual(toRecurringTask(row({ Task: "x", Repeat: "Weekly" }) as any), undefined, "no day");
  assert.strictEqual(toRecurringTask(row({ Task: "x", Repeat: "Every 2 weeks", Day: "Fri" }) as any), undefined, "no start to count from");
  assert.strictEqual(toRecurringTask(row({ Task: "x", Repeat: "Monthly", DayOfMonth: 40 }) as any), undefined);
  assert.strictEqual(toRecurringTask(row({ Task: "", Repeat: "Weekly", Day: "Fri" }) as any), undefined);
});

test("Task Manager recurring: weekly, every 2 weeks from the start date, monthly with 31 as the last day", () => {
  const weekly: RecurringTask = { name: "a", repeat: "Weekly", day: "Fri" };
  assert.ok(fallsOn(weekly, "2026-12-11"));
  assert.ok(!fallsOn(weekly, "2026-12-10"));
  const fortnight: RecurringTask = { name: "b", repeat: "Every 2 weeks", day: "Fri", starts: "2026-12-11" };
  assert.ok(fallsOn(fortnight, "2026-12-11"));
  assert.ok(!fallsOn(fortnight, "2026-12-18"));
  assert.ok(fallsOn(fortnight, "2026-12-25"));
  assert.ok(!fallsOn(fortnight, "2026-12-04"), "not before it starts");
  const monthEnd: RecurringTask = { name: "c", repeat: "Monthly", dayOfMonth: 31 };
  assert.ok(fallsOn(monthEnd, "2026-12-31"));
  assert.ok(fallsOn(monthEnd, "2027-02-28"));
  assert.ok(!fallsOn(monthEnd, "2027-02-27"));
  assert.ok(fallsOn({ name: "d", repeat: "Monthly", dayOfMonth: 1 }, "2027-01-01"));
});

function setup(t: any, listRows: any[], existing: string[] = []) {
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
    RECURRING_TASKS_DATA_SOURCE_ID: LIST_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    STATE_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async () => {} } as any,
    WORK_SESSION: session as any,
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
    if (u.includes(`/data_sources/${LIST_DS}/query`)) return ok({ results: listRows });
    if (u.includes(`/data_sources/${TASKS_DS}/query`)) return ok({ results: existing.map((name) => ({ id: name, properties: { "Task name": { title: [{ plain_text: name }] } } })) });
    if (u.endsWith("/pages") && method === "POST") {
      if (body.parent.data_source_id !== TASKS_DS) return ok({ id: "log" });
      log.creates.push(body.properties);
      const id = `new-${log.creates.length}`;
      pages.set(id, body);
      return ok({ id, parent: body.parent, properties: echo(body.properties) });
    }
    const m = u.match(/\/pages\/([^/?]+)$/);
    if (m && method === "GET") return ok({ id: m[1], parent: { type: "data_source_id", data_source_id: TASKS_DS }, properties: echo(pages.get(m[1]!).properties) });
    throw new Error(`unexpected ${method} ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return { env, works, log, store };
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

const ROWS = [
  row({ Task: "Send weekly report to agency", Repeat: "Weekly", Day: "Thu", Category: "Freelance", Priority: "High" }),
  row({ Task: "Back up Drive", Repeat: "Weekly", Day: "Mon" }),
  row({ Task: "Pay internet bill", Repeat: "Monthly", DayOfMonth: 10, Category: "Personal" }),
];

test("Task Manager recurring: Wednesday from 19:00, Thursday's repeating tasks are offered on one list, once, writing nothing", async (t) => {
  const { env, works, log } = setup(t, ROWS);
  await maybeOfferRecurring(env, new Date("2026-12-09T18:30:00Z"));
  assert.strictEqual(log.sends.length, 0, "not before 19:00");
  await maybeOfferRecurring(env, new Date("2026-12-09T19:05:00Z"));
  await maybeOfferRecurring(env, new Date("2026-12-09T19:35:00Z"));
  assert.strictEqual(log.sends.length, 1, "once a day");
  const list = log.sends[0];
  assert.match(list.text, /🔁 \*Recurring tasks for tomorrow\* \(Thursday 10 Dec\)/);
  assert.match(list.text, /Save all 2 tasks\?/);
  assert.match(list.text, /• Send weekly report to agency\n• Pay internet bill/);
  assert.ok(!list.text.includes("Back up Drive"));
  assert.strictEqual(log.creates.length, 0);
  const work = [...works.values()][0]!;
  assert.strictEqual(work.actionName, "import_tasks");
});

test("Task Manager recurring: ✅ Save all creates them due tomorrow with their category and priority", async (t) => {
  const { env, works, log } = setup(t, ROWS);
  await maybeOfferRecurring(env, new Date("2026-12-09T19:05:00Z"));
  await handleTaskCardTap(env, [...works.values()][0]!, true, "bulkok");
  assert.deepStrictEqual(
    log.creates.map((p) => [p["Task name"].title[0].text.content, p.Due.date.start, p.Category?.select.name, p.Priority?.select.name]),
    [
      ["Send weekly report to agency", "2026-12-10", "Freelance", "High"],
      ["Pay internet bill", "2026-12-10", "Personal", undefined],
    ],
  );
});

test("Task Manager recurring: a task already in Tasks for tomorrow is left out; nothing due means no message", async (t) => {
  const { env, log } = setup(t, ROWS, ["Send weekly report to agency", "Pay internet bill"]);
  await maybeOfferRecurring(env, new Date("2026-12-09T19:05:00Z"));
  assert.strictEqual(log.sends.length, 0);
  const quiet = setup(t, [row({ Task: "Back up Drive", Repeat: "Weekly", Day: "Mon" })]);
  await maybeOfferRecurring(quiet.env, new Date("2026-12-09T19:05:00Z"));
  assert.strictEqual(quiet.log.sends.length, 0);
});
