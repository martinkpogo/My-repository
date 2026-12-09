import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { acceptAiImport, handleImportTasksRequest, inWindow, parseCellDate, parseImportWindow, tasksFromDocText, tasksFromSheetRows, tasksFromSheetTabs } from "./taskImport";
import { handleTaskCardTap, handleTaskFieldReply, setSendRetryPausesForTest } from "./taskWrites";
import { taskCommandFor } from "./operationsManifest";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";

/** Task Manager, Stage 3b: tasks from a Google Sheet or Doc. 2026-12-08 is a Tuesday. */

const TODAY = "2026-12-08";
const NOW = new Date(`${TODAY}T09:00:00Z`);
const GROUP = -1004435157576;
const TASKS_TOPIC = 2456;
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";
const SHEET_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd";
const SHEET_LINK = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit#gid=0`;
const DOC_LINK = `https://docs.google.com/document/d/${SHEET_ID}/edit`;

function kv(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed));
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async ({ prefix }: { prefix?: string } = {}) => ({
      keys: [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

const TOKENS = JSON.stringify({ access_token: "g-token", refresh_token: "r", expires_at: Date.now() + 3_600_000 });

function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    MARTIN_TELEGRAM_USER_ID: "123456",
    TELEGRAM_GROUP_CHAT_ID: String(GROUP),
    TASKS_TOPIC_ID: String(TASKS_TOPIC),
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    STATE_KV: kv({
      [`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`]: "task_manager:\n  purpose: test",
      "google_oauth_tokens:martin": TOKENS,
    }) as any,
    ...overrides,
  } as Env;
}

function workState(): WorkState {
  return { workId: "w1", chatId: GROUP, threadId: TASKS_TOPIC, unit: "Operations", hat: "Task Manager", actionName: "import_tasks", stage: "new" } as WorkState;
}

interface Log {
  urls: string[];
  sends: { text: string; message_thread_id?: number; reply_markup?: any }[];
  writes: { method: string; url: string; body: any }[];
  googleWrites: number;
}

/** Google returns `google`; Notion echoes a saved row; the AI provider is refused, as a blocked call would be. */
function mockFetch(t: any, google: (url: string) => Response, existingTasks: any[] = []): Log {
  const log: Log = { urls: [], sends: [], writes: [], googleWrites: 0 };
  const pagesById = new Map<string, any>();
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    log.urls.push(u);
    let body = init?.body ? JSON.parse(init.body) : undefined;
    if (u.includes("api.telegram.org")) {
      if (u.endsWith("/sendMessage")) log.sends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (u.includes("googleapis.com")) {
      if ((init?.method ?? "GET") !== "GET") log.googleWrites += 1;
      return google(u);
    }
    if (u.includes("api.notion.com")) {
      const method = init?.method ?? "GET";
      // The import's check of what is already in Tasks.
      if (u.includes("/query")) return new Response(JSON.stringify({ results: existingTasks }), { status: 200 });
      if (method !== "GET") log.writes.push({ method, url: u, body });
      // A read-back returns what was saved under that page id.
      let saved = body;
      let id = `page-${log.writes.length}`;
      if (method === "GET") {
        id = u.split("/pages/")[1] ?? "";
        saved = pagesById.get(id);
      } else if (body?.parent?.data_source_id === TASKS_DS) {
        pagesById.set(id, body);
      }
      const name = saved?.properties?.["Task name"]?.title?.[0]?.text?.content ?? "";
      body = saved;
      return new Response(
        JSON.stringify({
          id,
          parent: { type: "data_source_id", data_source_id: TASKS_DS },
          properties: {
            "Task name": { title: [{ plain_text: name }] },
            Status: { status: { name: "Not started" } },
            Due: { date: body?.properties?.Due?.date ?? null },
            Priority: { select: body?.properties?.Priority?.select ?? null },
            Category: { select: body?.properties?.Category?.select ?? null },
            Notes: { rich_text: (body?.properties?.Notes?.rich_text ?? []).map((r: any) => ({ plain_text: r.text.content })) },
          },
        }),
        { status: 200 },
      );
    }
    throw new Error(`blocked: ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return log;
}

/** A spreadsheet with these tabs: its tab list, then every tab's values. */
const spreadsheet = (tabs: Record<string, string[][]>, hidden: string[] = []) => (url: string) =>
  url.includes("?fields=")
    ? new Response(
        JSON.stringify({
          properties: { title: "ReadyTom Calendar December 2026" },
          sheets: Object.keys(tabs).concat(hidden).map((title) => ({ properties: { title, hidden: hidden.includes(title) } })),
        }),
        { status: 200 },
      )
    : new Response(JSON.stringify({ valueRanges: Object.values(tabs).map((values) => ({ values })) }), { status: 200 });
const sheet = (rows: string[][]) => spreadsheet({ Sheet1: rows });
const taskWrites = (log: Log) => log.writes.filter((w) => w.body?.parent?.data_source_id === TASKS_DS);
const buttonsOf = (m: { reply_markup?: any }) => (m.reply_markup?.inline_keyboard ?? []).flat().map((b: any) => b.callback_data as string);
const tap = (state: WorkState, value: string) => handleTaskCardTap(fakeEnv(), state, value === "approve", value, NOW);

const CALENDAR = [
  ["Date", "Platform", "Post", "Status"],
  ["09/12/2026", "Instagram", "Behind the scenes reel", "Draft"],
  ["10/12/2026", "LinkedIn", "Case study carousel", ""],
  ["30/12/2026", "Instagram", "Year in review", ""],
  ["", "", "", ""],
];

// --- pure parts --------------------------------------------------------------

test("Task Manager S3b: a Sheet or Doc link names import_tasks, whatever words come with it", () => {
  assert.strictEqual(taskCommandFor(`add tasks from ${SHEET_LINK} next week`), "import_tasks");
  assert.strictEqual(taskCommandFor(DOC_LINK), "import_tasks");
  assert.strictEqual(taskCommandFor("add https://example.com/x"), "add_task");
});

test("Task Manager S3b: calendar cell dates -- ISO, day-first slashes, written months, and weekday words", () => {
  assert.strictEqual(parseCellDate("2026-12-10", TODAY), "2026-12-10");
  assert.strictEqual(parseCellDate("10/12/2026", TODAY), "2026-12-10", "day first");
  assert.strictEqual(parseCellDate("10/12/26", TODAY), "2026-12-10");
  assert.strictEqual(parseCellDate("Thursday, December 10, 2026", TODAY), "2026-12-10");
  assert.strictEqual(parseCellDate("10 December 2026", TODAY), "2026-12-10");
  assert.strictEqual(parseCellDate("10 Dec", TODAY), "2026-12-10");
  assert.strictEqual(parseCellDate("31/02/2026", TODAY), undefined);
  assert.strictEqual(parseCellDate("Draft", TODAY), undefined);
});

test("Task Manager S3b: the period asked for, and the next 2 weeks by default", () => {
  assert.deepStrictEqual(parseImportWindow("next week", TODAY), { from: "2026-12-14", to: "2026-12-20", label: "next week" });
  assert.deepStrictEqual(parseImportWindow("this week", TODAY), { from: "2026-12-08", to: "2026-12-13", label: "this week" });
  assert.deepStrictEqual(parseImportWindow("this month", TODAY), { from: "2026-12-08", to: "2026-12-31", label: "this month" });
  assert.deepStrictEqual(parseImportWindow("next month", TODAY), { from: "2027-01-01", to: "2027-01-31", label: "next month" });
  assert.deepStrictEqual(parseImportWindow("next 10 days", TODAY), { from: "2026-12-08", to: "2026-12-17", label: "the next 10 days" });
  assert.deepStrictEqual(parseImportWindow("tasks please", TODAY), { from: "2026-12-08", to: "2026-12-21", label: "the next 2 weeks" });
});

test("Task Manager S3b: the no-AI sheet reading takes the date column and the post title, with the platform", () => {
  assert.deepStrictEqual(tasksFromSheetRows(CALENDAR, TODAY), [
    { name: "Instagram: Behind the scenes reel", due: "2026-12-09" },
    { name: "LinkedIn: Case study carousel", due: "2026-12-10" },
    { name: "Instagram: Year in review", due: "2026-12-30" },
  ]);
  // No recognisable headers: the date column is the one holding dates, the name the text column.
  assert.deepStrictEqual(tasksFromSheetRows([["a", "b"], ["12 Dec", "Pay rent"], ["", "Call bank"]], TODAY), [
    { name: "Pay rent", due: "2026-12-12" },
    { name: "Call bank", due: undefined },
  ]);
  assert.deepStrictEqual(tasksFromSheetRows([], TODAY), []);
});

test("Task Manager S3b: the no-AI doc reading takes bullet and dated lines only", () => {
  const doc = "Plan for December\n\n- Shoot product photos\n2. Write newsletter\nLaunch on 15/12/2026\nJust a paragraph of notes.\n";
  assert.deepStrictEqual(tasksFromDocText(doc, TODAY), [
    { name: "Shoot product photos", due: undefined },
    { name: "Write newsletter", due: undefined },
    { name: "Launch on 15/12/2026", due: "2026-12-15" },
  ]);
});

test("Task Manager S3b: dated tasks outside the period are left out; undated ones stay to be asked", () => {
  const window = parseImportWindow("this week", TODAY);
  assert.deepStrictEqual(inWindow([{ name: "a", due: "2026-12-09" }, { name: "b", due: "2026-12-30" }, { name: "c" }], window), [{ name: "a", due: "2026-12-09" }, { name: "c" }]);
});

test("Task Manager S3b: an AI list is used only when well formed", () => {
  assert.deepStrictEqual(acceptAiImport({ tasks: [{ name: "Reel", due: "2026-12-09" }, { name: "", due: null }, { name: "Post", due: "Friday" }, 7] }), [
    { name: "Reel", due: "2026-12-09" },
    { name: "Post", due: undefined },
  ]);
  assert.strictEqual(acceptAiImport({ tasks: [] }), null);
  assert.strictEqual(acceptAiImport({ tasks: "x" }), null);
  assert.strictEqual(acceptAiImport(null), null);
});

// --- the flow ----------------------------------------------------------------

test("Task Manager S3b: a calendar link reads only that sheet, lists the tasks for the period, and starts the questions -- writing nothing", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  const state = await handleImportTasksRequest(fakeEnv(), workState(), `tasks from ${SHEET_LINK} this week`, NOW);
  const googleCalls = log.urls.filter((u) => u.includes("googleapis.com"));
  assert.deepStrictEqual(googleCalls, [
    `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}?fields=properties.title,sheets.properties(title,hidden)`,
    `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchGet?ranges=${encodeURIComponent("'Sheet1'!A1:Z1000")}`,
  ]);
  assert.strictEqual(log.googleWrites, 0, "the file is only read");
  const intro = log.sends.find((m) => m.text.includes("📅"))!;
  assert.ok(intro, "the list was sent");
  assert.match(
    intro.text,
    /📅 \*ReadyTom Calendar December 2026\* — this week\n2 new posts\n\n\*Wed 9 Dec\*\n• Instagram · Behind the scenes reel\n\n\*Thu 10 Dec\*\n• LinkedIn · Case study carousel\n\nI'll go through them one at a time/,
    "grouped by day, platform first",
  );
  assert.ok(!intro.text.includes("Year in review"), "outside the period");
  assert.match(log.sends.at(-1)!.text, /Task 1 of 2:\* Instagram: Behind the scenes reel · Wed, 9 Dec 2026\n\nWhat priority\?/, "one message: the task, then its first question (the date came from the calendar)");
  assert.ok(buttonsOf(log.sends.at(-1)!).includes("taskcard:w1:pri_High_all"), "same-for-all buttons are offered while tasks remain");
  assert.strictEqual(state.awaiting, "task_field");
  assert.strictEqual(taskWrites(log).length, 0);
  assert.ok(log.sends.every((m) => m.message_thread_id === TASKS_TOPIC));
});

test("Task Manager S3b: each task is saved only on its own ✅; 'All:' answers are not asked again; ❌ skips one; a summary ends it", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this month`, NOW);
  // Task 1: priority for all, category for all, comment typed for this one.
  state = await tap(state, "pri_Medium_all");
  state = await tap(state, "cat_1_all");
  state = await handleTaskFieldReply(fakeEnv(), state, "use the new logo", NOW);
  assert.match(log.sends.at(-1)!.text, /New task — draft[\s\S]*Priority: Medium[\s\S]*Category: Freelance[\s\S]*Comments: use the new logo/);
  assert.ok(buttonsOf(log.sends.at(-1)!).includes("taskcard:w1:reject"));
  assert.strictEqual(taskWrites(log).length, 0, "nothing before ✅");
  state = await tap(state, "approve");
  assert.strictEqual(taskWrites(log).length, 1);
  assert.deepStrictEqual(taskWrites(log)[0]!.body.properties.Category, { select: { name: "Freelance" } });
  // Task 2: only comments are asked now, in the same message as the save note and the task header.
  assert.match(log.sends.at(-1)!.text, /✅ Saved: Instagram: Behind the scenes reel\n\*Task 2 of 3:\* LinkedIn: Case study carousel[^\n]*\n\nAny comments\?/);
  state = await tap(state, "notes_skip");
  state = await tap(state, "reject");
  assert.match(log.sends.at(-1)!.text, /^Hat: Task Manager\.\n\nSkipped: LinkedIn: Case study carousel\n\*Task 3 of 3:\*/);
  assert.strictEqual(taskWrites(log).length, 1, "a skipped task is not written");
  // Task 3 (the last): no "All:" buttons, since nothing remains after it.
  assert.ok(!buttonsOf(log.sends.at(-1)!).some((v: string) => v.endsWith("_all")));
  state = await tap(state, "notes_skip");
  state = await tap(state, "approve");
  assert.strictEqual(taskWrites(log).length, 2);
  // The "All:" answers given on task 1 reached task 3 without being asked again.
  assert.deepStrictEqual(taskWrites(log)[1]!.body.properties.Priority, { select: { name: "Medium" } });
  assert.deepStrictEqual(taskWrites(log)[1]!.body.properties.Category, { select: { name: "Freelance" } });
  assert.match(log.sends.at(-1)!.text, /Done\. Saved 2 of 3 tasks\./);
  assert.strictEqual(state.stage, "complete");
  assert.strictEqual(state.operations?.importQueue, undefined);
});

