import test from "node:test";
import { NO_ACTION_SKILLS } from "../../platform/skillRegistry";
import assert from "node:assert/strict";
import {
  handlePickup,
  handleQuoteApproval,
  handleDirectRequest,
  handleDirectRequestClarification,
  handleDirectRequestContext,
  handleValueContextClarification,
  validateFinanceJudgement,
} from "./valueBasedPricingAssessor";
import { FINANCE_JUDGMENT_START, FINANCE_JUDGMENT_END } from "../../handoffContracts/financeJudgment";
import { STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END } from "../../handoffContracts/strategyBoundary";
import { extractLabeledBlock } from "../../labeledBlock";
import {
  serializeCommercialValueEvidenceBlock,
  COMMERCIAL_VALUE_EVIDENCE_START,
  COMMERCIAL_VALUE_EVIDENCE_END,
} from "../../handoffContracts/commercialValueEvidence";
// The Finance -> Sales quote contract is only meaningful END TO END: Finance
// writes the labeled block, Sales parses it. Importing Sales's real parser here
// is what stops the two halves drifting apart -- see the "writer-to-parser
// contract" test below. (The production dependency already runs the same way:
// tokenSafeProposal.ts imports these markers FROM this module.)
import { parseFinanceJudgmentBlock } from "../sales/tokenSafeProposal";
import { installSatisfiedResultReview } from "../../testSupport/satisfiedResultReview";
import { declaredResultContract } from "../../testSupport/declaredResultContract";
import { financeManifest } from "./financeManifest";
import type { WorkState, Env } from "../../types";

/**
 * A minimal Strategy boundary block -- handleQuoteApproval only locates and
 * carries this block forward verbatim (see extractLabeledBlock); it never
 * parses or validates its JSON, so a minimal stand-in is enough here. Real
 * completeness validation of the Strategy boundary representation is
 * Sales's own responsibility, tested in tokenSafeProposal.test.ts.
 */
const FAKE_STRATEGY_BOUNDARY_BLOCK = `${STRATEGY_BOUNDARY_START}\n{"proposalId":"strategy-prop-1","proposalVersion":1}\n${STRATEGY_BOUNDARY_END}`;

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
    CALL_NOTES_DATA_SOURCE_ID: "call-notes-ds",
    TELEGRAM_BOT_TOKEN: "test-token",
    MARTIN_TELEGRAM_USER_ID: "9999",
    NOTION_TOKEN: "test-notion-token",
    TELEGRAM_GROUP_CHAT_ID: "-1004435157576",
    WORKSPACE_TOPIC_ID: "100",
    OPERATIONS_TOPIC_ID: "14",
  };
}

function fakeState(overrides: Partial<WorkState> = {}): WorkState {
  return {
    workId: "work_fin_1",
    chatId: 1,
    unit: "Finance",
    hat: "Value-Based Pricing Assessor",
    actionName: "price",
    stage: "awaiting_pickup",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    handoffId: "handoff-1",
    ...overrides,
  };
}

/** Builds a fake env.AI.run returning the given judgement JSON verbatim. */
function fakeAi(judgementJson: unknown): Ai {
  return {
    run: async () => ({ response: JSON.stringify(judgementJson) }),
  } as any;
}

interface FetchLog {
  handoffPatchBodies: any[];
  sentTexts: string[];
  handoffCreateBody: any;
  getCallCount: number;
}

