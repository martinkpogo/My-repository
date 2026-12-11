import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import type { Env } from "./types";
import {
  clipIntervalsToWindow,
  computeFreeIntervals,
  getCalendarAvailability,
  isValidTimeRange,
  mergeBusyIntervals,
  normalizeIntervals,
  type CalendarAvailabilityWindow,
} from "./googleCalendarAvailability";
import { GOOGLE_OAUTH_SCOPES } from "./googleOAuth";

const FREEBUSY_SCOPE = "https://www.googleapis.com/auth/calendar.freebusy";
const FULL_SCOPE = `openid email https://www.googleapis.com/auth/drive.readonly ${FREEBUSY_SCOPE}`;

// Fixed instants: the local day 2026-12-10 in Africa/Accra (UTC+00:00).
const DAY_START = Date.parse("2026-12-10T00:00:00.000Z");
const DAY_END = Date.parse("2026-12-11T00:00:00.000Z");
const WINDOW: CalendarAvailabilityWindow = { timeMin: DAY_START, timeMax: DAY_END };
const AT = (iso: string) => Date.parse(iso);

function createMockKv() {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async (options?: { prefix?: string; cursor?: string }) => ({
      keys: Array.from(store.keys())
        .filter((k) => !options?.prefix || k.startsWith(options.prefix))
        .map((name) => ({ name })),
      list_complete: true,
    }),
  };
}

function createFakeEnv(): { env: Env; kv: ReturnType<typeof createMockKv> } {
  const kv = createMockKv();
  const env = {
    STATE_KV: kv,
    GOOGLE_OAUTH_CLIENT_ID: "mock-google-client-id.apps.googleusercontent.com",
    GOOGLE_OAUTH_CLIENT_SECRET: "mock-google-client-secret",
  } as unknown as Env;
  return { env, kv };
}

async function seedAccount(
  kv: ReturnType<typeof createMockKv>,
  account: string,
  scope: string,
  expiresAt = Date.now() + 3_600_000,
): Promise<void> {
  await kv.put(
    `google_oauth_tokens:${account}`,
    JSON.stringify({
      access_token: `access-${account}`,
      refresh_token: `refresh-${account}`,
      expires_at: expiresAt,
      scope,
      account_identifier: account,
      updated_at: new Date().toISOString(),
    }),
  );
}

function okFreeBusy(busy: unknown[]): Response {
  return new Response(JSON.stringify({ kind: "calendar#freeBusyResponse", calendars: { primary: { busy } } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(t: any, handler: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? ({} as RequestInit) };
    calls.push(call);
    return handler(call.url, call.init);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return calls;
}

const freeBusyCalls = (calls: { url: string; init: RequestInit }[]) =>
  calls.filter((c) => c.url.includes("calendar/v3/freeBusy"));

test("Calendar Availability: adds exactly the approved Calendar scope and keeps every existing scope", () => {
  assert.strictEqual(
    GOOGLE_OAUTH_SCOPES,
    "openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/documents.readonly " +
      `https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/spreadsheets ${FREEBUSY_SCOPE}`,
  );
});

test("Calendar Availability: returns incomplete when no Google account is connected", async (t) => {
  const { env } = createFakeEnv();
  const calls = mockFetch(t, () => okFreeBusy([]));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /No Google account is connected/);
  assert.strictEqual(calls.length, 0, "no HTTP call may happen without a connected account");
});

test("Calendar Availability: queries every connected account, not only the default", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  await seedAccount(kv, "two@example.com", FULL_SCOPE);
  const calls = mockFetch(t, () => okFreeBusy([]));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "complete");
  const auths = freeBusyCalls(calls).map((c) => (c.init.headers as Record<string, string>).Authorization);
  assert.deepStrictEqual(auths.sort(), ["Bearer access-one@example.com", "Bearer access-two@example.com"]);
});

test("Calendar Availability: requests each account's primary calendar with an explicit RFC3339 range", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  const calls = mockFetch(t, () => okFreeBusy([]));
  await getCalendarAvailability(env, WINDOW);
  const request = freeBusyCalls(calls)[0];
  assert.ok(request, "one FreeBusy request");
  const body = JSON.parse(String(request.init.body));
  assert.deepStrictEqual(body.items, [{ id: "primary" }]);
  assert.strictEqual(body.timeZone, "Africa/Accra");
  const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
  assert.match(String(body.timeMin), rfc3339);
  assert.match(String(body.timeMax), rfc3339);
  assert.strictEqual(Date.parse(body.timeMin), DAY_START);
  assert.strictEqual(Date.parse(body.timeMax), DAY_END);
});