test("Task Manager S3b: ❌ Cancel on a question stops the whole import, keeping what was saved", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this month`, NOW);
  state = await tap(state, "pri_skip_all");
  state = await tap(state, "cat_skip_all");
  state = await tap(state, "notes_skip_all");
  state = await tap(state, "approve");
  // Task 2 has nothing left to ask, so it goes straight to its draft; cancel from its ✏️ menu.
  assert.match(log.sends.at(-1)!.text, /New task — draft/);
  state = await tap(state, "edit");
  state = await tap(state, "cancel");
  assert.match(log.sends.at(-1)!.text, /Stopped\. Saved 1 of 3 tasks\. The rest were not added\./);
  assert.strictEqual(state.stage, "cancelled");
  assert.strictEqual(taskWrites(log).length, 1);
});

test("Task Manager S3b: a Doc link reads that document and finds its task lines", async (t) => {
  const doc = { body: { content: [{ paragraph: { elements: [{ textRun: { content: "- Shoot product photos\n" } }] } }, { paragraph: { elements: [{ textRun: { content: "Notes only\n" } }] } }] } };
  const log = mockFetch(t, () => new Response(JSON.stringify(doc), { status: 200 }));
  await handleImportTasksRequest(fakeEnv(), workState(), DOC_LINK, NOW);
  assert.ok(log.urls.some((u) => u === `https://docs.googleapis.com/v1/documents/${SHEET_ID}`));
  assert.ok(log.sends.some((m) => /— the next 2 weeks\n1 new post\n\n\*No date\*\n• Shoot product photos/.test(m.text)));
});