function mockFetch(
  t: any,
  opts: {
    verifiedFacts?: string;
    entityToken?: string;
    matterToken?: string;
    initialStatus?: string;
    requiredNextAction?: string;
  } = {},
): FetchLog {
  const originalFetch = globalThis.fetch;
  const log: FetchLog = { handoffPatchBodies: [], sentTexts: [], handoffCreateBody: null, getCallCount: 0 };
  const verifiedFacts = opts.verifiedFacts ?? `${FAKE_STRATEGY_BOUNDARY_BLOCK}\n\nProposed intervention: Diagnostic. Value context: GHS 8M-12M opportunity.`;
  const entityToken = opts.entityToken ?? "E-47";
  const matterToken = opts.matterToken ?? "M-12";
  const entityMatch = entityToken.match(/^([A-Z]{1,6})-(\d{1,6})$/);
  const matterMatch = matterToken.match(/^([A-Z]{1,6})-(\d{1,6})$/);
  const requiredNextAction = opts.requiredNextAction ?? "";

  globalThis.fetch = (async (url: string, init?: any) => {
    const urlStr = String(url);
    const method = init?.method ?? "GET";

    if (urlStr.includes("api.telegram.org")) {
      const body = JSON.parse(init.body);
      log.sentTexts.push(body.text ?? "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (urlStr.endsWith("/pages/handoff-1") && method === "GET") {
      log.getCallCount += 1;
      return new Response(
        JSON.stringify({
          id: "handoff-1",
          url: "https://notion.so/handoff-1",
          parent: { type: "data_source_id", data_source_id: "handoffs-ds" },
          properties: {
            Status: { select: { name: opts.initialStatus ?? "Pending" } },
            "Verified Facts & Sources": { rich_text: [{ plain_text: verifiedFacts }] },
            "Required Next Action": { rich_text: [{ plain_text: requiredNextAction }] },
            "From Unit": { select: { name: "Strategy" } },
            "To Unit": { select: { name: "Finance" } },
            // Identity travels ONLY as the opaque pair inside Sources. The
            // retired Entity_Token/Matter_Token Handoff properties are
            // written by no fixture and read by no code path.
            Sources: {
              rich_text: [
                ...(entityToken
                  ? [{ type: "text", text: { content: "token:entity:" + entityToken, link: null }, plain_text: "token:entity:" + entityToken, href: null }]
                  : []),
                ...(matterToken
                  ? [{ type: "text", text: { content: "token:matter:" + matterToken, link: null }, plain_text: "token:matter:" + matterToken, href: null }]
                  : []),
              ],
            },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/handoff-1") && method === "PATCH") {
      log.handoffPatchBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "handoff-1", url: "https://notion.so/handoff-1", parent: { type: "data_source_id", data_source_id: "handoffs-ds" }, properties: {} }), { status: 200 });
    }
    // The ONE authorized identity resolution: the Matter token's unique-id
    // query, the Matter page's Entity relation, then the Entity page. The
    // mock serves exactly the records this fixture's tokens name.
    if (urlStr.endsWith("/data_sources/matters-ds/query") && method === "POST") {
      if (!matterMatch) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "matter-page-1",
              url: "https://notion.so/matter-page-1",
              parent: { type: "data_source_id", data_source_id: "matters-ds" },
              properties: {
                Matter_ID: { unique_id: { prefix: matterMatch[1], number: Number(matterMatch[2]) } },
                Entity: { relation: [{ id: "entity-page-1" }] },
                Status: { select: { name: "Commercial Development" } },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/entity-page-1") && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "entity-page-1",
          url: "https://notion.so/entity-page-1",
          parent: { type: "data_source_id", data_source_id: "entity-ds" },
          properties: {
            Entity_ID: entityMatch ? { unique_id: { prefix: entityMatch[1], number: Number(entityMatch[2]) } } : { unique_id: { prefix: "", number: 0 } },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/matter-page-1") && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "matter-page-1",
          url: "https://notion.so/matter-page-1",
          parent: { type: "data_source_id", data_source_id: "matters-ds" },
          properties: {
            Matter_ID: matterMatch ? { unique_id: { prefix: matterMatch[1], number: Number(matterMatch[2]) } } : { unique_id: { prefix: "", number: 0 } },
            Entity: { relation: [{ id: "entity-page-1" }] },
            Status: { select: { name: "Commercial Development" } },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.includes("/blocks/") && urlStr.includes("/children") && method === "GET") {
      return new Response(
        JSON.stringify({ results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Governance content." }] } }] }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages") && method === "POST") {
      const body = JSON.parse(init.body);
      if (body.parent?.data_source_id === "handoffs-ds") {
        log.handoffCreateBody = body;
        return new Response(JSON.stringify({ id: "handoff-new", url: "https://notion.so/handoff-new", parent: { type: "data_source_id", data_source_id: "handoffs-ds" }, properties: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "log-page", url: "https://notion.so/log-page", parent: { type: "data_source_id", data_source_id: "activity-log-ds" }, properties: {} }), { status: 200 });
    }
    if (method === "GET" && /\/pages\/[0-9a-f-]{32,36}$/i.test(new URL(urlStr).pathname)) {
      // A standalone governance page (Hat Definition, Universal Role
      // Contract): its parent is a page, not a data source, which is
      // precisely how it resolves to "no governed target".
      return new Response(
        JSON.stringify({
          id: urlStr.split("/").pop(),
          url: urlStr,
          parent: { type: "page", page_id: "governance-root" },
          properties: {},
        }),
        { status: 200 },
      );
    }

    throw new Error(`Unexpected fetch in test: ${method} ${urlStr}`);
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  return log;
}

function lastHandoffPatch(log: FetchLog): any {
  return log.handoffPatchBodies[log.handoffPatchBodies.length - 1];
}

function openQuestionsText(patch: any): string {
  return patch?.properties?.["Open Questions"]?.rich_text?.[0]?.text?.content ?? "";
}

const SUFFICIENT_JUDGEMENT = {
  sufficient: true,
  evidence_quality_assessment: "Client-estimated range with stated uncertainty.",
  value_at_stake: {
    low: 8000000,
    high: 12000000,
    currency: "GHS",
    period: "annual",
    evidence_type: "client_estimated",
    source: "Client-stated on call",
  },
  intervention_assessment: "Diagnostic engagement to identify positioning gaps ahead of a downstream intervention decision.",
  delivery_floor_rationale: "No independently-tracked delivery-cost data is available in the supplied context.",
  market_modifiers_applied: "None applied.",
  price: 15000,
  currency: "USD",
  rationale: "Priced against the estimated GHS 8M-12M opportunity exposure and the diagnostic's defined scope.",
};

test("K. Finance Hold -- AI itself reports insufficient evidence", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ sufficient: false, reason_if_insufficient: "Value exists only as an unsupported assumption." });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held");
  const patch = lastHandoffPatch(log);
  assert.strictEqual(patch.properties.Status.select.name, "Held");
  assert.match(openQuestionsText(patch), /assumption/i);
});

test("Hold reason identifies the specific missing evidence, not a generic message", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ sufficient: false, reason_if_insufficient: "Value-at-stake has no applicable time period." });
  const state = fakeState();

  await handlePickup(env, state, NO_ACTION_SKILLS);

  const patch = lastHandoffPatch(log);
  assert.match(openQuestionsText(patch), /time period/i);
});

test("Telegram hold message states the actual specific reason -- not a hardcoded budget/WTP message regardless of cause", async (t) => {
  // Regression test for a live incident: the Telegram-facing message was
  // hardcoded to always claim a budget/WTP figure was the problem, even
  // when the real (correctly recorded, in Notion) reason was something
  // else entirely -- e.g. an unclassified evidence_type on otherwise
  // complete business-impact evidence. Martin saw the same generic text
  // on every hold and reasonably concluded Finance wasn't reading the
  // Handoff at all.
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({
    sufficient: true,
    value_at_stake: { low: 8000000, high: 12000000, currency: "GHS", period: "annual", evidence_type: "not_a_real_type", source: "Client-stated" },
    intervention_assessment: "Website redesign and content creation.",
    price: 300000,
    currency: "GHS",
    rationale: "Priced against the documented opportunity.",
  });
  const state = fakeState();

  await handlePickup(env, state, NO_ACTION_SKILLS);

  assert.ok(
    log.sentTexts.some((t) => /evidence type/i.test(t) && /directly_measured|client_estimated|derived|assumption/i.test(t)),
    "the Telegram message must state the actual specific hold reason",
  );
  assert.ok(
    !log.sentTexts.some((t) => /isn't enough to work out a value-based price/i.test(t)),
    "must not send the old hardcoded generic-cause message when the real reason is something else",
  );
});

test("Required Next Action content is folded into the pricing judgment context, not silently ignored", async (t) => {
  // Mirrors strategyAnalyst.ts's equivalent regression test -- same live
  // incident pattern, confirmed for Finance's own context reconstruction.
  mockFetch(t, { requiredNextAction: "The evidence is client-estimated (management estimate from the CEO and BDM) -- classify evidence_type as client_estimated." });
  const env = fakeEnv();
  let capturedUserPrompt = "";
  env.AI = {
    run: async (_model: any, opts: any) => {
      capturedUserPrompt = String(opts?.messages?.[1]?.content ?? "");
      return { response: JSON.stringify(SUFFICIENT_JUDGEMENT) };
    },
  } as any;
  const state = fakeState();

  await handlePickup(env, state, NO_ACTION_SKILLS);

  assert.match(capturedUserPrompt, /classify evidence_type as client_estimated/, "guidance written into Required Next Action must reach the pricing judgment input");
});

test("L. Finance pricing -- sufficient evidence produces a quote and rationale without budget/WTP as the basis", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "awaiting_quote_approval");
  assert.ok(result.finance?.quote, "a quote must be attached to state");
  assert.strictEqual(result.finance!.quote!.price, 15000);
  assert.ok(result.finance!.quote!.rationale.length > 0);
  assert.ok(!/budget|willingness[\s-]?to[\s-]?pay/i.test(result.finance!.quote!.rationale));
});

test("M. PPP protection -- rationale invoking a PPP multiplier is deterministically blocked despite sufficient: true", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({
    ...SUFFICIENT_JUDGEMENT,
    rationale: "Applied a PPP multiplier to adjust the international benchmark price for the local market.",
  });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held", "a PPP-based rationale must never produce a quote, regardless of sufficient: true");
  const patch = lastHandoffPatch(log);
  assert.strictEqual(patch.properties.Status.select.name, "Held");
  assert.match(openQuestionsText(patch), /purchasing power parity|ppp/i);
});

test("N. Universal-percentage protection -- a fixed percentage-of-value rationale is deterministically blocked", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({
    ...SUFFICIENT_JUDGEMENT,
    rationale: "Priced at 15% of the value at stake, per standard practice.",
  });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held");
  const patch = lastHandoffPatch(log);
  assert.match(openQuestionsText(patch), /percentage/i);
});

test("O. Currency-conversion protection -- currency conversion presented as pricing authority is deterministically blocked", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({
    ...SUFFICIENT_JUDGEMENT,
    rationale: "Converted the currency to set the price using today's exchange rate as the pricing basis.",
  });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held");
  const patch = lastHandoffPatch(log);
  assert.match(openQuestionsText(patch), /currency conversion/i);
});

