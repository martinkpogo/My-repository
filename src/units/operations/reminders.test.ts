import test from "node:test";
import assert from "node:assert";
import type { Env } from "../../types";
import { fridayNudgeText, maybeSendFridayNudge, maybeSendWeeklyReview, weeklyReviewText } from "./reminders";
import type { OpenTask } from "./taskManager";

/** Task Manager reminders (Martin, 2026-12-09): Thursday nudge, Sunday review. */

const t = (name: string, due?: string): OpenTask => ({ name, status: "Not started", due });
const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";

test("Task Manager reminders: the nudge lists what is due tomorrow and still open, and says nothing when that is nothing", () => {
  const text = fridayNudgeText([t("META: Reel", "2026-12-11"), t("TikTok: Skit", "2026-12-11"), t("Old", "2026-12-08"), t("Later", "2026-12-20")], "2026-12-10")!;
  assert.match(text, /^⏰ \*Due tomorrow \(Fri 11 Dec\)\*: 2 still open\n\n• META · Reel\n• TikTok · Skit\n\nAlso overdue: 1/);
  assert.strictEqual(fridayNudgeText([t("Later", "2026-12-20")], "2026-12-10"), undefined);
});

test("Task Manager reminders: the review shows done this week, still overdue, and what's coming", () => {
  const text = weeklyReviewText([t("META: Nutrition carousel", "2026-12-14")], [t("Late", "2026-12-09"), t("Soon", "2026-12-16"), t("Far", "2026-12-30")], "2026-12-13");
  assert.strictEqual(
    text,
    "🗓 *Weekly review* — Mon 7 Dec – Sun 13 Dec\n\n✅ Done this week: 1\n• META · Nutrition carousel\n\n⚠️ Still overdue: 1\n• Late\n\n📅 Due in the next 7 days: 1",
  );
});

function env(): { env: Env; store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    env: {
      TELEGRAM_GROUP_CHAT_ID: "-100",
      TASKS_TOPIC_ID: "2456",
      TASKS_DATA_SOURCE_ID: TASKS_DS,
      TELEGRAM_BOT_TOKEN: "t",
      NOTION_TOKEN: "t",
      NOTION_VERSION: "2025-09-03",
      STATE_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async () => {} } as any,
    } as Env,
  };
}

function mock(tt: any, rows: { name: string; due?: string; status?: string }[]) {
  const sends: any[] = [];
  const bodies: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (u.includes("api.telegram.org")) {
      sends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (u.includes(`/data_sources/${TASKS_DS}/query`)) {
      bodies.push(body);
      const wantDone = JSON.stringify(body.filter).includes('"equals":"Done"');
      return new Response(
        JSON.stringify({
          results: rows
            .filter((r) => (wantDone ? r.status === "Done" : r.status !== "Done"))
            .map((r) => ({ id: r.name, properties: { "Task name": { title: [{ plain_text: r.name }] }, Status: { status: { name: r.status ?? "Not started" } }, Due: { date: r.due ? { start: r.due } : null } } })),
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${u}`);
  }) as any;
  tt.after(() => {
    globalThis.fetch = original;
  });
  return { sends, bodies };
}

test("Task Manager reminders: the nudge goes out Thursday from 18:00, once, to the Tasks topic", async (tt) => {
  const { sends } = mock(tt, [{ name: "Reel", due: "2026-12-11" }]);
  const { env: e } = env();
  await maybeSendFridayNudge(e, new Date("2026-12-10T17:30:00Z"));
  await maybeSendFridayNudge(e, new Date("2026-12-09T18:30:00Z"));
  assert.strictEqual(sends.length, 0, "not before 18:00, not on Wednesday");
  await maybeSendFridayNudge(e, new Date("2026-12-10T18:05:00Z"));
  await maybeSendFridayNudge(e, new Date("2026-12-10T18:35:00Z"));
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].message_thread_id, 2456);
  assert.match(sends[0].text, /Due tomorrow \(Fri 11 Dec\)/);
});

test("Task Manager reminders: the review goes out Sunday from 18:00, once, counting Done since Monday", async (tt) => {
  const { sends, bodies } = mock(tt, [{ name: "Carousel", due: "2026-12-11", status: "Done" }, { name: "Late", due: "2026-12-09" }]);
  const { env: e } = env();
  await maybeSendWeeklyReview(e, new Date("2026-12-13T18:05:00Z"));
  await maybeSendWeeklyReview(e, new Date("2026-12-13T18:35:00Z"));
  assert.strictEqual(sends.length, 1);
  assert.match(sends[0].text, /Weekly review\* — Mon 7 Dec – Sun 13 Dec[\s\S]*Done this week: 1\n• Carousel[\s\S]*Still overdue: 1\n• Late/);
  assert.deepStrictEqual(bodies[0].filter.and[1], { timestamp: "last_edited_time", last_edited_time: { on_or_after: "2026-12-07T00:00:00Z" } });
});