test("Task Manager S3b: a file no connected account can open is reported, and nothing is added", async (t) => {
  const log = mockFetch(t, () => new Response("{}", { status: 403 }));
  const state = await handleImportTasksRequest(fakeEnv(), workState(), SHEET_LINK, NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /None of the connected Google accounts could open that file/);
  assert.strictEqual(taskWrites(log).length, 0);
});

test("Task Manager S3b: with no Google account connected, nothing is read", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  const env = fakeEnv({ STATE_KV: kv({ [`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`]: "x: y" }) as any });
  const state = await handleImportTasksRequest(env, workState(), SHEET_LINK, NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /No Google account is connected/);
  assert.strictEqual(log.urls.filter((u) => u.includes("googleapis.com")).length, 0);
});

test("Task Manager S3b: nothing in the period says so, and nothing is added", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  const state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} next month`, NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /didn't find any tasks for next month/);
});

test("Task Manager S3b: every visible tab is read, and with several tabs each task starts with its tab's name", async (t) => {
  const meta = [["Date", "Pillar", "Content Concept"], ["9 Dec 2026", "Social Impact", "Giving back post"]];
  const tiktok = [["Date", "Pillar", "Content Concept"], ["9 Dec 2026", "Social Impact", "Q&A clip"], ["10 Dec 2026", "Brand", "Myth busting skit"]];
  assert.deepStrictEqual(tasksFromSheetTabs([{ title: "META", rows: meta }, { title: "TikTok", rows: tiktok }], TODAY), [
    { name: "META: Giving back post", due: "2026-12-09" },
    { name: "TikTok: Q&A clip", due: "2026-12-09" },
    { name: "TikTok: Myth busting skit", due: "2026-12-10" },
  ]);
  // One tab: no prefix. A tab with its own platform column: its platform, not the tab name.
  assert.deepStrictEqual(tasksFromSheetTabs([{ title: "META", rows: meta }], TODAY), [{ name: "Giving back post", due: "2026-12-09" }]);
  assert.deepStrictEqual(tasksFromSheetTabs([{ title: "All", rows: CALENDAR.slice(0, 2) }, { title: "TikTok", rows: tiktok.slice(0, 2) }], TODAY)[0], {
    name: "Instagram: Behind the scenes reel",
    due: "2026-12-09",
  });

  const log = mockFetch(t, spreadsheet({ META: meta, TikTok: tiktok }, ["Old drafts"]));
  await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this week`, NOW);
  const batch = log.urls.find((u) => u.includes("values:batchGet"))!;
  assert.ok(batch.includes(encodeURIComponent("'META'!A1:Z1000")) && batch.includes(encodeURIComponent("'TikTok'!A1:Z1000")));
  assert.ok(!batch.includes("Old"), "a hidden tab is not read");
  assert.ok(log.sends.some((m) => /3 new posts\n\n\*Wed 9 Dec\*\n• META · Giving back post\n• TikTok · Q&A clip\n\n\*Thu 10 Dec\*\n• TikTok · Myth busting skit/.test(m.text)));
});