test("Budget/WTP-as-basis protection -- a rationale that admits using budget as the price is deterministically blocked", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({
    ...SUFFICIENT_JUDGEMENT,
    rationale: "Used the client's disclosed budget as the price since it fell within a reasonable range.",
  });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held");
  const patch = lastHandoffPatch(log);
  assert.match(openQuestionsText(patch), /budget/i);
});

test("P. Diagnosis-first pricing -- a defined diagnostic can be priced without a predetermined downstream intervention", async (t) => {
  mockFetch(t, { verifiedFacts: "Proposed intervention: Diagnostic positioning review (no downstream intervention selected yet). Value context: GHS 8M-12M opportunity, client-estimated." });
  const env = fakeEnv();
  env.AI = fakeAi({
    ...SUFFICIENT_JUDGEMENT,
    intervention_assessment: "Diagnostic positioning review: commercial question is why larger-account conversion lags; expected output is a diagnostic report with recommended next steps. No downstream intervention has been selected, and none is required to price this diagnostic.",
  });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "awaiting_quote_approval", "a diagnostic-only engagement must be priceable without a chosen downstream intervention");
  assert.ok(result.finance?.quote);
});

test("Deterministic validation overrides sufficient: true when value-at-stake is assumption-only", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({
    ...SUFFICIENT_JUDGEMENT,
    value_at_stake: { ...SUFFICIENT_JUDGEMENT.value_at_stake, evidence_type: "assumption" },
  });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held", "the AI must not be able to force a quote through sufficient: true when its own value-at-stake is assumption-only");
  const patch = lastHandoffPatch(log);
  assert.match(openQuestionsText(patch), /assumption/i);
});

test("Deterministic validation overrides sufficient: true when no positive price is present", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ ...SUFFICIENT_JUDGEMENT, price: -5 });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held");
});

// ============================================================================
// validateFinanceJudgement -- direct unit tests for the deterministic gate
// ============================================================================

test("validateFinanceJudgement: rejects null judgement", () => {
  assert.strictEqual(validateFinanceJudgement(null).valid, false);
});

test("validateFinanceJudgement: rejects missing currency", () => {
  const result = validateFinanceJudgement({
    sufficient: true,
    value_at_stake: { value: 10000, period: "annual", evidence_type: "client_estimated", source: "Client-stated" },
    intervention_assessment: "Diagnostic.",
    price: 5000,
    rationale: "Rationale.",
  } as any);
  assert.strictEqual(result.valid, false);
  if (!result.valid) assert.match(result.reason, /currency/i);
});

test("validateFinanceJudgement: rejects missing intervention identification", () => {
  const result = validateFinanceJudgement({
    sufficient: true,
    value_at_stake: { value: 10000, currency: "USD", period: "annual", evidence_type: "client_estimated", source: "Client-stated" },
    price: 5000,
    rationale: "Rationale.",
  } as any);
  assert.strictEqual(result.valid, false);
  if (!result.valid) assert.match(result.reason, /intervention/i);
});

test("validateFinanceJudgement: rejects missing rationale", () => {
  const result = validateFinanceJudgement({
    sufficient: true,
    value_at_stake: { value: 10000, currency: "USD", period: "annual", evidence_type: "client_estimated", source: "Client-stated" },
    intervention_assessment: "Diagnostic.",
    price: 5000,
    currency: "USD",
  } as any);
  assert.strictEqual(result.valid, false);
  if (!result.valid) assert.match(result.reason, /rationale/i);
});

test("validateFinanceJudgement: rejects a quoted price with no top-level currency stated", () => {
  const result = validateFinanceJudgement({
    sufficient: true,
    value_at_stake: { value: 10000, currency: "GHS", period: "annual", evidence_type: "client_estimated", source: "Client-stated" },
    intervention_assessment: "Diagnostic.",
    price: 5000,
    rationale: "Rationale.",
  } as any);
  assert.strictEqual(result.valid, false);
  if (!result.valid) assert.match(result.reason, /currency/i);
});

test("validateFinanceJudgement: accepts a fully complete, policy-compliant judgement", () => {
  const result = validateFinanceJudgement(SUFFICIENT_JUDGEMENT as any);
  assert.strictEqual(result.valid, true);
});

// ============================================================================
// Handoff pickup idempotency (Sales -> Strategy -> Finance flow)
// ============================================================================

test("Finance pickup refuses a Handoff that is already Picked-up", async (t) => {
  const log = mockFetch(t, { initialStatus: "Picked-up" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.finance?.quote, undefined, "must not process a Handoff that isn't genuinely Pending");
  assert.strictEqual(log.handoffPatchBodies.length, 0, "no Notion write should occur -- refused before any processing");
});

test("Finance pickup refuses an already-Closed Handoff", async (t) => {
  const log = mockFetch(t, { initialStatus: "Closed" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.finance?.quote, undefined);
  assert.strictEqual(log.handoffPatchBodies.length, 0);
});

test("Finance pickup refuses a Held Handoff (no explicit retry to Pending)", async (t) => {
  const log = mockFetch(t, { initialStatus: "Held" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.finance?.quote, undefined);
  assert.strictEqual(log.handoffPatchBodies.length, 0);
});

test("handleQuoteApproval: retrieves the original Strategy Handoff (via the still-live state.handoffId) and carries its Strategy boundary block forward verbatim, appending Finance's own labeled commercial judgment", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-47",
    matterToken: "M-12",
    finance: { quote: { price: 100000, currency: "GHS", rationale: "Value-based rationale." } },
  });

  const result = await handleQuoteApproval(env, state, true);

  assert.strictEqual(result.stage, "quote_approved");
  // The re-fetch happens against the ORIGINAL Strategy -> Finance Handoff
  // (state.handoffId, "handoff-1") -- if state.handoffId had already been
  // reassigned to the new Finance -> Sales Handoff before this re-fetch,
  // the mock's single "/pages/handoff-1" GET handler would not have been
  // exercised and the Strategy block below could not have been found.
  assert.strictEqual(log.getCallCount, 1, "Finance re-fetches the source Strategy Handoff exactly once");

  const items: { text: { content: string } }[] = log.handoffCreateBody.properties["Verified Facts & Sources"].rich_text;
  const combined = items.map((i) => i.text.content).join("");

  const strategyBlock = extractLabeledBlock(combined, STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END);
  assert.strictEqual(strategyBlock, extractLabeledBlock(FAKE_STRATEGY_BOUNDARY_BLOCK, STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END), "the Strategy boundary block is carried forward byte-for-byte, never reformatted");

  assert.match(combined, /=== FINANCE COMMERCIAL JUDGMENT ===/);
  assert.match(combined, /=== END FINANCE COMMERCIAL JUDGMENT ===/);
  assert.match(combined, /Authoritative quote: GHS 100000/);
  assert.match(combined, /Rationale: Value-based rationale\./);
});

