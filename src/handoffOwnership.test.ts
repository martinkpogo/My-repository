/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import { adoptHandoffOwnership, pickupResultFromSkillRun, runWithAdoptedOwnership, STAGED_INTERACTION_FIELDS } from "./handoffOwnership";
import { findCallbackPrefixOwner, findUnitManifest } from "./units/registry";
import { findCallbackHandler, type HatManifest, type PickupResult } from "./units/unitManifest";
import { resolveAwaitingHandler } from "./units/awaitingDispatch";
import * as finance from "./units/finance/valueBasedPricingAssessor";
import { handlePickup as strategyHandlePickup } from "./units/strategy/strategyAnalyst";
import { handleHandoffPickup as marketingHandleHandoffPickup } from "./hats/executionEngine";
import { handleProposalHandoffPickup as salesHandleProposalHandoffPickup } from "./units/sales/tokenSafeProposal";
import { runWithRecordedActionSkills } from "./runtime/actionSkills";
import type { Env, Unit, WorkState } from "./types";
import type { ResolvedActionSkillSet, SkillId } from "./platform/skillRegistry";

/**
 * Covers the cross-Unit Handoff pickup ownership contract (see
 * src/handoffOwnership.ts and docs/enig-operating-model.md, "Handoff is a
 * Business Object, not a routing subsystem"):
 *
 *  1. A pickup ADOPTS the Handoff's destination facts as the Work's recorded
 *     Unit/Hat/Action, so the receiving Unit owns the interaction from the
 *     moment it claims the Handoff -- buttons, awaiting replies, declared
 *     Skills and Access authority all resolve against it (the reported bug:
 *     "Redo Finance Quote" did nothing on a Strategy-originated session).
 *  2. A Work that already records that destination is untouched (the
 *     external path inits a new session with exactly these values).
 *  3. Every ambiguity fails closed BEFORE the handler runs, so nothing is
 *     claimed and nothing is persisted -- the Handoff stays Pending.
 *  4. The sending Unit's staged interaction does not travel with the Work,
 *     and its old buttons are refused by prefix ownership rather than
 *     silently doing nothing.
 *  5. A pickup whose recorded Skills cannot be resolved -- or whose result
 *     is anything but an explicit, well-formed PickupResult -- commits
 *     nothing: the refusal is explicit, the original WorkState survives,
 *     and no ownership-transfer Activity entry is written.
 */

const FINANCE_HAT = "Value-Based Pricing Assessor";
const STRATEGY_HAT = "Strategy Analyst";
const SALES_HAT = "Sales Executive";

function fakeEnv(): Env {
  return {
    AI: {} as any,
    WORK_SESSION: {} as any,
    STATE_KV: {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }) as any,
    } as any,
    NOTION_VERSION: "2025-09-03",
    AI_MODEL_PRIMARY: "test-model",
    AI_MODEL_LIGHT: "test-model-light",
    ENTITY_DATA_SOURCE_ID: "entity-ds",
    MATTERS_DATA_SOURCE_ID: "matters-ds",
    PROPOSALS_DATA_SOURCE_ID: "proposals-ds",
    HANDOFFS_DATA_SOURCE_ID: "handoffs-ds",
    ACTIVITY_LOG_DATA_SOURCE_ID: "activity-log-ds",
    LEADS_DATA_SOURCE_ID: "leads-ds",
    TELEGRAM_BOT_TOKEN: "test-token",
    MARTIN_TELEGRAM_USER_ID: "9999",
    NOTION_TOKEN: "test-notion-token",
    TELEGRAM_GROUP_CHAT_ID: "-1004435157576",
    WORKSPACE_TOPIC_ID: "100",
    OPERATIONS_TOPIC_ID: "14",
  } as any;
}

interface NotionCall {
  method: string;
  url: string;
}

/** Serves Handoff page reads (GET /v1/pages/<id>) and Activity-log creates (POST /v1/pages); throws on anything else. */
function mockNotion(t: any, pages: Record<string, unknown>): NotionCall[] {
  const originalFetch = globalThis.fetch;
  const calls: NotionCall[] = [];
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    if (!url.includes("api.notion.com")) throw new Error(`Unexpected fetch in test: ${url}`);
    const method = (init.method ?? "GET").toUpperCase();
    calls.push({ method, url });
    if (method === "GET" && url.includes("/v1/pages/")) {
      const id = url.split("/v1/pages/")[1].split("?")[0];
      const page = pages[id];
      if (!page) return new Response(JSON.stringify({ message: "Could not find page." }), { status: 404 });
      return new Response(JSON.stringify(page), { status: 200 });
    }
    if (method === "POST" && url.replace(/\/+$/, "").endsWith("/v1/pages")) {
      return new Response(JSON.stringify({ id: "activity-page", url: "https://notion.so/activity-page", properties: {} }), { status: 200 });
    }
    throw new Error(`Unexpected Notion request in test: ${method} ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return calls;
}

function handoffPage(id: string, toUnit: string, toHat: string, reason = "Approved work ready for the receiving Unit.") {
  return {
    id,
    url: `https://notion.so/${id}`,
    parent: { type: "data_source_id", data_source_id: "handoffs-ds" },
    properties: {
      "To Unit": { select: { name: toUnit } },
      "To Hat": { rich_text: [{ plain_text: toHat }] },
      Reason: { rich_text: [{ plain_text: reason }] },
    },
  };
}