// --- Save all remaining (Martin, 2026-12-08) ----------------------------------

async function allSetForAll(t: any) {
  const log = mockFetch(t, sheet(CALENDAR));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this month`, NOW);
  state = await tap(state, "pri_High_all");
  state = await tap(state, "cat_2_all");
  state = await tap(state, "notes_skip_all");
  return { log, state };
}

test("Task Manager S3c: once priority, category and comments are set for all, the card offers ⏩ Save all remaining -- not before", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this month`, NOW);
  state = await tap(state, "pri_High_all");
  state = await tap(state, "cat_2");
  state = await tap(state, "notes_skip_all");
  assert.ok(!buttonsOf(log.sends.at(-1)!).includes("taskcard:w1:saveall"), "category was answered for this task only");
  const { log: log2 } = await allSetForAll(t);
  const card = log2.sends.at(-1)!;
  assert.match(card.text, /New task — draft/);
  assert.ok(buttonsOf(card).includes("taskcard:w1:saveall"));
  assert.ok(card.reply_markup.inline_keyboard.flat().some((b: any) => b.text === "⏩ Save all remaining (3)"));
});

test("Task Manager S3c: ⏩ shows every task and the shared details on one list, writing nothing; ↩ Back returns to the card", async (t) => {
  const { log, state: s0 } = await allSetForAll(t);
  let state = await tap(s0, "saveall");
  const list = log.sends.at(-1)!;
  assert.match(list.text, /Save all 3 tasks\?/);
  assert.match(list.text, /Priority: High · Category: Client work · Comments: none/);
  assert.match(list.text, /\*Wed 9 Dec\*\n• Instagram · Behind the scenes reel\n\n\*Thu 10 Dec\*\n• LinkedIn · Case study carousel\n\n\*Wed 30 Dec\*\n• Instagram · Year in review/);
  assert.deepStrictEqual(buttonsOf(list), ["taskcard:w1:bulkok", "taskcard:w1:bulkback"]);
  assert.strictEqual(taskWrites(log).length, 0, "nothing before ✅ Save all");
  state = await tap(state, "bulkback");
  assert.match(log.sends.at(-1)!.text, /New task — draft[\s\S]*Instagram: Behind the scenes reel/);
  assert.strictEqual(taskWrites(log).length, 0);
});

