import test from "node:test";
import assert from "node:assert";
import type { Env } from "../../types";
import { deliveryKind, deliveryMonth, deliverySummary, deliveryText, maybeSendMonthlyDelivery } from "./delivery";
import { taskCommandFor } from "./operationsManifest";

/** Task Manager delivery count (Martin, 2026-12-09). */

const TASKS_DS = "430cb004-e583-8142-820a-000bcf23eb55";

test("Task Manager delivery: command words name it with no AI", () => {
  for (const text of ["delivered", "delivered last month", "what did I deliver this month?", "invoice summary", "delivery count"]) {
    assert.strictEqual(taskCommandFor(text), "delivery", text);
  }
});

test("Task Manager delivery: this month so far, or last month (across the new year)", () => {
  assert.deepStrictEqual(deliveryMonth("delivered", "2026-12-09"), { from: "2026-12-01", to: "2026-12-09", label: "December 2026 so far" });
  assert.deepStrictEqual(deliveryMonth("delivered last month", "2026-12-09"), { from: "2026-11-01", to: "2026-11-30", label: "November 2026" });
  assert.deepStrictEqual(deliveryMonth("last month", "2027-01-01"), { from: "2026-12-01", to: "2026-12-31", label: "December 2026" });
});

test("Task Manager delivery: statics, videos and other work per category", () => {
  assert.strictEqual(deliveryKind("META: Static — Carousel"), "static");
  assert.strictEqual(deliveryKind("Video — Reel"), "video");
  assert.strictEqual(deliveryKind("Invoice the agency"), "other");
  const text = deliveryText(
    [
      { name: "META: Static — Nutrition carousel", status: "Done", category: "Freelance" },
      { name: "META: Video — Farm to bowl", status: "Done", category: "Freelance" },
      { name: "TikTok: Video — Myth busting", status: "Done", category: "Freelance" },
      { name: "Pay rent", status: "Done", category: "Personal" },
    ],
    { from: "2026-12-01", to: "2026-12-09", label: "December 2026 so far" },
  );
  assert.match(text, /^📦 \*Delivered — December 2026 so far\*\n4 tasks done\n\n\*Freelance\* — 1 static · 2 videos\n• META · Static — Nutrition carousel\n• META · Video — Farm to bowl\n• TikTok · Video — Myth busting\n\n\*Personal\* — 1 other\n• Pay rent/);
  assert.match(deliveryText([], { from: "", to: "", label: "December 2026 so far" }), /Nothing marked Done yet/);
});

function mock(tt: any, rows: any[]) {
  const sends: any[] = [];
  const filters: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (u.includes("api.telegram.org")) {
      sends.push(body);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (u.includes(`/data_sources/${TASKS_DS}/query`)) {
      filters.push(body.filter);
      return new Response(JSON.stringify({ results: rows }), { status: 200 });
    }
    throw new Error(`unexpected ${u}`);
  }) as any;
  tt.after(() => {
    globalThis.fetch = original;
  });
  return { sends, filters };
}

const row = (name: string, category?: string) => ({
  id: name,
  properties: { "Task name": { title: [{ plain_text: name }] }, Status: { status: { name: "Done" } }, Due: { date: null }, Category: { select: category ? { name: category } : null } },
});

function env(store = new Map<string, string>()): Env {
  return {
    TELEGRAM_GROUP_CHAT_ID: "-100",
    TASKS_TOPIC_ID: "2456",
    TASKS_DATA_SOURCE_ID: TASKS_DS,
    TELEGRAM_BOT_TOKEN: "t",
    NOTION_TOKEN: "t",
    NOTION_VERSION: "2025-09-03",
    STATE_KV: { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async () => {} } as any,
  } as Env;
}

test("Task Manager delivery: on request, Done tasks edited in the month are counted", async (tt) => {
  const { filters } = mock(tt, [row("META: Video — Reel", "Freelance")]);
  const reply = await deliverySummary(env(), "delivered last month", new Date("2026-12-09T10:00:00Z"));
  assert.match(reply, /Delivered — November 2026\*\n1 task done\n\n\*Freelance\* — 1 video/);
  assert.deepStrictEqual(filters[0].and, [
    { property: "Status", status: { equals: "Done" } },
    { timestamp: "last_edited_time", last_edited_time: { on_or_after: "2026-11-01T00:00:00Z" } },
    { timestamp: "last_edited_time", last_edited_time: { on_or_before: "2026-11-30T23:59:59Z" } },
  ]);
});

test("Task Manager delivery: the 1st of the month from 09:00, last month's count goes to the Tasks topic once", async (tt) => {
  const { sends } = mock(tt, [row("META: Static — Carousel", "Freelance")]);
  const e = env();
  await maybeSendMonthlyDelivery(e, new Date("2027-01-01T08:30:00Z"));
  await maybeSendMonthlyDelivery(e, new Date("2026-12-31T09:30:00Z"));
  assert.strictEqual(sends.length, 0);
  await maybeSendMonthlyDelivery(e, new Date("2027-01-01T09:05:00Z"));
  await maybeSendMonthlyDelivery(e, new Date("2027-01-01T09:35:00Z"));
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].message_thread_id, 2456);
  assert.match(sends[0].text, /Delivered — December 2026\*/);
});