/** A Strategy-owned session mid-chain: exactly the state the reported bug ran on. */
function strategyState(): WorkState {
  const state: WorkState = {
    workId: "work-1",
    chatId: 9999,
    threadId: 100,
    unit: "Strategy",
    hat: STRATEGY_HAT,
    actionName: "diagnose",
    stage: "in_progress",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    handoffId: "handoff-finance",
    // The sending Unit's staged interaction: none of it may travel.
    awaiting: "strategy_feedback",
    pendingActionSummary: {
      label: "Strategy proposal",
      message: "Approve this proposal?",
      buttons: [[{ text: "Approve", callback_data: "sprop:work-1:1.a" }]],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    strategy: { pendingApproval: {
      kind: "strategy_intervention",
      strategyWorkSessionId: "work-1",
      proposalId: "prop-1",
      proposalVersion: 1,
      decisionOptions: ["approve", "refine", "reject"],
    } },
    workStatus: { hat: STRATEGY_HAT, header: "Strategy Analyst — diagnose", done: ["read Handoff"] },
    workStatusMessageId: 4242,
  };
  return state;
}

function clone(state: WorkState): WorkState {
  return JSON.parse(JSON.stringify(state));
}

test("pickup adopts the Handoff destination: Strategy-owned Work records Finance/Value-Based Pricing Assessor/price before its handler runs", async (t) => {
  const calls = mockNotion(t, { "handoff-finance": handoffPage("handoff-finance", "Finance", FINANCE_HAT) });
  const state = strategyState();
  const before = clone(state);

  const seen: WorkState[] = [];
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (adopted) => {
    seen.push(adopted);
    return { outcome: "claimed", state: adopted };
  });

  assert.strictEqual(seen.length, 1, "the pickup handler must run exactly once");
  assert.strictEqual(seen[0].unit, "Finance", "the handler runs against the staged candidate carrying the adopted ownership");
  assert.strictEqual(result.unit, "Finance", "the committed candidate is what the caller saves");
  assert.strictEqual(result.hat, FINANCE_HAT, "the destination Hat is the one the Handoff names");
  assert.strictEqual(result.actionName, "price", "the resolved pickup Action is what Access and Skills resolve from here on");

  // Identity and chain continuity are untouched: same Work, same chat, same
  // Handoff (the very record handlePickup will claim).
  assert.strictEqual(result.workId, before.workId, "workId must not change -- the session is reused, never duplicated");
  assert.strictEqual(result.chatId, before.chatId, "chatId must not change");
  assert.strictEqual(result.threadId, before.threadId, "threadId must not change");
  assert.strictEqual(result.handoffId, before.handoffId, "handoffId must stay the Handoff being claimed");

  // The sending Unit's staged interaction does not travel into the committed state.
  assert.strictEqual(result.awaiting, undefined, "a stale awaiting reply must not survive the transfer");
  assert.strictEqual(result.pendingActionSummary, undefined, "a stale re-sent approval button must not survive");
  assert.strictEqual(result.strategy?.pendingApproval, undefined, "the sending Unit's staged approval must not survive");
  assert.strictEqual(result.workStatus, undefined, "a stale status bubble must not be edited by the receiving Unit");
  assert.strictEqual(result.workStatusMessageId, undefined, "the receiving Unit must not edit the sending Unit's status message");

  // The original WorkState is preserved unchanged on a successful claim.
  assert.strictEqual(state.unit, "Strategy", "the original WorkState is preserved; the candidate is what is committed");

  assert.ok(
    calls.some((c) => c.method === "POST"),
    "the transfer is recorded in the Activity & Decision Log as governance evidence",
  );
});

test("pickup adoption is a strict no-op when the Work already records that destination (the external path's init values)", async (t) => {
  const calls = mockNotion(t, { "handoff-finance": handoffPage("handoff-finance", "Finance", FINANCE_HAT) });
  const state: WorkState = {
    workId: "work-external",
    chatId: 9999,
    unit: "Finance",
    hat: FINANCE_HAT,
    actionName: "price",
    stage: "in_progress",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    handoffId: "handoff-finance",
    awaiting: "value_context_more",
    pendingActionSummary: {
      label: "Quote",
      message: "Approve quote?",
      buttons: [[{ text: "Approve", callback_data: "quote:work-external:approve" }]],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  };

  let ran = 0;
  await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (adopted) => {
    ran++;
    return { outcome: "claimed", state: adopted };
  });

  assert.strictEqual(ran, 1, "the handler must still run");
  assert.strictEqual(state.unit, "Finance", "unit unchanged");
  assert.strictEqual(state.hat, FINANCE_HAT, "hat unchanged");
  assert.strictEqual(state.actionName, "price", "action unchanged");
  assert.strictEqual(state.awaiting, "value_context_more", "an already-correct Work keeps its OWN awaiting state -- adoption never clears it");
  assert.ok(state.pendingActionSummary, "an already-correct Work keeps its own staged approval");
  assert.equal(
    calls.filter((c) => c.method === "POST").length,
    0,
    "no transfer means nothing to log -- no Activity write for a no-op",
  );
});