test("Task Manager S3c: ✅ Save all writes each task once with the shared details, reads each back, and ends the import", async (t) => {
  const { log, state: s0 } = await allSetForAll(t);
  let state = await tap(s0, "saveall");
  state = await tap(state, "bulkok");
  const written = taskWrites(log);
  assert.deepStrictEqual(
    written.map((w) => w.body.properties["Task name"].title[0].text.content),
    ["Instagram: Behind the scenes reel", "LinkedIn: Case study carousel", "Instagram: Year in review"],
  );
  for (const w of written) {
    assert.deepStrictEqual(w.body.properties.Priority, { select: { name: "High" } });
    assert.deepStrictEqual(w.body.properties.Category, { select: { name: "Client work" } });
    assert.strictEqual(w.body.properties.Notes, undefined);
  }
  assert.deepStrictEqual(written[2]!.body.properties.Due, { date: { start: "2026-12-30" } });
  assert.match(log.sends.at(-1)!.text, /^Hat: Task Manager\.\n\nDone\. Saved 3 of 3 tasks\.$/);
  assert.strictEqual(state.stage, "complete");
  assert.strictEqual(state.operations?.importQueue, undefined);
  await tap(state, "bulkok");
  assert.strictEqual(taskWrites(log).length, 3, "a second tap writes nothing");
});

