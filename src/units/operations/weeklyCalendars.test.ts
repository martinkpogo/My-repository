import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { asPreparationTask, dropExisting, localDayAndHour, maybeRunWeeklyCalendarCheck, preparationWeek, toWeeklyCalendar } from "./weeklyCalendars";
import { handleTaskCardTap } from "./taskWrites";
import { runUnitOperationOnWork } from "../unitOperations";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";

/** Task Manager, the Sunday calendar check (Martin, 2026-12-08). 2026-12-13 is a Sunday. */

const SUNDAY_EVENING = new Date("2026-12-13T18:05:00Z");
const GROUP = -1004435157576;
const TASKS_TOPIC = 2456;
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";
const LIST_DS = "430cb004-e583-81f7-bf12-000b6ab115f3";
const SHEET_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd";
const SHEET_LINK = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`;

function kv(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async ({ prefix }: { prefix?: string } = {}) => ({
      keys: [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

/** A WorkSession stand-in: init stores the Work, runUnitOperation runs the real manifest operation on it. */
function fakeSessions() {
  const works = new Map<string, WorkState>();
  const stub = (workId: string) => ({
    init: async (id: string, chatId: number, unit: any, hat: any, threadId: any, extra: any) => {
      works.set(id, { workId: id, chatId, unit, hat, threadId, actionName: extra?.actionName, stage: "new" } as WorkState);
    },
    runUnitOperation: (unit: any, name: string, input: unknown) =>
      runUnitOperationOnWork(env0!, unit, name, input, async (fn) => {
        const next = await fn(works.get(workId)!);
        works.set(workId, next);
        return next;
      }),
  });
  let env0: Env | undefined;
  return { works, bind: (env: Env) => (env0 = env), session: { idFromName: (name: string) => name, get: (id: string) => stub(id) } };
}

function fakeEnv(overrides: Partial<Env> = {}) {
  const sessions = fakeSessions();
  const store = kv({
    [`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`]: "task_manager:\n  purpose: test",
    "google_oauth_tokens:martin": JSON.stringify({ access_token: "g", refresh_token: "r", expires_at: Date.now() + 3_600_000 }),
  });
  const env = {
    MARTIN_TELEGRAM_USER_ID: "123456",
    TELEGRAM_GROUP_CHAT_ID: String(GROUP),
    TASKS_TOPIC_ID: String(TASKS_TOPIC),
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    TASK_CALENDARS_DATA_SOURCE_ID: LIST_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    STATE_KV: store as any,
    WORK_SESSION: sessions.session as any,
    ...overrides,
  } as Env;
  sessions.bind(env);
  return { env, works: sessions.works, kv: store };
}

// Seen from Sun 13 Dec: this week (14-18 Dec) Martin prepares the posts going out 21-27 Dec.
const CALENDAR = [
  ["Date", "Content Concept"],
  ["16 Dec 2026", "Posting this week (already prepared)"],
  ["21 Dec 2026", "Morning routine reel"],
  ["23 Dec 2026", "FAQ carousel"],
  ["27 Dec 2026", "Weekend breakfast"],
  ["28 Dec 2026", "New year teaser"],
  ["", "Evergreen idea"],
];

const calendarRow = (link = SHEET_LINK) => ({
  id: "cal-1",
  properties: {
    Calendar: { title: [{ plain_text: "ReadyTOM" }] },
    Link: { url: link },
    Category: { select: { name: "Client work" } },
    Priority: { select: { name: "Medium" } },
    Active: { checkbox: true },
  },
});

interface Log {
  urls: string[];
  sends: { text: string; message_thread_id?: number; reply_markup?: any }[];
  writes: any[];
  googleWrites: number;
}

function mockFetch(t: any, opts: { existing?: any[]; list?: any[] | "fail"; sheet?: string[][] } = {}): Log {
  const log: Log = { urls: [], sends: [], writes: [], googleWrites: 0 };
  const pages = new Map<string, any>();
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    log.urls.push(u);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (u.includes("api.telegram.org")) {
      if (u.endsWith("/sendMessage")) log.sends.push(body);
      return ok({ ok: true, result: { message_id: 1 } });
    }
    if (u.includes("googleapis.com")) {
      if (method !== "GET") log.googleWrites += 1;
      if (u.includes("?fields=")) return ok({ properties: { title: "ReadyTom Calendar December 2026" }, sheets: [{ properties: { title: "Sheet1" } }] });
      return ok({ valueRanges: [{ values: opts.sheet ?? CALENDAR }] });
    }
    if (u.includes("api.notion.com")) {
      if (u.includes(`/data_sources/${LIST_DS}/query`)) {
        if (opts.list === "fail") return new Response("{}", { status: 404 });
        return ok({ results: opts.list ?? [calendarRow()] });
      }
      if (u.includes(`/data_sources/${TASKS_DS}/query`)) return ok({ results: opts.existing ?? [] });
      if (method === "POST" && u.endsWith("/pages")) {
        log.writes.push(body);
        const id = `page-${log.writes.length}`;
        pages.set(id, body);
        return ok({ id, parent: body.parent, properties: echo(body) });
      }
      if (method === "GET" && u.includes("/pages/")) {
        const id = u.split("/pages/")[1]!;
        const saved = pages.get(id);
        return ok({ id, parent: saved?.parent, properties: echo(saved) });
      }
      return ok({});
    }
    throw new Error(`blocked: ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return log;
}