test("pickup refuses closed when the Handoff names a different destination Unit -- handler never runs, state unchanged", async (t) => {
  mockNotion(t, { "handoff-finance": handoffPage("handoff-finance", "Sales", SALES_HAT) });
  const state = strategyState();
  const before = clone(state);
  let ran = 0;

  await assert.rejects(
    () =>
      runWithAdoptedOwnership(fakeEnv(), state, "Finance", async () => {
        ran++;
        return { outcome: "claimed", state };
      }),
    /does not match this discovery loop's Unit "Finance"/,
    "the destination-mismatch reason must reach the failure report",
  );
  assert.strictEqual(ran, 0, "no handler may run on a session whose ownership could not be established");
  assert.deepStrictEqual(state, before, "a refused adoption leaves the Work exactly as it was");
});

test("pickup refuses closed when the destination names a Hat the Unit does not declare", async (t) => {
  mockNotion(t, { "handoff-finance": handoffPage("handoff-finance", "Finance", "Ghost Hat") });
  const state = strategyState();
  const before = clone(state);
  let ran = 0;

  await assert.rejects(
    () =>
      runWithAdoptedOwnership(fakeEnv(), state, "Finance", async () => {
        ran++;
        return { outcome: "claimed", state };
      }),
    /refusing to run the Finance pickup/,
    "an unregistered destination Hat must stop the pickup",
  );
  assert.strictEqual(ran, 0, "the handler must not run");
  assert.deepStrictEqual(state, before, "nothing partial is mutated");
});

test("pickup refuses closed when the Work records no Handoff at all -- no network call is made", async (t) => {
  const calls = mockNotion(t, {});
  const state = strategyState();
  state.handoffId = undefined;

  await assert.rejects(
    () => runWithAdoptedOwnership(fakeEnv(), state, "Finance", async () => ({ outcome: "claimed", state })),
    /no Handoff recorded on the Work/,
    "a pickup that cannot name the Handoff owning it must not guess",
  );
  assert.strictEqual(calls.length, 0, "nothing is even read when there is no Handoff");
});

test("full Strategy -> Finance -> Sales chain transfers ownership twice on the same Work", async (t) => {
  mockNotion(t, {
    "handoff-finance": handoffPage("handoff-finance", "Finance", FINANCE_HAT),
    "handoff-sales": handoffPage("handoff-sales", "Sales", SALES_HAT),
  });
  let state = strategyState();

  const adopted1 = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (adopted) => ({
    outcome: "claimed",
    state: adopted,
  }));
  assert.strictEqual(
    `${adopted1.unit}/${adopted1.hat}/${adopted1.actionName}`,
    `Finance/${FINANCE_HAT}/price`,
    "first leg adopts Finance on the committed candidate",
  );
  state = adopted1;

  // Exactly what valueBasedPricingAssessor does when it queues its own
  // outbound Handoff: adopt the new record on the same session.
  state.handoffId = "handoff-sales";
  const adopted2 = await runWithAdoptedOwnership(fakeEnv(), state, "Sales", async (adopted) => ({
    outcome: "claimed",
    state: adopted,
  }));
  assert.strictEqual(
    `${adopted2.unit}/${adopted2.hat}/${adopted2.actionName}`,
    `Sales/${SALES_HAT}/proposal_draft`,
    "second leg adopts Sales on the same Work -- still no second session",
  );
  state = adopted2;
  assert.strictEqual(state.workId, "work-1", "one Work, one session, for the whole chain");
  assert.strictEqual(state.handoffId, "handoff-sales", "the Work tracks the Handoff currently being claimed");
});