test("Task Manager S3c: Save all after some tasks were already saved one by one counts them all", async (t) => {
  const { log, state: s0 } = await allSetForAll(t);
  let state = await tap(s0, "approve");
  state = await tap(state, "saveall");
  assert.match(log.sends.at(-1)!.text, /Save all 2 tasks\?/);
  state = await tap(state, "bulkok");
  assert.strictEqual(taskWrites(log).length, 3);
  assert.match(log.sends.at(-1)!.text, /Done\. Saved 3 of 3 tasks\./);
});

// --- one message per step, and retries (Martin, 2026-12-08: a 24-task import hit Telegram's rate limit) ---

test("Task Manager S3d: going through an import sends one message per tap", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this month`, NOW);
  state = await tap(state, "pri_High_all");
  state = await tap(state, "cat_2_all");
  let before = log.sends.length;
  state = await tap(state, "notes_skip");
  assert.strictEqual(log.sends.length - before, 1, "answering a question: one message");
  before = log.sends.length;
  state = await tap(state, "approve");
  assert.strictEqual(log.sends.length - before, 1, "saving and moving to the next task: one message");
  before = log.sends.length;
  state = await tap(state, "reject");
  assert.strictEqual(log.sends.length - before, 1, "skipping and moving on: one message");
});

test("Task Manager S3d: a message Telegram refuses is sent again, so the buttons arrive", async (t) => {
  setSendRetryPausesForTest([0, 0, 0]);
  t.after(() => setSendRetryPausesForTest([0, 3_000, 12_000]));
  const log = mockFetch(t, sheet(CALENDAR));
  let refusals = 2;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    if (String(url).endsWith("/sendMessage") && refusals > 0) {
      refusals -= 1;
      return new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests: retry after 1" }), { status: 429 });
    }
    return original(url, init);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this month`, NOW);
  assert.ok(log.sends.some((m) => /3 new posts/.test(m.text)), "the refused list was sent again and delivered");
});