function echo(body: any) {
  const p = body?.properties ?? {};
  return {
    "Task name": { title: [{ plain_text: p["Task name"]?.title?.[0]?.text?.content ?? "" }] },
    Status: { status: { name: "Not started" } },
    Due: { date: p.Due?.date ?? null },
    Priority: { select: p.Priority?.select ?? null },
    Category: { select: p.Category?.select ?? null },
    Notes: { rich_text: (p.Notes?.rich_text ?? []).map((r: any) => ({ plain_text: r.text.content })) },
  };
}

const existingTask = (name: string, due: string) => ({
  id: `t-${name}`,
  properties: { "Task name": { title: [{ plain_text: name }] }, Due: { date: { start: due } }, Status: { status: { name: "Not started" } } },
});
const buttonsOf = (m: { reply_markup?: any }) => (m.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data as string);
const taskWrites = (log: Log) => log.writes.filter((w) => w.parent?.data_source_id === TASKS_DS);

// --- pure parts --------------------------------------------------------------

test("Task Manager weekly: on Sunday 18:00 it looks at the week after the coming one, due the coming Friday", () => {
  assert.deepStrictEqual(localDayAndHour(SUNDAY_EVENING, "UTC"), { day: 0, hour: 18 });
  assert.deepStrictEqual(localDayAndHour(new Date("2026-12-13T17:59:00Z"), "UTC"), { day: 0, hour: 17 });
  assert.deepStrictEqual(preparationWeek("2026-12-13"), {
    posting: { from: "2026-12-21", to: "2026-12-27", label: "the week of Mon 21 Dec – Sun 27 Dec" },
    dueFriday: "2026-12-18",
  });
  assert.deepStrictEqual(asPreparationTask({ name: "Reel", due: "2026-12-23", category: "Client work", priority: "Medium" }, "2026-12-18"), {
    name: "Reel",
    due: "2026-12-18",
    notes: "Posts Wed 23 Dec",
    category: "Client work",
    priority: "Medium",
    postDate: "2026-12-23",
  });
});

test("Task Manager weekly: a list row needs a link; its category and priority are the defaults", () => {
  assert.deepStrictEqual(toWeeklyCalendar(calendarRow() as any), { name: "ReadyTOM", link: SHEET_LINK, category: "Client work", priority: "Medium" });
  assert.strictEqual(toWeeklyCalendar({ id: "x", properties: { Calendar: { title: [] }, Link: { url: null } } } as any), undefined);
});