test("after adoption the receiving Unit's buttons and replies resolve; the sending Unit's do not", async (t) => {
  mockNotion(t, { "handoff-finance": handoffPage("handoff-finance", "Finance", FINANCE_HAT) });
  const strategyHat = findUnitManifest("Strategy")!.hats[STRATEGY_HAT];
  const financeHat = findUnitManifest("Finance")!.hats[FINANCE_HAT];

  // The bug, stated as a lookup: before the transfer, Finance's own buttons
  // and continuations resolve to nothing on a Strategy-owned session.
  assert.strictEqual(findCallbackHandler("quote", strategyHat), undefined, "Finance's quote buttons are unreachable under the sending Unit");
  assert.strictEqual(
    resolveAwaitingHandler({ unit: "Strategy", hat: STRATEGY_HAT, awaiting: "quote_redo_reason" }),
    undefined,
    "Finance's awaiting replies are unreachable under the sending Unit",
  );

  const state = strategyState();
  await adoptHandoffOwnership(fakeEnv(), state, "Finance");

  assert.strictEqual(typeof findCallbackHandler("quote", financeHat), "function", "Redo/Approve quote buttons now reach Finance's handler");
  assert.strictEqual(
    resolveAwaitingHandler({ unit: state.unit!, hat: state.hat!, awaiting: "quote_redo_reason" }),
    finance.handleQuoteRedoReason,
    "Finance's awaiting reply resolves to the exact handler the old switch case called",
  );
  assert.strictEqual(findCallbackHandler("sprop", financeHat), undefined, "a stale Strategy button stays unreachable");
  assert.strictEqual(
    resolveAwaitingHandler({ unit: "Finance", hat: FINANCE_HAT, awaiting: "strategy_feedback" }),
    undefined,
    "a stale Strategy awaiting reply stays unreachable",
  );
});

test("stale buttons are refused by prefix ownership, and infrastructure/unknown prefixes are not claimed by any Unit", () => {
  // A prefix owned by ANOTHER Unit is what handleCallback reports as stale
  // ("this button belongs to X, this work now runs as Y") instead of doing
  // nothing -- so ownership lookup must find it from the receiving side.
  assert.deepStrictEqual(findCallbackPrefixOwner("sprop"), { unit: "Strategy", hat: STRATEGY_HAT }, "sprop is Strategy's");
  assert.deepStrictEqual(findCallbackPrefixOwner("strategyhandoff"), { unit: "Strategy", hat: STRATEGY_HAT });
  assert.deepStrictEqual(findCallbackPrefixOwner("quote"), { unit: "Finance", hat: FINANCE_HAT }, "quote is Finance's");
  assert.deepStrictEqual(findCallbackPrefixOwner("salesprop"), { unit: "Sales", hat: SALES_HAT });

  // Infrastructure prefixes stay hardcoded in handleCallback and belong to
  // no Unit, so they must not be reported as a stale Unit button.
  assert.strictEqual(findCallbackPrefixOwner("googleaccount"), undefined, "Google OAuth is infrastructure, not a Unit decision");
  assert.strictEqual(findCallbackPrefixOwner("googlefolder"), undefined);
  assert.strictEqual(findCallbackPrefixOwner("googleaction"), undefined);
  assert.strictEqual(findCallbackPrefixOwner("switch"), undefined, "infrastructure routing callbacks belong to no Unit");
  assert.strictEqual(findCallbackPrefixOwner("nonsense-prefix"), undefined, "an unknown prefix keeps today's silent no-op");
});

test("a transfer clears every staged-interaction field and deliberately retains session infrastructure", async (t) => {
  mockNotion(t, { "handoff-finance": handoffPage("handoff-finance", "Finance", FINANCE_HAT) });
  const state = strategyState();
  // Seed every field on the list with a sentinel, whatever its real type,
  // so this test proves the clearing itself rather than one fixture's state.
  const read = (field: string): unknown => field.split(".").reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], state);
  for (const field of STAGED_INTERACTION_FIELDS) {
    const [head, tail] = field.split(".");
    const value = field === "workStatusMessageId" ? 1 : { sentinel: field };
    if (tail === undefined) (state as unknown as Record<string, unknown>)[head] = value;
    else ((state as unknown as Record<string, Record<string, unknown>>)[head] ??= {})[tail] = value;
  }
  // Evidence the chain carries forward lives in the same Marketing slice and must survive.
  (state as unknown as Record<string, Record<string, unknown>>).marketing.taskText = "carried-forward task";
  (state as unknown as Record<string, unknown>).pendingGoogleAction = { sentinel: "google" };

  await adoptHandoffOwnership(fakeEnv(), state, "Finance");

  for (const field of STAGED_INTERACTION_FIELDS) {
    assert.strictEqual(read(field), undefined, `${field} must not travel from the sending Unit to the receiving one`);
  }
  assert.strictEqual(read("marketing.taskText"), "carried-forward task", "clearing a staged field inside a Unit's slice leaves the rest of the slice alone");
  assert.deepStrictEqual(
    (state as unknown as Record<string, unknown>).pendingGoogleAction,
    { sentinel: "google" },
    "pendingGoogleAction is session infrastructure (OAuth), deliberately retained",
  );
});

/**
 * A Handoff page carrying the fields adoption and claim resolution read:
 * To Unit, To Hat, and Status -- plus From Unit / From Hat / Type for Sales.
 */