test("Task Manager S3d: typing cancel ends an import; typing resend repeats the waiting question", async (t) => {
  const log = mockFetch(t, sheet(CALENDAR));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this month`, NOW);
  state = await handleTaskFieldReply(fakeEnv(), state, "resend", NOW);
  assert.match(log.sends.at(-1)!.text, /What priority\?/);
  assert.strictEqual(state.awaiting, "task_field");
  state = await handleTaskFieldReply(fakeEnv(), state, "cancel", NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /Stopped\. Saved 0 of 3 tasks\./);
  assert.strictEqual(taskWrites(log).length, 0);
});

// --- already in Tasks; short titles (Martin, 2026-12-09) ---------------------------

test("Task Manager S3e: posts already in Tasks are left out and counted; titles are shortened only on screen", async (t) => {
  const long = "Official launch of the #DiscoverReadyTOM Community Challenge with prizes for top entries";
  const sheetRows = [["Date", "Platform", "Post"], ["09/12/2026", "Instagram", "Behind the scenes reel"], ["10/12/2026", "TikTok", long]];
  const already = [{ id: "x", properties: { "Task name": { title: [{ plain_text: "instagram:  Behind the SCENES reel" }] }, Due: { date: { start: "2026-12-09" } } } }];
  const log = mockFetch(t, sheet(sheetRows), already);
  const state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this week`, NOW);
  const intro = log.sends.find((m) => m.text.includes("📅"))!;
  assert.match(intro.text, /1 new post · 1 already in Tasks \(left out\)/);
  assert.match(intro.text, /• TikTok · Official launch of the #DiscoverReadyTOM Communit…\n/);
  assert.ok(!intro.text.includes("Behind the scenes"), "the post already in Tasks is not offered");
  assert.strictEqual(state.operations?.guide?.draft.name, `TikTok: ${long}`, "the full name is what would be saved");
});