test("Calendar Availability: does not call FreeBusy when the required scope is missing", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", "openid email https://www.googleapis.com/auth/drive.readonly");
  const calls = mockFetch(t, () => okFreeBusy([]));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  assert.strictEqual(freeBusyCalls(calls).length, 0, "FreeBusy must not be called without the granted scope");
});

test("Calendar Availability: returns incomplete when an account requires reauthorization", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "old@example.com", "openid email");
  mockFetch(t, () => okFreeBusy([]));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /reauthorization required/);
});

test("Calendar Availability: returns incomplete when token retrieval fails", async (t) => {
  const { env, kv } = createFakeEnv();
  // Scope granted but the token is expired: the refresh path must run and fail closed.
  await seedAccount(kv, "one@example.com", FULL_SCOPE, Date.now() + 1_000);
  const calls = mockFetch(t, (url) =>
    url.includes("oauth2.googleapis.com/token")
      ? new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
      : okFreeBusy([]),
  );
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /reauthorization required/);
  assert.strictEqual(freeBusyCalls(calls).length, 0, "FreeBusy must not be called without a valid token");
});

test("Calendar Availability: returns incomplete when the API returns an HTTP error", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(t, () => new Response(JSON.stringify({ error: "backendError" }), { status: 500 }));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /HTTP 500/);
});

test("Calendar Availability: returns incomplete when a calendar-level error is returned", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(
    t,
    () =>
      new Response(
        JSON.stringify({
          calendars: { primary: { busy: [], errors: [{ domain: "global", reason: "freeBusyQueryFailed" }] } },
        }),
        { status: 200 },
      ),
  );
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /freeBusyQueryFailed/);
});

test("Calendar Availability: never reports partial account results as complete", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "good@example.com", FULL_SCOPE);
  await seedAccount(kv, "bad@example.com", FULL_SCOPE);
  mockFetch(t, (_url, init) => {
    const auth = (init.headers as Record<string, string>).Authorization;
    return auth === "Bearer access-good@example.com"
      ? okFreeBusy([{ start: "2026-12-10T09:00:00.000Z", end: "2026-12-10T10:00:00.000Z" }])
      : new Response(JSON.stringify({ error: "backendError" }), { status: 503 });
  });
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete", "one readable account out of two must not be reported as complete");
});

test("Calendar Availability: returns merged and clipped busy intervals in the complete result", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  await seedAccount(kv, "two@example.com", FULL_SCOPE);
  mockFetch(t, (_url, init) => {
    const auth = (init.headers as Record<string, string>).Authorization;
    return auth === "Bearer access-one@example.com"
      ? okFreeBusy([{ start: "2026-12-10T09:00:00.000Z", end: "2026-12-10T10:30:00.000Z" }])
      : okFreeBusy([
          { start: "2026-12-10T10:00:00.000Z", end: "2026-12-10T11:00:00.000Z" },
          { start: "2026-12-10T23:00:00.000Z", end: "2026-12-11T02:00:00.000Z" },
        ]);
  });
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "complete");
  if (result.status !== "complete") return;
  assert.deepStrictEqual(result.busyIntervals, [
    { start: AT("2026-12-10T09:00:00.000Z"), end: AT("2026-12-10T11:00:00.000Z") },
    { start: AT("2026-12-10T23:00:00.000Z"), end: DAY_END },
  ]);
  assert.deepStrictEqual(result.freeIntervals, [
    { start: DAY_START, end: AT("2026-12-10T09:00:00.000Z") },
    { start: AT("2026-12-10T11:00:00.000Z"), end: AT("2026-12-10T23:00:00.000Z") },
  ]);
});

test("Calendar Availability: merges overlapping and adjacent busy intervals", () => {
  assert.deepStrictEqual(
    mergeBusyIntervals([
      { start: 25, end: 30 },
      { start: 0, end: 10 },
      { start: 5, end: 15 },
      { start: 15, end: 20 },
    ]),
    [
      { start: 0, end: 20 },
      { start: 25, end: 30 },
    ],
  );
});