function pickupHandoffPage(
  id: string,
  toUnit: string,
  toHat: string,
  status = "Pending",
  fromUnit?: string,
  fromHat?: string,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    "To Unit": { select: { name: toUnit } },
    "To Hat": { rich_text: [{ plain_text: toHat }] },
    Status: { select: { name: status } },
  };
  if (fromUnit) properties["From Unit"] = { select: { name: fromUnit } };
  if (fromHat) properties["From Hat"] = { rich_text: [{ plain_text: fromHat }] };
  if (fromUnit || fromHat) properties.Type = { rich_text: [{ plain_text: "Work" }] };
  return {
    id,
    url: `https://notion.so/${id}`,
    parent: { type: "data_source_id", data_source_id: "handoffs-ds" },
    properties,
  };
}

/**
 * fetch mock for the real-handler refusal tests: serves Notion pages and
 * Activity writes, and accepts Telegram sends (which refusal paths may
 * trigger) without throwing.
 */
function mockNotionAndTelegram(t: any, pages: Record<string, unknown>): NotionCall[] {
  const originalFetch = globalThis.fetch;
  const calls: NotionCall[] = [];
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? "GET").toUpperCase();
    calls.push({ method, url });
    if (url.includes("api.telegram.org")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (url.includes("api.notion.com")) {
      if (method === "GET" && url.includes("/v1/pages/")) {
        const id = url.split("/v1/pages/")[1].split("?")[0];
        const page = pages[id];
        if (!page) return new Response(JSON.stringify({ message: "Could not find page." }), { status: 404 });
        return new Response(JSON.stringify(page), { status: 200 });
      }
      if (method === "POST" && url.replace(/\/+$/, "").endsWith("/v1/pages")) {
        return new Response(JSON.stringify({ id: "activity-page", url: "https://notion.so/activity-page", properties: {} }), { status: 200 });
      }
    }
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return calls;
}

function emptySkills(): ResolvedActionSkillSet {
  return [] as unknown as ResolvedActionSkillSet;
}

function pickupBaseState(overrides: Partial<WorkState> = {}): WorkState {
  return {
    workId: "work-pickup",
    chatId: 9999,
    threadId: 100,
    unit: "Strategy",
    hat: STRATEGY_HAT,
    actionName: "diagnose",
    stage: "in_progress",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    handoffId: "handoff-pickup",
    awaiting: "strategy_feedback",
    pendingActionSummary: {
      label: "Strategy proposal",
      message: "Approve this proposal?",
      buttons: [[{ text: "Approve", callback_data: "sprop:work-pickup:1.a" }]],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    strategy: {
      pendingApproval: {
        kind: "strategy_intervention",
        strategyWorkSessionId: "work-pickup",
        proposalId: "prop-1",
        proposalVersion: 1,
        decisionOptions: ["approve", "refine", "reject"],
      },
    },
    ...overrides,
  };
}

test("Handoff pickup commit boundary: Strategy's pending-proposal preflight refusal does not commit ownership", async (t) => {
  mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Strategy", STRATEGY_HAT) });
  const state = pickupBaseState({ strategy: { ...pickupBaseState().strategy, approvalState: "AWAITING_INTERVENTION_APPROVAL" } });
  const before = clone(state);
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Strategy", (s) => strategyHandlePickup(fakeEnv(), s, emptySkills()));

  assert.strictEqual(result, state, "a refused pickup returns the original WorkState, not the staged candidate");
  assert.deepStrictEqual(state, before, "the original WorkState is untouched by a refused pickup");
  assert.strictEqual(state.unit, "Strategy", "ownership is not adopted on refusal");
  assert.strictEqual(state.awaiting, "strategy_feedback", "staged interactions are not cleared on refusal");
  assert.strictEqual(state.pendingActionSummary?.label, "Strategy proposal", "staged interactions are not cleared on refusal");
});

test("Handoff pickup commit boundary: Strategy's live claim refusal does not commit ownership", async (t) => {
  mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Strategy", STRATEGY_HAT, "Held") });
  const state = pickupBaseState();
  const before = clone(state);
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Strategy", (s) => strategyHandlePickup(fakeEnv(), s, emptySkills()));

  assert.strictEqual(result, state, "a refused pickup returns the original WorkState");
  assert.deepStrictEqual(state, before, "the original WorkState is untouched by a refused pickup");
  assert.strictEqual(state.unit, "Strategy", "ownership is not adopted when the claim is refused");
  assert.strictEqual(state.awaiting, "strategy_feedback", "staged interactions are not cleared on refusal");
});

test("Handoff pickup commit boundary: Finance's live claim refusal does not commit ownership", async (t) => {
  mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT, "Held") });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", (s) => finance.handlePickup(fakeEnv(), s, emptySkills()));

  assert.strictEqual(result, state, "a refused pickup returns the original WorkState");
  assert.deepStrictEqual(state, before, "the original WorkState is untouched by a refused pickup");
  assert.strictEqual(state.unit, "Strategy", "ownership is not adopted when the claim is refused");
  assert.strictEqual(state.awaiting, "strategy_feedback", "staged interactions are not cleared on refusal");
});