test("handleQuoteApproval: proceeds normally and creates the Finance -> Sales Handoff when matterName is already present", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-47",
    matterToken: "M-12",
    finance: { quote: { price: 100000, rationale: "Value-based rationale." } },
  });

  const result = await handleQuoteApproval(env, state, true);

  assert.strictEqual(result.stage, "quote_approved");
  assert.ok(log.handoffCreateBody, "the Finance -> Sales Handoff must be created");
  assert.strictEqual(log.handoffCreateBody.properties["To Unit"].select.name, "Sales");
  assert.deepStrictEqual(
    log.handoffCreateBody.properties.Sources.rich_text.map((item: any) => item.text.content),
    ["token:entity:E-47", "token:matter:M-12"],
    "the Finance -> Sales Handoff carries its identity as the opaque pair inside Sources",
  );
});

test("19. Finance -> Sales creates a token-only Handoff -- the title and Reason never expose the Matter name, only the opaque Matter token in Sources", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-47",
    matterToken: "M-12",
    finance: { quote: { price: 100000, currency: "GHS", rationale: "Value-based rationale." } },
  });

  const result = await handleQuoteApproval(env, state, true);

  const props = log.handoffCreateBody.properties;
  assert.deepStrictEqual(
    props.Sources.rich_text.map((item: any) => item.text.content),
    ["token:entity:E-47", "token:matter:M-12"],
    "Sources is the identity carrier, and nothing else travels",
  );
  assert.strictEqual(props.Entity_Token, undefined, "the retired Entity_Token Handoff property is written nowhere");
  assert.strictEqual(props.Matter_Token, undefined, "the retired Matter_Token Handoff property is written nowhere");
  assert.match(props.Handoff.title[0].text.content, /M-12/);
  assert.match(props.Reason.rich_text[0].text.content, /M-12/);
  assert.strictEqual(result.pendingHandoffAutoCheck, true, "successful Finance -> Sales Handoff creation must automatically invoke the existing /checkhandoffs path");
});

test("Finance -> Sales: quote approval blocked on a missing Matter token must not invoke the /checkhandoffs continuation", async (t) => {
  const env = fakeEnv();
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-20",
    matterToken: undefined,
    finance: { quote: { price: 420000, rationale: "Value-based rationale." } },
  });
  mockFetch(t, { matterToken: "" });

  const result = await handleQuoteApproval(env, state, true);

  assert.notStrictEqual(result.pendingHandoffAutoCheck, true, "no Handoff was queued (still blocked on the Matter token), so the continuation must not be invoked");
});

test("handleQuoteApproval: recovers a Matter token that was corrected in Notion after pickup, and completes the retry", async (t) => {
  // Reproduces the live incident: the ORIGINATING Handoff's Matter_Token was
  // empty at Finance pickup time (state.matterName cached as undefined), so
  // the first Approve attempt blocked. Martin then corrects Matter_Token on
  // the live Notion record and clicks Approve again (the documented retry
  // path) -- this must now succeed rather than blocking forever, since
  // nothing about the in-memory WorkState could otherwise ever change.
  // The live Notion record now carries the corrected Matter_Token ("MAT-20")
  // -- as it would after Martin edits the Handoff and clicks Approve again,
  // a fresh invocation of handleQuoteApproval with its own live re-fetch.
  const log = mockFetch(t, { matterToken: "MAT-20" });
  const env = fakeEnv();
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-20",
    matterToken: undefined,
    finance: { quote: { price: 420000, rationale: "Value-based rationale." } },
  });

  const result = await handleQuoteApproval(env, state, true);

  assert.strictEqual(result.stage, "quote_approved", "the retry must succeed once the Matter token is present on the live record");
  assert.ok(log.handoffCreateBody, "the Finance -> Sales Handoff must be created once recovered");
  assert.ok(
    log.handoffCreateBody.properties.Sources.rich_text.some((item: any) => item.text.content === "token:matter:MAT-20"),
    "the recovered Matter token travels as a link-less token entry in Sources",
  );
});

test("handleQuoteApproval: stays blocked (not a silent failure) when the Matter token is still missing on re-check", async (t) => {
  const log = mockFetch(t, { matterToken: "" });
  const env = fakeEnv();
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-20",
    matterToken: undefined,
    finance: { quote: { price: 420000, rationale: "Value-based rationale." } },
  });

  const result = await handleQuoteApproval(env, state, true);

  assert.strictEqual(result.stage, "awaiting_quote_approval", "stage must not silently advance when still blocked");
  assert.strictEqual(log.handoffCreateBody, null, "no Finance -> Sales Handoff may be created without a Matter token");
  assert.ok(log.sentTexts.some((t) => /no Matter token on record/i.test(t)));
});

// ---------------------------------------------------------------------------
// handleDirectRequest / handleDirectRequestClarification / handleDirectRequestContext
// -- the direct_request origination path (Migration path Step 4): a fresh
// Finance quote Martin starts directly from chat, with no upstream Handoff.
// ---------------------------------------------------------------------------

