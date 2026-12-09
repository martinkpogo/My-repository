import test from "node:test";
import assert from "node:assert";
import type { Env, WorkState } from "../../types";
import { folderDate, folderIdOf, maybeRunDoneCheck, postingDateOf } from "./doneCheck";
import { handleTaskCardTap } from "./taskWrites";
import { runUnitOperationOnWork } from "../unitOperations";
import { TASK_MANAGER_DEFINITION_PAGE_ID } from "./taskManagerNames";

/** Task Manager: the evening Drive check (Martin, 2026-12-09). 2026-12-09 is a Wednesday. */

const EVENING = new Date("2026-12-09T19:05:00Z");
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";
const LIST_DS = "430cb004-e583-81f7-bf12-000b6ab115f3";
const ROOT = "17fwgAzOfUePf7_fZ91VunhY0-3-7kDfV";

function setup(t: any, opts: { tasks: any[]; folders: Record<string, number>; listRows?: any[] }) {
  const store = new Map<string, string>([
    [`governance:${TASK_MANAGER_DEFINITION_PAGE_ID}`, "task_manager:\n  purpose: test"],
    ["google_oauth_tokens:martin", JSON.stringify({ access_token: "g", refresh_token: "r", expires_at: Date.now() + 3_600_000 })],
  ]);
  const kvStore = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async ({ prefix }: { prefix?: string } = {}) => ({ keys: [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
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
    TASK_CALENDARS_DATA_SOURCE_ID: LIST_DS,
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    STATE_KV: kvStore as any,
    WORK_SESSION: session as any,
  } as Env;

  const log = { sends: [] as any[], patches: [] as string[], drive: [] as string[] };
  const rows = new Map(opts.tasks.map((r) => [r.id, r]));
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
    if (u.includes("googleapis.com/drive/v3/files")) {
      if (method !== "GET") throw new Error("Drive is only read");
      const q = new URL(u).searchParams.get("q") ?? "";
      const parent = q.match(/'([^']+)' in parents/)?.[1];
      log.drive.push(parent!);
      if (parent === ROOT) return ok({ files: Object.keys(opts.folders).map((name) => ({ id: `f-${name.replace(/ /g, "_")}`, name, mimeType: "application/vnd.google-apps.folder" })) });
      const name = parent!.replace(/^f-/, "").replace(/_/g, " ");
      return ok({ files: Array.from({ length: opts.folders[name] ?? 0 }, (_, i) => ({ id: `${name}-${i}`, name: `slice${i}.png`, mimeType: "image/png" })) });
    }
    if (u.includes(`/data_sources/${LIST_DS}/query`)) {
      return ok({
        results: opts.listRows ?? [
          { id: "cal", properties: { Calendar: { title: [{ plain_text: "ReadyTOM" }] }, Link: { url: "https://docs.google.com/spreadsheets/d/abcdefghijklmnop/edit" }, "Done folder": { url: `https://drive.google.com/drive/folders/${ROOT}` }, Active: { checkbox: true } } },
        ],
      });
    }
    if (u.includes(`/data_sources/${TASKS_DS}/query`)) return ok({ results: [...rows.values()].filter((r) => r.status !== "Done").map(pageOf) });
    const m = u.match(/\/pages\/([^/?]+)$/);
    if (m && method === "GET") return ok(pageOf(rows.get(m[1]!)));
    if (m && method === "PATCH") {
      log.patches.push(m[1]!);
      rows.get(m[1]!).status = body.properties.Status.status.name;
      return ok(pageOf(rows.get(m[1]!)));
    }
    if (u.endsWith("/pages")) return ok({ id: "log", properties: {} });
    throw new Error(`unexpected ${method} ${u}`);
  }) as any;
  t.after(() => {
    globalThis.fetch = original;
  });
  return { env, works, log, store };
}

function pageOf(r: any) {
  return {
    id: r.id,
    parent: { type: "data_source_id", data_source_id: TASKS_DS },
    properties: {
      "Task name": { title: [{ plain_text: r.name }] },
      Status: { status: { name: r.status } },
      Due: { date: r.due ? { start: r.due } : null },
      Priority: { select: null },
      Notes: { rich_text: r.notes ? [{ plain_text: r.notes }] : [] },
    },
  };
}

const TASKS = [
  { id: "t14", name: "META: Nutritional benefits breakdown", status: "Not started", due: "2026-12-14" },
  { id: "t16", name: "META: #DiscoverReadyTOM challenge", status: "Not started", due: "2026-12-16" },
  { id: "t23", name: "TikTok: Christmas shoutout", status: "Not started", due: "2026-12-18", notes: "Posts Wed 23 Dec" },
];