test("Task Manager S3e: when every post is already in Tasks, it says so and adds nothing", async (t) => {
  const already = ["Instagram: Behind the scenes reel", "LinkedIn: Case study carousel"].map((name) => ({ id: name, properties: { "Task name": { title: [{ plain_text: name }] } } }));
  const log = mockFetch(t, sheet(CALENDAR), already);
  const state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this week`, NOW);
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /All 2 posts for this week in that file are already in Tasks/);
  assert.strictEqual(taskWrites(log).length, 0);
});

// --- Static / Video split (Martin, 2026-12-09) ------------------------------------

import { classifyFormat, expandFormats, splitName } from "./taskListFormat";

test("Task Manager S3f: formats from Martin's calendar -- clear ones are one kind, a '/' with both kinds asks", () => {
  assert.strictEqual(classifyFormat("Reveal Reel"), "video");
  assert.strictEqual(classifyFormat("Launch Carousel"), "static");
  assert.strictEqual(classifyFormat("Celebration Graphic"), "static");
  assert.strictEqual(classifyFormat("Tutorial carousel"), "static");
  assert.strictEqual(classifyFormat("News Reporter Skit"), "video");
  assert.strictEqual(classifyFormat("Graphic / Reel"), "ask");
  assert.strictEqual(classifyFormat("Reel / Carousel"), "ask");
  assert.strictEqual(classifyFormat("Story graphic / short reel"), "ask");
  assert.strictEqual(classifyFormat("Live Teaser / Short Interview Clip"), "video", "both sides are video");
  assert.strictEqual(classifyFormat("Beautiful food shot / Reel"), "ask", "a '/' it can't fully read is asked, not guessed");
  assert.strictEqual(classifyFormat("Community Call-Out"), undefined, "unknown: stays one task");
  assert.strictEqual(classifyFormat(undefined), undefined);
});

test("Task Manager S3f: split names keep the platform in front", () => {
  assert.strictEqual(splitName("META: Farm to bowl", "Video"), "META: Video — Farm to bowl");
  assert.strictEqual(splitName("Farm to bowl", "Static"), "Static — Farm to bowl");
  assert.deepStrictEqual(
    expandFormats([
      { name: "META: A", format: "Reel" },
      { name: "META: B", format: "Graphic / Reel", formatChoice: "both" },
      { name: "META: C", format: "Call-out" },
    ]).map((t) => t.name),
    ["META: Video — A", "META: Static — B", "META: Video — B", "META: C"],
  );
});

const FORMAT_CAL = [
  ["Date", "Category", "Content Concept", "Format"],
  ["09/12/2026", "Brand", "Social impact mission", "Story graphic / short reel"],
  ["10/12/2026", "Brand", "Consistency hack", "Tutorial carousel"],
  ["11/12/2026", "Brand", "Morning rush skit", "Reel / Carousel"],
];

test("Task Manager S3f: unclear formats are asked one at a time first; Both makes two tasks; then the list is offered", async (t) => {
  const log = mockFetch(t, spreadsheet({ META: FORMAT_CAL, TikTok: [["Date", "Content Concept"], ["12/12/2026", "Q&A clip"]] }));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this week`, NOW);
  let q = log.sends.at(-1)!;
  assert.match(q.text, /🎞 \*Format check\* \(1 of 2\)\n\nMETA · Social impact mission · Wed, 9 Dec 2026\nThe calendar says "Story graphic \/ short reel"\. Which is it\?/);
  assert.deepStrictEqual(buttonsOf(q), ["taskcard:w1:fmt_static", "taskcard:w1:fmt_video", "taskcard:w1:fmt_both", "taskcard:w1:fmt_cancel"]);
  state = await tap(state, "fmt_both");
  q = log.sends.at(-1)!;
  assert.match(q.text, /Format check\* \(2 of 2\)\n\nMETA · Morning rush skit/);
  state = await tap(state, "fmt_video");
  const intro = log.sends.find((m) => m.text.includes("📅"))!;
  assert.match(intro.text, /5 new posts/);
  assert.match(
    intro.text,
    /\*Wed 9 Dec\*\n• META · Static — Social impact mission\n• META · Video — Social impact mission\n\n\*Thu 10 Dec\*\n• META · Static — Consistency hack\n\n\*Fri 11 Dec\*\n• META · Video — Morning rush skit\n\n\*Sat 12 Dec\*\n• TikTok · Q&A clip/,
  );
  assert.strictEqual(state.operations?.guide?.draft.name, "META: Static — Social impact mission");
  assert.strictEqual(taskWrites(log).length, 0, "nothing written");
});

test("Task Manager S3f: ❌ on a format question cancels the import, writing nothing", async (t) => {
  const log = mockFetch(t, spreadsheet({ META: FORMAT_CAL }));
  let state = await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this week`, NOW);
  state = await tap(state, "fmt_cancel");
  assert.strictEqual(state.stage, "cancelled");
  assert.match(log.sends.at(-1)!.text, /Cancelled\. Nothing was added\./);
  assert.strictEqual(taskWrites(log).length, 0);
});

test("Task Manager S3f: split tasks already in Tasks are left out, and the post isn't asked about again", async (t) => {
  // One tab, so no "META:" prefix on the names.
  const already = ["Static — Social impact mission", "Video — Social impact mission"].map((name) => ({
    id: name,
    properties: { "Task name": { title: [{ plain_text: name }] } },
  }));
  const log = mockFetch(t, spreadsheet({ META: FORMAT_CAL }), already);
  await handleImportTasksRequest(fakeEnv(), workState(), `${SHEET_LINK} this week`, NOW);
  assert.match(log.sends.at(-1)!.text, /Format check\* \(1 of 1\)\n\nMorning rush skit/, "only the post not yet in Tasks is asked about");
});