function mockDirectRequestFetch(
  t: any,
  opts: { matterFound?: boolean; matterNumber?: number; matterPrefix?: string; entityNumber?: number; entityPrefix?: string } = {},
) {
  const originalFetch = globalThis.fetch;
  const sentTexts: string[] = [];
  const matterFound = opts.matterFound ?? true;
  const matterNumber = opts.matterNumber ?? 20;
  const matterPrefix = opts.matterPrefix ?? "MAT";
  const entityNumber = opts.entityNumber ?? 7;
  const entityPrefix = opts.entityPrefix ?? "E";

  globalThis.fetch = (async (url: string, init?: any) => {
    const urlStr = String(url);
    const method = init?.method ?? "GET";

    if (urlStr.includes("api.telegram.org")) {
      const body = JSON.parse(init.body);
      sentTexts.push(body.text ?? "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (urlStr.endsWith("/data_sources/matters-ds/query") && method === "POST") {
      if (!matterFound) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "matter-page-1",
              url: "https://notion.so/matter-page-1",
              parent: { type: "data_source_id", data_source_id: "matters-ds" },
              properties: {
                Matter_ID: { unique_id: { prefix: matterPrefix, number: matterNumber } },
                Entity: { relation: [{ id: "entity-page-1" }] },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/entity-page-1") && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "entity-page-1",
          url: "https://notion.so/entity-page-1",
          parent: { type: "data_source_id", data_source_id: "entity-ds" },
          properties: { Entity_ID: { unique_id: { prefix: entityPrefix, number: entityNumber } } },
        }),
        { status: 200 },
      );
    }
    if (urlStr.includes("/blocks/") && urlStr.includes("/children") && method === "GET") {
      return new Response(
        JSON.stringify({ results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Governance content." }] } }] }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages") && method === "POST") {
      return new Response(JSON.stringify({ id: "log-page", url: "https://notion.so/log-page", parent: { type: "data_source_id", data_source_id: "activity-log-ds" }, properties: {} }), { status: 200 });
    }
    if (method === "GET" && /\/pages\/[0-9a-f-]{32,36}$/i.test(new URL(urlStr).pathname)) {
      // A standalone governance page (Hat Definition, Universal Role
      // Contract): its parent is a page, not a data source, which is
      // precisely how it resolves to "no governed target".
      return new Response(
        JSON.stringify({
          id: urlStr.split("/").pop(),
          url: urlStr,
          parent: { type: "page", page_id: "governance-root" },
          properties: {},
        }),
        { status: 200 },
      );
    }

    throw new Error(`Unexpected fetch in test: ${method} ${urlStr}`);
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  return { sentTexts };
}

function fakeDirectRequestState(overrides: Partial<WorkState> = {}): WorkState {
  return {
    workId: "work_fin_direct_1",
    chatId: 1,
    unit: "Finance",
    hat: "Value-Based Pricing Assessor",
    actionName: "price",
    stage: "awaiting_pickup",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test("handleDirectRequest resolves an explicit Matter token and produces a quote ready for approval, with no Redo button offered", async (t) => {
  const { sentTexts } = mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Finance, price MAT-20: GHS 8M-12M annual opportunity, client-estimated.");

  assert.strictEqual(result.entryType, "direct_request");
  assert.strictEqual(result.matterToken, "MAT-20");
  assert.strictEqual(result.entityToken, "E-7");
  assert.strictEqual(result.stage, "awaiting_quote_approval");
  assert.ok(result.finance?.quote, "a quote must be produced");
  assert.ok(sentTexts.some((m) => m.includes("Approve this quote?") && !m.includes("Draft Proposal")), "a direct-entry quote must never promise routing to Sales");
});

test("handleDirectRequest fails closed with a clarifying message when no Matter token is present -- never guesses which Matter", async (t) => {
  const { sentTexts } = mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = { run: async () => { throw new Error("AI must not be called when required context is missing"); } } as any;
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Finance, we have an opportunity worth pricing.");

  assert.strictEqual(result.stage, "finance_blocked");
  assert.strictEqual(result.awaiting, "finance_direct_request_matter");
  assert.strictEqual(result.entryType, undefined, "must never proceed without a resolved Matter");
  assert.ok(sentTexts.some((m) => m.includes("Which Matter")), "must ask Martin to name the Matter rather than guessing");
});

test("handleDirectRequest fails closed when the token in the text doesn't resolve to any real Matter", async (t) => {
  const { sentTexts } = mockDirectRequestFetch(t, { matterFound: false });
  const env = fakeEnv();
  env.AI = { run: async () => { throw new Error("AI must not be called when required context is missing"); } } as any;
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Finance, price MAT-999: this Matter doesn't exist.");

  assert.strictEqual(result.stage, "finance_blocked");
  assert.strictEqual(result.awaiting, "finance_direct_request_matter");
  assert.ok(sentTexts.some((m) => m.includes("Which Matter")), "an unresolvable token must fail closed exactly like a missing one, never guess");
});

test("handleDirectRequestClarification re-attempts Matter resolution against Martin's follow-up text", async (t) => {
  mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeDirectRequestState({ stage: "finance_blocked", awaiting: "finance_direct_request_matter" });

  const result = await handleDirectRequestClarification(env, state, "It's MAT-20, sorry -- GHS 8M-12M annual, client-estimated.");

  assert.strictEqual(result.matterToken, "MAT-20");
  assert.strictEqual(result.entityToken, "E-7");
  assert.strictEqual(result.stage, "awaiting_quote_approval", "supplying the token on follow-up must unblock and complete the request");
});

test("handleDirectRequest holds on insufficient evidence via finance_direct_request_context, never finance_direct_request_matter -- a follow-up here is more value context, not a token", async (t) => {
  mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ sufficient: false, reason_if_insufficient: "Value exists only as an unsupported assumption." });
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Finance, price MAT-20: rough guess only, no real evidence.");

  assert.strictEqual(result.stage, "handoff_held");
  assert.strictEqual(result.awaiting, "finance_direct_request_context", "insufficient-evidence hold must route to the context continuation, not back through token resolution");
  assert.ok(result.finance?.judgmentContext, "the original context must be preserved for the follow-up to build on");
});

test("handleDirectRequestContext augments the preserved context (not the Matter token) and re-runs the quote judgment", async (t) => {
  mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeDirectRequestState({
    stage: "handoff_held",
    awaiting: "finance_direct_request_context",
    entityToken: "E-7",
    matterToken: "MAT-20",
    finance: { judgmentContext: "Original: rough guess only, no real evidence." },
  });

  const result = await handleDirectRequestContext(env, state, "Correction: GHS 8M-12M annual, client-estimated on the call.");

  assert.strictEqual(result.stage, "awaiting_quote_approval");
  assert.match(result.finance?.judgmentContext ?? "", /Correction: GHS 8M-12M annual/, "Martin's follow-up must be folded into the preserved context");
  assert.match(result.finance?.judgmentContext ?? "", /Original: rough guess only/, "the original context must not be discarded");
});

test("handleQuoteApproval: a direct-entry quote (no handoffId) completes standalone -- no Strategy boundary read, no Finance -> Sales Handoff created", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const state = fakeDirectRequestState({
    stage: "awaiting_quote_approval",
    handoffId: undefined,
    entityToken: "E-7",
    matterToken: "MAT-20",
    finance: { quote: { price: 15000, currency: "USD", rationale: "Priced against the estimated opportunity." } },
  });

  const result = await handleQuoteApproval(env, state, true);

  assert.strictEqual(result.stage, "quote_approved");
  assert.strictEqual(log.handoffCreateBody, null, "a direct-entry quote must never create a Finance -> Sales Handoff");
  assert.strictEqual(log.getCallCount, 0, "must never attempt to re-read a source Handoff that doesn't exist");
});

test("handleQuoteApproval: Redo on a direct-entry quote fails closed with a clear message rather than crashing on a missing Handoff", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const state = fakeDirectRequestState({
    stage: "awaiting_quote_approval",
    handoffId: undefined,
    entityToken: "E-7",
    matterToken: "MAT-20",
    finance: { quote: { price: 15000, currency: "USD", rationale: "Priced against the estimated opportunity." } },
  });

  await handleQuoteApproval(env, state, false);

  assert.strictEqual(log.handoffPatchBodies.length, 0, "no Notion write may be attempted against a nonexistent Handoff");
  assert.ok(log.sentTexts.some((m) => m.includes("Redo isn't yet supported for a directly-requested quote")));
});

/**
 * The Finance -> Sales quote contract, exercised END TO END.
 *
 * Every other test on both sides of this boundary tests one half in isolation:
 * Finance's tests assert the writer's output with `assert.match` on the raw
 * string, and Sales' tests rebuild the block with a hand-written fixture rather
 * than calling the writer. Neither would notice if the other changed. That gap
 * is not theoretical -- HO-64 (MAT-20) was held because its
 * "Verified Facts & Sources" carried `Authoritative quote:` and `Rationale:`
 * without the FINANCE COMMERCIAL JUDGMENT markers this parser requires.
 *
 * So this test takes the text the REAL writer produces, hands it to the REAL
 * Sales parser, and asserts the quote survives intact. It is the only test that
 * would fail if either half drifted.
 */
test("writer-to-parser contract: the real Finance writer's output is parseable by the real Sales parser, preserving currency, amount and rationale", async (t) => {
  const log = mockFetch(t);
  const rationale = "The price reflects the value at stake across the twelve-month engagement horizon.";
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-47",
    matterToken: "MAT-20",
    finance: { quote: { price: 420000, currency: "GHS", rationale } },
  });

  await handleQuoteApproval(fakeEnv(), state, true);

  assert.ok(log.handoffCreateBody, "the Finance -> Sales Handoff must be created");
  // Read the text back exactly as Notion would return it: rich_text items
  // concatenated. richTextLong splits long content into 2000-char items, so
  // joining is what actually reproduces the stored value.
  const items: { text: { content: string } }[] = log.handoffCreateBody.properties["Verified Facts & Sources"].rich_text;
  const writerText = items.map((i) => i.text.content).join("");

  const parsed = parseFinanceJudgmentBlock(writerText);
  assert.ok(!("error" in parsed), `the writer's own output must be parseable by Sales, but it was refused: ${(parsed as { error: string }).error}`);
  assert.strictEqual(parsed.quote.currency, "GHS", "currency must survive the writer-to-parser round trip");
  assert.strictEqual(parsed.quote.price, 420000, "the quoted amount must survive the round trip -- never re-derived or rounded");
  assert.strictEqual(parsed.quote.rationale, rationale, "the rationale must survive verbatim, with no added financial justification");

  // Provenance: the Strategy boundary block must still be present and intact
  // alongside the Finance block. Carrying it forward is what keeps Sales's
  // Strategy facts sourced from the Handoff rather than session state, so a
  // change that made the quote parseable by discarding it would be a regression
  // this assertion catches.
  assert.strictEqual(
    extractLabeledBlock(writerText, STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END),
    extractLabeledBlock(FAKE_STRATEGY_BOUNDARY_BLOCK, STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END),
    "the Strategy boundary block must still be carried forward byte-for-byte",
  );
});