test("Calendar Availability: clips busy intervals to the requested working window", () => {
  const window = { start: 100, end: 200 };
  assert.deepStrictEqual(
    clipIntervalsToWindow(
      [
        { start: 50, end: 120 },
        { start: 150, end: 180 },
        { start: 190, end: 250 },
        { start: 0, end: 50 },
        { start: 300, end: 400 },
      ],
      window,
    ),
    [
      { start: 100, end: 120 },
      { start: 150, end: 180 },
      { start: 190, end: 200 },
    ],
  );
});

test("Calendar Availability: calculates free intervals correctly", () => {
  assert.deepStrictEqual(
    computeFreeIntervals(
      { start: 0, end: 100 },
      [
        { start: 20, end: 40 },
        { start: 40, end: 60 },
      ],
    ),
    [
      { start: 0, end: 20 },
      { start: 60, end: 100 },
    ],
  );
});

test("Calendar Availability: handles empty calendars and fully occupied windows", () => {
  assert.deepStrictEqual(computeFreeIntervals({ start: 0, end: 100 }, []), [{ start: 0, end: 100 }]);
  assert.deepStrictEqual(computeFreeIntervals({ start: 0, end: 100 }, [{ start: 0, end: 100 }]), []);
});

test("Calendar Availability: rejects invalid and reversed time ranges", async (t) => {
  assert.strictEqual(isValidTimeRange(100, 100), false, "empty range");
  assert.strictEqual(isValidTimeRange(200, 100), false, "reversed range");
  assert.strictEqual(isValidTimeRange(Number.NaN, 100), false, "NaN start");
  assert.strictEqual(isValidTimeRange(0, Number.POSITIVE_INFINITY), false, "infinite end");
  assert.strictEqual(isValidTimeRange(0, 100), true);
  const { env } = createFakeEnv();
  const calls = mockFetch(t, () => okFreeBusy([]));
  const result = await getCalendarAvailability(env, { timeMin: 200, timeMax: 100 });
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /invalid or empty/);
  assert.strictEqual(calls.length, 0, "an invalid range must be rejected before any discovery or HTTP call");
});

test("Calendar Availability: drops invalid and reversed intervals when normalizing", () => {
  assert.deepStrictEqual(
    normalizeIntervals([
      { start: 10, end: 10 },
      { start: 50, end: 20 },
      { start: 0, end: 5 },
      { start: Number.NaN, end: 3 },
    ]),
    [{ start: 0, end: 5 }],
  );
});

test("Calendar Availability: handles day-boundary and timezone-offset instants", () => {
  // Africa/Accra is UTC+00:00 with no DST, so the local day 2026-12-10 is
  // exactly [2026-12-10T00:00Z, 2026-12-11T00:00Z) as instants.
  const crossing = {
    start: AT("2026-12-09T23:00:00.000Z"),
    end: AT("2026-12-10T01:00:00.000Z"),
  };
  const window = { start: DAY_START, end: DAY_END };
  const clipped = clipIntervalsToWindow([crossing], window);
  assert.deepStrictEqual(clipped, [{ start: DAY_START, end: AT("2026-12-10T01:00:00.000Z") }]);
  assert.deepStrictEqual(computeFreeIntervals(window, clipped), [
    { start: AT("2026-12-10T01:00:00.000Z"), end: DAY_END },
  ]);
});

test("Calendar Availability: treats a malformed FreeBusy response as incomplete", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(t, () => new Response(JSON.stringify({}), { status: 200 }));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /Unexpected Calendar free\/busy response/);
});

test("Calendar Availability: accepts a valid response containing the requested primary calendar", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(
    t,
    () =>
      new Response(
        JSON.stringify({
          kind: "calendar#freeBusyResponse",
          calendars: { primary: { busy: [{ start: "2026-12-10T09:00:00.000Z", end: "2026-12-10T10:00:00.000Z" }] } },
        }),
        { status: 200 },
      ),
  );
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "complete");
  if (result.status !== "complete") return;
  assert.deepStrictEqual(result.busyIntervals, [
    { start: AT("2026-12-10T09:00:00.000Z"), end: AT("2026-12-10T10:00:00.000Z") },
  ]);
});