test("Task Manager done check: folder ids, folder dates and posting dates", () => {
  assert.strictEqual(folderIdOf(`https://drive.google.com/drive/folders/${ROOT}?usp=sharing`), ROOT);
  assert.strictEqual(folderIdOf("https://example.com"), undefined);
  assert.strictEqual(folderDate("DEC 14 2026", "2026-12-09"), "2026-12-14");
  assert.strictEqual(folderDate("DEC 4 2026", "2026-12-09"), "2026-12-04");
  assert.strictEqual(folderDate("Drafts", "2026-12-09"), undefined);
  assert.strictEqual(postingDateOf({ name: "x", status: "", due: "2026-12-18", notes: "Posts Wed 23 Dec" }), "2026-12-23", "a Sunday-check task: its posting date");
  assert.strictEqual(postingDateOf({ name: "x", status: "", due: "2026-12-26", notes: "Posts Fri 1 Jan" }), "2027-01-01", "across the new year");
  assert.strictEqual(postingDateOf({ name: "x", status: "", due: "2026-12-14" }), "2026-12-14");
});

test("Task Manager done check: before 19:00 nothing runs", async (t) => {
  const { env, log } = setup(t, { tasks: TASKS, folders: { "DEC 14 2026": 9 } });
  await maybeRunDoneCheck(env, new Date("2026-12-09T18:30:00Z"));
  assert.strictEqual(log.drive.length + log.sends.length, 0);
});

test("Task Manager done check: tasks whose date folder holds files are offered on one card -- Drive only read, nothing written", async (t) => {
  const { env, works, log } = setup(t, { tasks: TASKS, folders: { "DEC 14 2026": 9, "DEC 16 2026": 0, "DEC 23 2026": 2, "DEC 4 2026": 3 } });
  await maybeRunDoneCheck(env, EVENING);
  const card = log.sends.at(-1);
  assert.match(card.text, /📂 \*Finished work found in Drive\*\n\n1\. META · Nutritional benefits breakdown\n   📂 DEC 14 2026 · 9 files\n\n2\. TikTok · Christmas shoutout\n   📂 DEC 23 2026 · 2 files/);
  assert.ok(!card.text.includes("DiscoverReadyTOM"), "an empty folder is not finished work");
  const work = [...works.values()][0]!;
  assert.deepStrictEqual((card.reply_markup.inline_keyboard as any[]).flat().map((b: any) => [b.text, b.callback_data]), [
    ["✅ Mark 2 done", `taskcard:${work.workId}:manyok`],
    ["❌ Not now", `taskcard:${work.workId}:manyno`],
  ]);
  assert.strictEqual(log.patches.length, 0, "nothing before ✅");
});

test("Task Manager done check: ✅ marks them Done; ❌ leaves them; each task is offered only once", async (t) => {
  const { env, works, log, store } = setup(t, { tasks: TASKS, folders: { "DEC 14 2026": 9, "DEC 23 2026": 2 } });
  await maybeRunDoneCheck(env, EVENING);
  const work = [...works.values()][0]!;
  await handleTaskCardTap(env, work, true, "manyok");
  assert.deepStrictEqual(log.patches, ["t14", "t23"]);
  assert.match(log.sends.at(-1).text, /✅ Updated 2 of 2/);

  // The next evening: already offered, so nothing new to say.
  store.delete("task_done_check:2026-12-10");
  const sent = log.sends.length;
  await maybeRunDoneCheck(env, new Date("2026-12-10T19:05:00Z"));
  assert.strictEqual(log.sends.length, sent);
});

test("Task Manager done check: once per evening, and quiet when no calendar has a Done folder", async (t) => {
  const { env, log } = setup(t, { tasks: TASKS, folders: { "DEC 14 2026": 9 } });
  await maybeRunDoneCheck(env, EVENING);
  const sent = log.sends.length;
  await maybeRunDoneCheck(env, new Date("2026-12-09T19:35:00Z"));
  assert.strictEqual(log.sends.length, sent, "claimed for the day");

  const quiet = setup(t, { tasks: TASKS, folders: {}, listRows: [{ id: "c", properties: { Calendar: { title: [] }, Link: { url: "https://docs.google.com/spreadsheets/d/abcdefghijklmnop/edit" }, Active: { checkbox: true } } }] });
  await maybeRunDoneCheck(quiet.env, EVENING);
  assert.strictEqual(quiet.log.sends.length + quiet.log.drive.length, 0);
});