/**
 * The fail-closed half of the same contract.
 *
 * Each case mutates the REAL writer output rather than substituting a
 * hand-written fixture, so it is guaranteed to differ from the writer only in
 * the one respect under test. That matters for correctness of the assertions:
 * an UNMARKED fixture fails at the marker check and returns before the parser
 * ever looks at a currency, a rationale or an ambiguous quote, so a test
 * claiming to exercise those branches with unmarked input would assert nothing
 * about them. Every fixture below therefore keeps both markers.
 */
test("writer-to-parser contract: absent, malformed, ambiguous and incomplete Finance blocks all fail closed on the intended branch", async (t) => {
  const log = mockFetch(t);
  const state = fakeState({
    stage: "awaiting_quote_approval",
    entityToken: "E-47",
    matterToken: "MAT-20",
    finance: { quote: { price: 420000, currency: "GHS", rationale: "Value-based rationale." } },
  });
  await handleQuoteApproval(fakeEnv(), state, true);

  const items: { text: { content: string } }[] = log.handoffCreateBody.properties["Verified Facts & Sources"].rich_text;
  const writerText = items.map((i) => i.text.content).join("");

  // Rebuild the writer's own Finance block with different inner content. The
  // markers are carried through verbatim from the real writer output.
  const financeBlockWith = (inner: string): string => `${FINANCE_JUDGMENT_START}\n${inner}\n${FINANCE_JUDGMENT_END}`;
  const withFinanceBlock = (inner: string): string => writerText.replace(/Authoritative quote:[\s\S]*?=== END FINANCE COMMERCIAL JUDGMENT ===/, financeBlockWith(inner));
  // Sanity: the rewrite must actually have replaced the writer's block, or
  // every case below would silently re-test the happy path.
  assert.notStrictEqual(withFinanceBlock("X"), writerText, "the Finance block rewrite must actually replace the writer's own block");

  const cases: { name: string; text: string; expected: RegExp }[] = [
    {
      name: "absent Finance block (neither marker present)",
      text: writerText.replace(/=== FINANCE COMMERCIAL JUDGMENT ===[\s\S]*?=== END FINANCE COMMERCIAL JUDGMENT ===/, ""),
      expected: /missing START\/END markers/,
    },
    {
      name: "malformed Finance block (START present, END missing)",
      text: writerText.replace(FINANCE_JUDGMENT_END, ""),
      expected: /missing START\/END markers/,
    },
    {
      name: "markers reversed (END before START)",
      text: withFinanceBlock("Authoritative quote: GHS 420000\nRationale: Reversed.").replace(
        `${FINANCE_JUDGMENT_START}\nAuthoritative quote: GHS 420000\nRationale: Reversed.\n${FINANCE_JUDGMENT_END}`,
        `${FINANCE_JUDGMENT_END}\nAuthoritative quote: GHS 420000\nRationale: Reversed.\n${FINANCE_JUDGMENT_START}`,
      ),
      expected: /missing START\/END markers/,
    },
    {
      name: "ambiguous quote (two 'Authoritative quote:' lines inside one properly marked block)",
      text: withFinanceBlock("Authoritative quote: GHS 420000\nAuthoritative quote: GHS 900000\nRationale: Two prices."),
      expected: /more than one 'Authoritative quote:' line/,
    },
    {
      name: "missing currency (amount present, no currency code or symbol)",
      text: withFinanceBlock("Authoritative quote: 420000\nRationale: No currency stated."),
      expected: /the Finance quote currency/,
    },
    {
      name: "missing rationale",
      text: withFinanceBlock("Authoritative quote: GHS 420000"),
      expected: /the Finance pricing rationale/,
    },
    {
      name: "no quote line at all inside an otherwise well-formed block",
      text: withFinanceBlock("Rationale: A rationale with no quote beside it."),
      expected: /no 'Authoritative quote:' line/,
    },
  ];

  for (const { name, text, expected } of cases) {
    const parsed = parseFinanceJudgmentBlock(text);
    assert.ok("error" in parsed, `${name}: must fail closed, but the parser accepted it as ${JSON.stringify((parsed as { quote: unknown }).quote)}`);
    assert.match((parsed as { error: string }).error, expected, `${name}: must be refused on its own branch, not an incidental one`);
  }
});