test("Calendar Availability: returns incomplete when the response is missing the primary calendar", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(t, () => new Response(JSON.stringify({ calendars: {} }), { status: 200 }));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.notStrictEqual(result.status, "complete", "a response without primary must never be complete");
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /missing primary calendar/);
});

test("Calendar Availability: rejects a substituted calendar key instead of primary", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(
    t,
    () =>
      new Response(
        JSON.stringify({
          calendars: {
            "someone@example.com": { busy: [{ start: "2026-12-10T09:00:00.000Z", end: "2026-12-10T10:00:00.000Z" }] },
          },
        }),
        { status: 200 },
      ),
  );
  const result = await getCalendarAvailability(env, WINDOW);
  assert.notStrictEqual(result.status, "complete", "an unrelated calendar key must never substitute for primary");
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /missing primary calendar/);
});

test("Calendar Availability: rejects a zero-length busy interval as incomplete", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(t, () => okFreeBusy([{ start: "2026-12-10T10:00:00.000Z", end: "2026-12-10T10:00:00.000Z" }]));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.notStrictEqual(result.status, "complete", "a zero-length interval must never be dropped into free time");
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /end must be after start/);
});

test("Calendar Availability: rejects a reversed busy interval as incomplete", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(t, () => okFreeBusy([{ start: "2026-12-10T11:00:00.000Z", end: "2026-12-10T09:00:00.000Z" }]));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.notStrictEqual(result.status, "complete", "a reversed interval must never be dropped into free time");
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /end must be after start/);
});

test("Calendar Availability: valid primary intervals still merge and clip into busy and free results", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(
    t,
    () =>
      new Response(
        JSON.stringify({
          calendars: {
            primary: {
              busy: [
                { start: "2026-12-10T09:00:00.000Z", end: "2026-12-10T10:30:00.000Z" },
                { start: "2026-12-10T10:00:00.000Z", end: "2026-12-10T11:00:00.000Z" },
                { start: "2026-12-10T23:00:00.000Z", end: "2026-12-11T02:00:00.000Z" },
              ],
            },
          },
        }),
        { status: 200 },
      ),
  );
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "complete");
  if (result.status !== "complete") return;
  assert.deepStrictEqual(result.busyIntervals, [
    { start: AT("2026-12-10T09:00:00.000Z"), end: AT("2026-12-10T11:00:00.000Z") },
    { start: AT("2026-12-10T23:00:00.000Z"), end: DAY_END },
  ]);
  assert.deepStrictEqual(result.freeIntervals, [
    { start: DAY_START, end: AT("2026-12-10T09:00:00.000Z") },
    { start: AT("2026-12-10T11:00:00.000Z"), end: AT("2026-12-10T23:00:00.000Z") },
  ]);
});

test("Calendar Availability: rejects busy intervals with unparseable timestamps as incomplete", async (t) => {
  const { env, kv } = createFakeEnv();
  await seedAccount(kv, "one@example.com", FULL_SCOPE);
  mockFetch(t, () => okFreeBusy([{ start: "not-a-timestamp", end: "2026-12-10T10:00:00.000Z" }]));
  const result = await getCalendarAvailability(env, WINDOW);
  assert.strictEqual(result.status, "incomplete");
  if (result.status === "incomplete") assert.match(result.reason, /unparseable busy interval/);
});

test("Calendar Availability: does not persist or log raw Calendar response data", () => {
  const source = readFileSync(new URL("./googleCalendarAvailability.ts", import.meta.url), "utf8");
  // Strip comments only: block comments wholesale, and line comments only
  // where `//` follows whitespace -- quoted URLs like https:// must survive.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
  const forbidden = [
    "kvPut",
    "logActivity",
    "console.",
    'from "./log"',
    'from "./notion"',
    'from "./ai"',
    'from "./kvStore"',
    'from "./handoff',
    "createPage",
    "sendTelegram",
  ];
  for (const token of forbidden) {
    assert.ok(!code.includes(token), `the availability module must never contain \`${token}\``);
  }
  assert.ok(code.includes('from "./googleOAuth"'), "must reuse the existing OAuth helpers");
  assert.ok(code.includes("freeBusy"), "must use only the FreeBusy endpoint");
  assert.ok(!code.includes("googleapis.com/calendar/v3/calendars"), "must never touch the Events API");
});