test("Handoff pickup commit boundary: Marketing's empty-task refusal does not commit ownership", async (t) => {
  mockNotionAndTelegram(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Marketing", "Marketing Strategist") });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Marketing", (s) => marketingHandleHandoffPickup(fakeEnv(), s, emptySkills()));

  assert.strictEqual(result, state, "a refused pickup returns the original WorkState");
  assert.deepStrictEqual(state, before, "the original WorkState is untouched by a refused pickup");
  assert.strictEqual(state.unit, "Strategy", "ownership is not adopted on refusal");
  assert.strictEqual(state.awaiting, "strategy_feedback", "staged interactions are not cleared on refusal");
});

test("Handoff pickup commit boundary: Sales' pre-claim validation refusal does not commit ownership", async (t) => {
  mockNotionAndTelegram(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Sales", "Sales Executive", "Pending", "Strategy", STRATEGY_HAT) });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Sales", (s) => salesHandleProposalHandoffPickup(fakeEnv(), s, emptySkills()));

  assert.strictEqual(result, state, "a refused pickup returns the original WorkState");
  assert.deepStrictEqual(state, before, "the original WorkState is untouched by a refused pickup");
  assert.strictEqual(state.unit, "Strategy", "ownership is not adopted on pre-claim refusal");
  assert.strictEqual(state.awaiting, "strategy_feedback", "staged interactions are not cleared on refusal");
});

test("Handoff pickup commit boundary: a successful claimed pickup commits destination ownership and clears staged interactions exactly once", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  let handlerRan = 0;
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (candidate) => {
    handlerRan++;
    candidate.stage = "picked_up";
    return { outcome: "claimed", state: candidate };
  });

  assert.strictEqual(handlerRan, 1, "the handler must run exactly once against the staged candidate");
  assert.strictEqual(result.unit, "Finance", "destination ownership is committed on claim");
  assert.strictEqual(result.hat, FINANCE_HAT, "the destination Hat is committed");
  assert.strictEqual(result.actionName, "price", "the resolved pickup Action is committed");
  assert.strictEqual(result.awaiting, undefined, "staged interactions are cleared on claim");
  assert.strictEqual(result.pendingActionSummary, undefined, "staged interactions are cleared on claim");
  assert.strictEqual(result.stage, "picked_up", "the handler's resulting state is what is committed");
  assert.deepStrictEqual(state, before, "the original WorkState is preserved; only the candidate is committed");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1, "the transfer Activity entry is written exactly once, after the successful claim");
});

test("Handoff pickup commit boundary: a same-destination pickup remains a no-op and writes no transfer entry", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  const state: WorkState = {
    workId: "work-external",
    chatId: 9999,
    unit: "Finance",
    hat: FINANCE_HAT,
    actionName: "price",
    stage: "in_progress",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    handoffId: "handoff-pickup",
    awaiting: "value_context_more",
    pendingActionSummary: {
      label: "Quote",
      message: "Approve quote?",
      buttons: [[{ text: "Approve", callback_data: "quote:work-external:approve" }]],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  };
  const before = clone(state);
  let handlerRan = 0;
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (candidate) => {
    handlerRan++;
    return { outcome: "claimed", state: candidate };
  });

  assert.strictEqual(handlerRan, 1, "the handler must still run");
  assert.deepStrictEqual(result, state, "a same-destination adoption returns state with identical content");
  assert.deepStrictEqual(state, before, "an already-correct Work keeps its staged interactions -- adoption never clears them");
  assert.strictEqual(state.awaiting, "value_context_more", "an already-correct Work keeps its own awaiting state");
  assert.ok(state.pendingActionSummary, "an already-correct Work keeps its own staged approval");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "no transfer means nothing to log -- no Activity write for a no-op");
});

test("Handoff pickup commit boundary: nested candidate mutations on refusal cannot leak into the original WorkState", async (t) => {
  mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (candidate) => {
    const c = candidate as unknown as Record<string, unknown>;
    c.strategy = { ...(c.strategy as Record<string, unknown>), pendingApproval: { ...((c.strategy as Record<string, unknown>).pendingApproval as Record<string, unknown>), proposalVersion: 777 } };
    c.nestedLeak = { deep: "must-not-leak" };
    return { outcome: "refused", state: candidate };
  });

  assert.strictEqual(result, state, "refusal returns the original WorkState");
  assert.deepStrictEqual(state, before, "nested mutations on the candidate do not leak into the original");
  assert.strictEqual((state as unknown as Record<string, unknown>).nestedLeak, undefined, "a field added only to the candidate is not present on the original");
  assert.strictEqual(state.strategy?.pendingApproval?.proposalVersion, 1, "a nested mutation on the candidate does not leak into the original");
});