// ---------------------------------------------------------------------------
// Strategy -> Finance commercial-value contract: Finance picks the structured
// Commercial Value Evidence block up structurally, owns its own clarification
// loop, and never gains a second pricing authority from either.
// ---------------------------------------------------------------------------

/** The two blocks a Strategy -> Finance Handoff always carries. */
const SATISFIED_VALUE_EVIDENCE_BLOCK = serializeCommercialValueEvidenceBlock({
  determination: "Satisfied",
  evidenceText: "GHS 8000000-12000000 over annual, evidence type: client_estimated, source: Client-stated on call.",
  evidence: {
    valueAtStake: {
      low: 8000000,
      high: 12000000,
      currency: "GHS",
      period: "annual",
      evidenceType: "client_estimated",
      source: "Client-stated on call",
    },
  },
});
const MISSING_VALUE_EVIDENCE_BLOCK = serializeCommercialValueEvidenceBlock({
  determination: "Insufficient Evidence",
  evidenceText: "No numerical value connected to the business problem or opportunity has been established.",
  evidence: null,
});
const ASSUMPTION_VALUE_EVIDENCE_BLOCK = serializeCommercialValueEvidenceBlock({
  determination: "Insufficient Evidence",
  evidenceText: "The only numerical value available is an unsupported assumption -- assumption-only evidence cannot satisfy this condition on its own.",
  evidence: {
    financialConsequence: "Delays compound across the season.",
    valueAtStake: { value: 5000000, currency: "GHS", period: "annual", evidenceType: "assumption", assumptions: "Guessed from similar engagements." },
  },
});

function verifiedFactsWith(valueEvidenceBlock: string): string {
  return `${FAKE_STRATEGY_BOUNDARY_BLOCK}\n\nProposed intervention: Diagnostic. Value context: GHS 8M-12M opportunity.\n\n${valueEvidenceBlock}`;
}

test("Finance parses the structured Commercial Value Evidence block and feeds it to the judgment as a structured fact, ahead of -- and outside -- the free-text narrative", async (t) => {
  mockFetch(t, { verifiedFacts: verifiedFactsWith(SATISFIED_VALUE_EVIDENCE_BLOCK) });
  const env = fakeEnv();
  let prompt = "";
  env.AI = {
    run: async (_model: any, opts: any) => {
      prompt = String(opts?.messages?.[1]?.content ?? "");
      return { response: JSON.stringify(SUFFICIENT_JUDGEMENT) };
    },
  } as any;

  const result = (await handlePickup(env, fakeState(), NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "awaiting_quote_approval");
  const structuredIdx = prompt.indexOf("=== UPSTREAM COMMERCIAL VALUE EVIDENCE");
  const narrativeIdx = prompt.indexOf("Proposed intervention and value context:");
  assert.ok(structuredIdx >= 0, "the structured value-evidence section is present in the judgment input");
  assert.ok(narrativeIdx > structuredIdx, "structured facts are presented BEFORE the free text, so Finance never has to hunt for them in prose");
  assert.ok(prompt.includes(`Determination: Satisfied -- ${"GHS 8000000-12000000 over annual, evidence type: client_estimated, source: Client-stated on call."}`));
  assert.strictEqual(
    prompt.split(COMMERCIAL_VALUE_EVIDENCE_START).length - 1,
    1,
    "the block appears exactly once: parsed structurally, not duplicated as narrative",
  );
});

test("Valid non-assumption evidence stays priceable under the existing validator when the upstream determination is Satisfied", async (t) => {
  const log = mockFetch(t, { verifiedFacts: verifiedFactsWith(SATISFIED_VALUE_EVIDENCE_BLOCK) });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);
  const state = fakeState();
  // BD-8: this flow's quote write-back CLOSES the inbound Handoff, so it now
  // routes through the generic Result review gate. Install the satisfied
  // review (declared contract -> independent bound verdict -> Martin's bound
  // approval) so this test keeps asserting the Unit behaviour it is about --
  // the gate's own fail-closed refusal cases are tested in
  // resultReview.test.ts / handoffLifecycle.test.ts.
  await installSatisfiedResultReview(state, declaredResultContract(financeManifest, "price"), [{ kind: "pricing_judgment", ref: "fixture-quote" }]);
  // The approval binds to the KIND of evidence the Result rests on (2026-11-14), so the fixture records the same kind the handler under test records.

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "awaiting_quote_approval", "a Satisfied determination is not held by the structured pre-check");
  assert.strictEqual(result.finance!.quote!.price, 15000);
  assert.strictEqual(lastHandoffPatch(log).properties.Status.select.name, "Closed");
});