test("Task Manager weekly: posts already in Tasks under the same name, and repeats, are left out", () => {
  const out = dropExisting(
    [{ name: "FAQ carousel", due: "2026-12-23" }, { name: "Reel", due: "2026-12-21" }, { name: "reel!", due: "2026-12-21" }],
    [{ name: "faq  CAROUSEL", due: "2026-12-18" }],
  );
  assert.deepStrictEqual(out, [{ name: "Reel", due: "2026-12-21" }]);
});

// --- the run -----------------------------------------------------------------

test("Task Manager weekly: nothing happens before Sunday 18:00, or on other days", async (t) => {
  const log = mockFetch(t);
  const { env } = fakeEnv();
  await maybeRunWeeklyCalendarCheck(env, new Date("2026-12-13T17:30:00Z"));
  await maybeRunWeeklyCalendarCheck(env, new Date("2026-12-14T18:30:00Z"));
  assert.strictEqual(log.urls.length, 0);
});

test("Task Manager weekly: Sunday evening offers the posts to prepare this week on one list, due Friday, with the calendar's defaults -- writing nothing, once", async (t) => {
  const log = mockFetch(t, { existing: [existingTask("FAQ carousel", "2026-12-23")] });
  const { env, works } = fakeEnv();
  await maybeRunWeeklyCalendarCheck(env, SUNDAY_EVENING);
  assert.strictEqual(log.googleWrites, 0, "the calendar is only read");
  const list = log.sends.at(-1)!;
  assert.strictEqual(list.message_thread_id, TASKS_TOPIC);
  assert.match(list.text, /📅 \*Sunday calendar check\* — posts going out Mon 21 Dec – Sun 27 Dec\n2 new posts · 1 already in Tasks \(left out\) · to prepare this week, all due Fri 18 Dec/);
  assert.match(list.text, /Save all 2 tasks\?\*\nAll due Fri, 18 Dec 2026 · Priority: Medium · Category: Client work/);
  assert.match(list.text, /\*Mon 21 Dec\*\n• Morning routine reel\n\n\*Sun 27 Dec\*\n• Weekend breakfast/, "grouped by the day each post goes out");
  assert.ok(!/this week \(already|FAQ carousel|New year|Evergreen/.test(list.text), "outside the posting week, already in Tasks, or undated: left out");
  const work = [...works.values()][0]!;
  assert.deepStrictEqual(buttonsOf(list), [`taskcard:${work.workId}:bulkok`, `taskcard:${work.workId}:bulkback`, `taskcard:${work.workId}:cancel`]);
  assert.strictEqual(work.actionName, "import_tasks");
  assert.strictEqual(taskWrites(log).length, 0, "nothing before ✅");

  const before = log.urls.length;
  await maybeRunWeeklyCalendarCheck(env, new Date("2026-12-13T18:35:00Z"));
  assert.strictEqual(log.urls.length, before, "the week is claimed: a later tick does nothing");
});

test("Task Manager weekly: ✅ Save all writes the offered posts with each calendar's defaults", async (t) => {
  const log = mockFetch(t);
  const { env, works } = fakeEnv();
  await maybeRunWeeklyCalendarCheck(env, SUNDAY_EVENING);
  const work = [...works.values()][0]!;
  const after = await handleTaskCardTap(env, work, true, "bulkok");
  const written = taskWrites(log);
  assert.deepStrictEqual(written.map((w) => w.properties["Task name"].title[0].text.content), ["Morning routine reel", "FAQ carousel", "Weekend breakfast"]);
  assert.deepStrictEqual(
    written.map((w) => w.properties.Notes.rich_text[0].text.content),
    ["Posts Mon 21 Dec", "Posts Wed 23 Dec", "Posts Sun 27 Dec"],
  );
  for (const w of written) {
    assert.deepStrictEqual(w.properties.Due, { date: { start: "2026-12-18" } }, "every one due the Friday of the preparation week");
    assert.deepStrictEqual(w.properties.Category, { select: { name: "Client work" } });
    assert.deepStrictEqual(w.properties.Priority, { select: { name: "Medium" } });
  }
  assert.match(log.sends.at(-1)!.text, /Done\. Saved 3 of 3 tasks\./);
  assert.strictEqual(after.stage, "complete");
});

test("Task Manager weekly: ⏭ Go through them shows the first post's card; ❌ Not now saves nothing", async (t) => {
  const log = mockFetch(t);
  const { env, works } = fakeEnv();
  await maybeRunWeeklyCalendarCheck(env, SUNDAY_EVENING);
  let work = [...works.values()][0]!;
  work = await handleTaskCardTap(env, work, false, "bulkback");
  assert.match(log.sends.at(-1)!.text, /New task — draft[\s\S]*Morning routine reel[\s\S]*Due: Fri, 18 Dec 2026[\s\S]*Category: Client work[\s\S]*Comments: Posts Mon 21 Dec/);
  assert.ok(buttonsOf(log.sends.at(-1)!).includes(`taskcard:${work.workId}:saveall`), "⏩ Save all remaining is still there");
  work = await handleTaskCardTap(env, work, false, "edit");
  work = await handleTaskCardTap(env, work, false, "cancel");
  assert.match(log.sends.at(-1)!.text, /Stopped\. Saved 0 of 3 tasks\./);
  assert.strictEqual(taskWrites(log).length, 0);
});

test("Task Manager weekly: with no calendars in the list it stays quiet; an unreadable list is reported", async (t) => {
  const log = mockFetch(t, { list: [] });
  await maybeRunWeeklyCalendarCheck(fakeEnv().env, SUNDAY_EVENING);
  assert.strictEqual(log.sends.length, 0);
  const log2 = mockFetch(t, { list: "fail" });
  await maybeRunWeeklyCalendarCheck(fakeEnv().env, SUNDAY_EVENING);
  assert.match(log2.sends.at(-1)!.text, /couldn't read your Weekly calendars list/);
});

test("Task Manager weekly: no new posts says so, naming a calendar it couldn't read", async (t) => {
  const log = mockFetch(t, { list: [calendarRow("https://example.com/not-a-sheet")] });
  const { env, works } = fakeEnv();
  await maybeRunWeeklyCalendarCheck(env, SUNDAY_EVENING);
  assert.match(log.sends.at(-1)!.text, /no new posts for the week of Mon 21 Dec – Sun 27 Dec[\s\S]*Couldn't read: ReadyTOM \(not a Google Sheet or Doc link\)/);
  assert.strictEqual(works.size, 0, "no Work is started");
});

test("Task Manager weekly: without the list configured nothing runs", async (t) => {
  const log = mockFetch(t);
  await maybeRunWeeklyCalendarCheck(fakeEnv({ TASK_CALENDARS_DATA_SOURCE_ID: undefined }).env, SUNDAY_EVENING);
  assert.strictEqual(log.urls.length, 0);
});

test("Task Manager weekly: an unclear format is asked before the Sunday list; the answer splits the post", async (t) => {
  const sheet = [["Date", "Content Concept", "Format"], ["21 Dec 2026", "Morning routine", "Graphic / Reel"], ["23 Dec 2026", "FAQ", "Tutorial carousel"]];
  const log = mockFetch(t, { sheet });
  const { env, works } = fakeEnv();
  await maybeRunWeeklyCalendarCheck(env, SUNDAY_EVENING);
  assert.match(log.sends.at(-1)!.text, /🎞 \*Format check\* \(1 of 1\)\n\nMorning routine · Mon, 21 Dec 2026/);
  let work = [...works.values()][0]!;
  work = await handleTaskCardTap(env, work, false, "fmt_both");
  const list = log.sends.at(-1)!.text;
  assert.match(list, /Save all 3 tasks\?/);
  assert.match(list, /\*Mon 21 Dec\*\n• Static — Morning routine\n• Video — Morning routine\n\n\*Wed 23 Dec\*\n• Static — FAQ/);
  assert.strictEqual(taskWrites(log).length, 0);
});