test("Handoff pickup commit boundary: a post-claim Held/Blocked outcome is still reported as claimed and commits ownership", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  const heldState = { ...state, unit: "Finance" as Unit, hat: FINANCE_HAT, actionName: "price", stage: "handoff_held", awaiting: "value_context_more" } as WorkState;
  let handlerRan = 0;
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async () => {
    handlerRan++;
    return { outcome: "claimed", state: heldState };
  });

  assert.strictEqual(handlerRan, 1, "the handler runs exactly once");
  assert.strictEqual(result.stage, "handoff_held", "the Held outcome is the committed state");
  assert.strictEqual(result.unit, "Finance", "destination ownership is committed even though the outcome is Held");
  assert.strictEqual(result.awaiting, "value_context_more", "the Held state's staged interaction is the committed one");
  assert.deepStrictEqual(state, before, "the original WorkState is preserved; only the candidate is committed");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1, "the transfer Activity entry is written once after the successful claim");
});

test("Handoff pickup commit boundary: a thrown pre-claim handler produces no transfer Activity entry and no committed candidate ownership", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);

  await assert.rejects(
    () =>
      runWithAdoptedOwnership(fakeEnv(), state, "Finance", async () => {
        throw new Error("handler blew up before claiming");
      }),
    /handler blew up before claiming/,
    "a thrown handler propagates instead of committing",
  );

  assert.deepStrictEqual(state, before, "a thrown handler commits nothing -- the original WorkState is preserved");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "no transfer Activity entry is written when the handler throws");
});

// --- Skill-resolution refusal: an explicit refused PickupResult --------------

test("Handoff pickup skill-resolution refusal: an unverifiable required Skill never invokes the pickup handler and commits nothing", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  let handlerRan = 0;

  // The production Skill boundary refusing exactly as production refuses: the
  // recorded Action declares a Skill the Registry cannot resolve, so
  // runWithRecordedActionSkills reports `refused` and never invokes the run.
  const ghostHat = {
    actions: [{ name: "price", skill_requirements: [{ skill_id: "ghost_skill" as SkillId }] }],
  } as unknown as Pick<HatManifest, "actions">;
  const skillRun = await runWithRecordedActionSkills(ghostHat, "price", async () => {
    handlerRan++;
    return { outcome: "claimed", state } as PickupResult;
  });

  // The production mapping at the pickup call site: the wrapper's refusal
  // fallback is the state object it was given, which pickupResultFromSkillRun
  // turns into an explicit refusal -- never into a claim.
  let mapped: PickupResult | undefined;
  let staged: WorkState | undefined;
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (adopted) => {
    staged = adopted;
    const raw = skillRun.kind === "refused" ? adopted : skillRun.result;
    mapped = pickupResultFromSkillRun(raw, adopted);
    return mapped;
  });

  assert.strictEqual(skillRun.kind, "refused", "an unverifiable required Skill must refuse the run");
  assert.strictEqual(handlerRan, 0, "the pickup handler is never invoked when Skill resolution fails");
  assert.strictEqual(mapped?.outcome, "refused", "the result is explicitly refused -- a bare WorkState must never stand in for one");
  assert.strictEqual(mapped?.state, staged, "the refusal carries the state it was given");
  assert.strictEqual(result, state, "a skill-resolution refusal returns the original WorkState");
  assert.deepStrictEqual(state, before, "the original WorkState is untouched by the refusal");
  assert.strictEqual(state.unit, "Strategy", "no destination ownership is committed");
  assert.strictEqual(state.awaiting, "strategy_feedback", "the sending Unit's staged interaction is not cleared");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "no ownership-transfer Activity entry is written");

  // The wiring and the preserved user-facing refusal live in WorkSession
  // (src/session.ts cannot be imported under the node test runner), so they
  // are pinned on its source: the exact existing notification, the mapping at
  // the ONE pickup call site, and the three non-pickup callers left on their
  // WorkState fallback.
  const fs = await import("node:fs");
  const session = fs.readFileSync(new URL("./session.ts", import.meta.url), "utf8");
  assert.ok(
    session.includes('"A Skill this action requires could not be verified -- nothing was run."'),
    "the existing Skill-refusal notification is preserved verbatim",
  );
  assert.match(
    session,
    /pickupResultFromSkillRun\(\s*await this\.runUnderRecordedSkills\(/,
    "the pickup call site maps the wrapper's refusal fallback to an explicit PickupResult",
  );
  assert.strictEqual(session.split("pickupResultFromSkillRun(").length - 1, 1, "only the pickup call site maps a result -- no second mechanism");
  assert.strictEqual(
    session.split("this.runUnderRecordedSkills(").length - 1,
    4,
    "the one shared wrapper still serves the three non-pickup callers and the pickup",
  );
});