test("Missing quantified value reaches Finance as a Finance-owned clarification hold -- never a governance block, and the AI is never asked to price it", async (t) => {
  const log = mockFetch(t, { verifiedFacts: verifiedFactsWith(MISSING_VALUE_EVIDENCE_BLOCK) });
  const env = fakeEnv();
  env.AI = {
    run: async () => {
      throw new Error("the AI must not be asked to price a determination that says nothing has been established");
    },
  } as any;

  const result = (await handlePickup(env, fakeState(), NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held", "the Work item itself is held -- nothing is escalated as a governance block");
  assert.strictEqual(result.awaiting, "value_context_more", "Finance's own clarification continuation owns the loop");
  assert.strictEqual(lastHandoffPatch(log).properties.Status.select.name, "Held");
  const holdText = openQuestionsText(lastHandoffPatch(log));
  assert.match(holdText, /Insufficient Evidence/);
  assert.match(holdText, /MISSING/);
  assert.match(holdText, /No numerical value connected to the business problem or opportunity has been established\./, "the exact upstream reason is preserved, not reworded");
  assert.ok(log.sentTexts.some((m) => /Finance has held the quote request/.test(m)));
  assert.ok(!log.sentTexts.some((m) => /Strategy diagnosis blocked/.test(m)), "the hold is never presented as another Unit's governance block");
  assert.strictEqual(log.handoffCreateBody, null, "no downstream Handoff of any kind is created from a hold");
});

test("Unsupported-assumption evidence stays distinguishable from genuinely missing evidence in Finance's hold", async (t) => {
  const log = mockFetch(t, { verifiedFacts: verifiedFactsWith(ASSUMPTION_VALUE_EVIDENCE_BLOCK) });
  const env = fakeEnv();
  env.AI = { run: async () => { throw new Error("a hold on an assumption-only figure must not reach the AI either"); } } as any;

  await handlePickup(env, fakeState(), NO_ACTION_SKILLS);

  const holdText = openQuestionsText(lastHandoffPatch(log));
  assert.match(holdText, /UNSUPPORTED ASSUMPTION/, "an assumption-only figure is reported as an assumption problem");
  assert.ok(!/genuinely MISSING/.test(holdText), "it is never reported as if no number existed at all");
  assert.match(holdText, /different gap from having no number at all/);
  assert.match(holdText, /The only numerical value available is an unsupported assumption/, "the upstream wording is preserved verbatim");
});

test("Finance clarification re-evaluates the governed evidence without creating a pricing authority, and never rewrites the Handoff's blocks", async (t) => {
  const verifiedFacts = verifiedFactsWith(MISSING_VALUE_EVIDENCE_BLOCK);
  const log = mockFetch(t, { verifiedFacts });
  const env = fakeEnv();
  let prompt = "";
  env.AI = {
    run: async (_model: any, opts: any) => {
      prompt = String(opts?.messages?.[1]?.content ?? "");
      return { response: JSON.stringify(SUFFICIENT_JUDGEMENT) };
    },
  } as any;
  const state = fakeState({ stage: "handoff_held", awaiting: "value_context_more" });

  const result = await handleValueContextClarification(
    env,
    state,
    "GHS 9,000,000 annual cost of inaction, stated by the CFO on the 2026-09-20 call and derived from recorded churn cost.",
  );

  assert.strictEqual(state.finance?.valueEvidenceFactSupplied, true, "the supplied fact is what lets the governed re-evaluation run at all");
  assert.ok(log.getCallCount >= 1, "the Handoff is re-read, not reconstructed from memory");
  const rewrites = log.handoffPatchBodies.filter((patch) => patch.properties?.["Verified Facts & Sources"] !== undefined);
  assert.strictEqual(rewrites.length, 0, "a clarification never overwrites Verified Facts & Sources -- the blocks survive untouched");
  assert.ok(verifiedFacts.includes(STRATEGY_BOUNDARY_START) && verifiedFacts.includes(STRATEGY_BOUNDARY_END), "fixture still carries the approved Strategy boundary representation");
  assert.ok(verifiedFacts.includes(COMMERCIAL_VALUE_EVIDENCE_START) && verifiedFacts.includes(COMMERCIAL_VALUE_EVIDENCE_END), "fixture still carries the upstream Commercial Value Evidence block");
  assert.ok(prompt.includes(STRATEGY_BOUNDARY_START), "both blocks still reach the re-evaluation");
  assert.ok(prompt.includes("=== UPSTREAM COMMERCIAL VALUE EVIDENCE"), "the structured block still reaches the re-evaluation, parsed structurally");
  assert.ok(
    prompt.includes("Commercial fact supplied by"),
    "the supplied fact joins the judgment context (identity terms are redacted by ai/identityRedaction.ts, so match the stable part)",
  );
  assert.strictEqual(result.stage, "awaiting_quote_approval", "a supplied fact goes through the EXISTING judgment + validateFinanceJudgement path, not a new authority");
});

test("Finance clarification routing: `value_context_more` dispatches to Finance's own handler and the Sales-side reconstruction handler no longer exists", async () => {
  // Post-WP6 the awaiting dispatch resolves through the Unit Registry
  // manifest (HatManifest.awaitingHandlers), not a hardcoded switch case
  // in session.ts -- assert the routing by handler identity.
  const { financeManifest } = await import("./financeManifest");
  const hat = financeManifest.hats["Value-Based Pricing Assessor"];
  assert.strictEqual(
    hat.awaitingHandlers.value_context_more,
    handleValueContextClarification,
    "Finance owns its own evidence-gate clarification loop",
  );

  const fs = await import("node:fs");
  const path = await import("node:path");
  const session = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "session.ts"), "utf8");
  assert.ok(!session.includes('case "value_context_more"'), "the awaiting state must no longer be a hardcoded switch case");

  const sales = fs.readFileSync(path.join(import.meta.dirname, "..", "sales", "salesExecutive.ts"), "utf8");
  assert.ok(
    !sales.includes("export async function handleMoreValueContext"),
    "the Sales-side handler is removed rather than merely left unrouted, so the block-overwriting path cannot come back",
  );
});

test("No forbidden pricing basis can enter through the structured value-evidence path -- validateFinanceJudgement still runs afterwards", async (t) => {
  const log = mockFetch(t, { verifiedFacts: verifiedFactsWith(SATISFIED_VALUE_EVIDENCE_BLOCK) });
  const env = fakeEnv();
  env.AI = fakeAi({ ...SUFFICIENT_JUDGEMENT, rationale: "Priced by taking the client's disclosed budget as the pricing basis." });
  const state = fakeState();

  const result = (await handlePickup(env, state, NO_ACTION_SKILLS)).state;

  assert.strictEqual(result.stage, "handoff_held", "a Satisfied upstream determination never bypasses the existing pricing validation");
  assert.strictEqual(result.finance?.quote, undefined);
  assert.match(openQuestionsText(lastHandoffPatch(log)), /budget or willingness-to-pay used as the pricing basis/);
});

// ---------------------------------------------------------------------------
// Live work status (src/runtime/workStatus.ts): one Workspace message per
// run, the real steps in order, ending on the outcome -- never evidence text.
// ---------------------------------------------------------------------------

const statusMessages = (log: FetchLog) => log.sentTexts.filter((s) => s.startsWith("Hat: Value-Based Pricing Assessor.\n\n🧭"));

test("Status: a priced pickup shows its real steps in order and ends on the quote", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_JUDGEMENT);

  await handlePickup(env, fakeState(), NO_ACTION_SKILLS);

  const final = statusMessages(log).at(-1)!;
  let at = -1;
  for (const step of [
    "✓ Reading the Strategy -> Finance Handoff",
    "✓ Loading the Value-Based Pricing Assessor's governance from Notion",
    "✓ Reading the upstream Commercial Value Evidence block",
    "✓ Judging the value-based price",
    "✓ Validating the price judgment",
    "✅ Quote ready below -- awaiting your approval.",
  ]) {
    const next = final.indexOf(step);
    assert.ok(next > at, `"${step}" in order, in:\n${final}`);
    at = next;
  }
});

test("Status: a held judgment marks the step it stopped on and ends on the hold", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ sufficient: false, reason_if_insufficient: "Value exists only as an unsupported assumption." });

  await handlePickup(env, fakeState(), NO_ACTION_SKILLS);

  const final = statusMessages(log).at(-1)!;
  assert.match(final, /✗ Validating the price judgment\n⛔ Held -- the reason is below\.$/);
  assert.ok(!final.includes("unsupported assumption"), "the hold reason itself stays in its own message, not the status");
});