test("Handoff pickup skill-resolution refusal: an invalid pickup result cannot write a transfer Activity entry or commit candidate state", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });

  const invalidResults: unknown[] = [
    { outcome: "banana" },
    { outcome: "claimed" },
    { outcome: "refused" },
    { outcome: "claimed", state: "not-a-workstate" },
    "claimed",
    null,
    undefined,
  ];

  for (const invalid of invalidResults) {
    const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
    const before = clone(state);
    await assert.rejects(
      () => runWithAdoptedOwnership(fakeEnv(), state, "Finance", async () => invalid as PickupResult),
      /invalid PickupResult/,
      `a result of ${JSON.stringify(invalid) ?? String(invalid)} must be rejected rather than read as a claim`,
    );
    assert.deepStrictEqual(state, before, "the original WorkState is neither mutated nor committed");
    assert.strictEqual(state.unit, "Strategy", "no destination ownership may be committed from an invalid result");
    assert.strictEqual(state.awaiting, "strategy_feedback", "the sending Unit's staged interaction survives an invalid result");
  }

  assert.equal(
    calls.filter((c) => c.method === "POST").length,
    0,
    "no ownership-transfer Activity entry is ever written for an invalid result",
  );
});

// --- Malformed WorkState: shape and identity validation ---------------------

/**
 * Runs one malformed result through the production boundary and asserts the
 * full fail-closed contract: validation rejects it, no transfer Activity is
 * written, the original ownership and staged interactions are unchanged, and
 * no candidate state is ever returned for persistence (the call throws).
 */
async function assertMalformedWorkStateCommitsNothing(calls: NotionCall[], result: unknown, label: string): Promise<void> {
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  await assert.rejects(
    () => runWithAdoptedOwnership(fakeEnv(), state, "Finance", async () => result as PickupResult),
    /invalid PickupResult/,
    `${label}: validation must reject the result before anything is written or committed`,
  );
  assert.deepStrictEqual(state, before, `${label}: the original WorkState (ownership + staged interactions) is unchanged`);
  assert.strictEqual(state.unit, "Strategy", `${label}: no destination ownership is committed`);
  assert.strictEqual(state.hat, STRATEGY_HAT, `${label}: no destination Hat is committed`);
  assert.strictEqual(state.awaiting, "strategy_feedback", `${label}: the sender's staged interaction is not cleared`);
  assert.ok(state.pendingActionSummary, `${label}: the sender's staged approval survives`);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, `${label}: no transfer Activity entry is written`);
}

test("Handoff pickup malformed WorkState: an empty result object is rejected and commits nothing", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  await assertMalformedWorkStateCommitsNothing(calls, {}, "empty result object");
});

test("Handoff pickup malformed WorkState: a result whose WorkState has no workId is rejected and commits nothing", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  await assertMalformedWorkStateCommitsNothing(
    calls,
    { outcome: "claimed", state: { chatId: 9999, stage: "in_progress" } },
    "WorkState without a workId",
  );
});

test("Handoff pickup malformed WorkState: a result whose WorkState has no chatId is rejected and commits nothing", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  await assertMalformedWorkStateCommitsNothing(
    calls,
    { outcome: "claimed", state: { workId: "work-pickup", stage: "in_progress" } },
    "WorkState without a chatId",
  );
});

test("Handoff pickup malformed WorkState: a result whose WorkState has no stage is rejected and commits nothing", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  await assertMalformedWorkStateCommitsNothing(
    calls,
    { outcome: "claimed", state: { workId: "work-pickup", chatId: 9999 } },
    "WorkState without a stage",
  );
});

test("Handoff pickup malformed WorkState: a result carrying a different Work identity is rejected and commits nothing", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  // The identity check binds BOTH outcomes: a claimed or a refused result
  // may only ever carry the Work this pickup is processing.
  await assertMalformedWorkStateCommitsNothing(
    calls,
    { outcome: "claimed", state: { workId: "work-someone-elses", chatId: 9999, stage: "in_progress" } },
    "claimed result for a different Work",
  );
  await assertMalformedWorkStateCommitsNothing(
    calls,
    { outcome: "refused", state: { workId: "work-someone-elses", chatId: 9999, stage: "in_progress" } },
    "refused result for a different Work",
  );
});

test("Handoff pickup malformed WorkState: a valid claimed result still commits normally", async (t) => {
  const calls = mockNotion(t, { "handoff-pickup": pickupHandoffPage("handoff-pickup", "Finance", FINANCE_HAT) });
  const state = pickupBaseState({ unit: "Strategy", hat: STRATEGY_HAT, actionName: "diagnose" });
  const before = clone(state);
  const result = await runWithAdoptedOwnership(fakeEnv(), state, "Finance", async (candidate) => ({ outcome: "claimed", state: candidate }));

  assert.strictEqual(result.unit, "Finance", "destination ownership is committed as before");
  assert.strictEqual(result.workId, "work-pickup", "the Work identity is preserved through the commit");
  assert.strictEqual(result.chatId, 9999, "session infrastructure is preserved");
  assert.strictEqual(result.stage, "in_progress", "the lifecycle stage is preserved");
  assert.deepStrictEqual(state, before, "the original WorkState is untouched; only the candidate is committed");
  assert.equal(calls.filter((c) => c.method === "POST").length, 1, "the transfer Activity entry is written exactly once");
});
