import test from "node:test";
import { strategyManifest } from "./strategyManifest";
import { installSatisfiedResultReview } from "../../testSupport/satisfiedResultReview";
import { declaredResultContract } from "../../testSupport/declaredResultContract";
import type { ResolvedActionSkillSet } from "../../platform/skillRegistry";
import { createResolvedActionSkillSet, resolveSkill } from "../../platform/skillRegistry";
import assert from "node:assert/strict";
import {
  handlePickup,
  handleDirectRequest,
  handleDirectRequestClarification,
  handleStrategyHandoffApproval,
  handleInterventionApproval,
  buildStrategyFinanceHandoffSources,
  handleStrategyClarification,
  handleStrategyRefinement,
  handleStrategyDiscussion,
  evaluateCausationDiscipline,
  applyUnprovenCauseDiscipline,
  UNPROVEN_CAUSE_MARKER,
  evaluateProposalCompleteness,
  formatDiagnosisForHandoff,
  checkStrategyProposalForKnownIdentity,
  type StrategyDiagnosisResult,
} from "./strategyAnalyst";
import { STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END, type StrategyProposal } from "../../handoffContracts/strategyBoundary";
import { extractLabeledBlock } from "../../labeledBlock";
import { STRATEGY_ANALYST, ALL_HATS } from "../../hats/registry";
import { buildRecordApprovalMarker } from "../../records/callNotes/callNotesMarker";
import {
  serializeCommercialValueEvidenceBlock,
  parseCommercialValueEvidenceBlock,
  COMMERCIAL_VALUE_EVIDENCE_START,
  COMMERCIAL_VALUE_EVIDENCE_END,
} from "../../handoffContracts/commercialValueEvidence";
import { hasSubstantiveEvidence } from "./strategyEvidence";
import { SOURCE_BOUNDARY_CHECKS, buildSourceBoundaryMarker } from "../../handoffWriter";
import type { WorkState, Env } from "../../types";
import { redactIdentityTerms } from "../../ai/identityRedaction";
import { dispatchScheduledPickup, PENDING_PICKUP_KIND_KEY, type PickupAlarmStorage } from "../../sessionRouting";
import { routeIncomingText } from "../../router";
import { resolveAwaitingHandler } from "../awaitingDispatch";

import { strategyOf } from "./strategyState";
/**
 * The Skill set Strategy's own `diagnose` Action declares, resolved from the
 * manifest's OWN `skill_requirements` -- so a change to that declaration is
 * visible here immediately, and every test in this file exercises the real
 * declared Skill set rather than a hand-built stand-in.
 *
 * Resolution is synchronous (the Registry's own `resolveSkill`, which
 * validates id/format/status/runtime); the integrity-digest verification that
 * production runs at the execution boundary is covered by skillRegistry.test.ts
 * and actionSkills.test.ts respectively, not re-asserted on every call here.
 */
const STRATEGY_SKILLS: ResolvedActionSkillSet = createResolvedActionSkillSet(
  (strategyManifest.hats["Strategy Analyst"].actions.find((action) => action.name === "diagnose")?.skill_requirements ?? []).map((requirement) =>
    resolveSkill(requirement.skill_id),
  ),
);

/**
 * The Commercial Value Evidence block every Sales -> Strategy Handoff now
 * carries in its "Verified Facts & Sources" (handleInterventionText always
 * writes it -- bounded human-readable narrative first, structured block
 * last), so this fixture has the same shape a real Handoff does. Tests that
 * need an absent, malformed, or `Insufficient Evidence` block override
 * `verifiedFacts` explicitly.
 */
const DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK = serializeCommercialValueEvidenceBlock({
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

function fakeEnv(overrides: Partial<Env> = {}): Env {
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
    ...overrides,
  };
}

function fakeState(overrides: Partial<WorkState> = {}): WorkState {
  return {
    workId: "work_strat_1",
    chatId: 1,
    unit: "Strategy",
    hat: "Strategy Analyst",
    actionName: "diagnose",
    stage: "awaiting_pickup",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    handoffId: "handoff-1",
    // The same WorkSession that ran Sales's own intake, before Strategy
    // picked up -- entityName/matterName are never set BY Strategy (it
    // never learns them, per the closed-context contract), but they're
    // already resident on the shared WorkState from Sales's own earlier
    // work, exactly as production has it. strategySourceBoundaryAttestation
    // mirrors what handleInterventionText (salesExecutive.ts) already sets
    // once its own Sales -> Strategy Handoff write passes findViolation --
    // NOTE: handlePickup RE-SEEDS this field from the durable marker on the
    // Handoff record itself, so this session copy alone can never carry a
    // proposal through the gate (see readSourceBoundaryEvidence).
    entityName: "Test Entity",
    matterName: "Test Matter",
    ...overrides,
    strategy: { sourceBoundaryAttestation: {
      handoffId: "handoff-1",
      checked: true,
      result: "Passed",
      checks: [...SOURCE_BOUNDARY_CHECKS],
      identityFieldsChecked: ["entityName", "matterName"],
    }, ...overrides.strategy },
  };
}

const RAW_PROPOSAL = {
  executiveSummary: {
    businessSituation: "Recurring late-delivery complaints over two quarters.",
    strategicProblem: "Delivery reliability is degrading due to a capacity constraint, threatening the largest account.",
    recommendedDirection: "Expand interim delivery capacity via a third-party logistics partner within the quarter.",
    proposedIntervention: "Third-party logistics capacity expansion programme.",
    expectedBusinessEffect: "Restored delivery reliability and reduced churn risk on the largest account.",
    decisionRequired: "Approve, refine, or reject this proposed intervention.",
  },
  businessContext: {
    entityContext: "Existing client, two quarters of documented delivery issues.",
    businessObjectives: "Restore reliable delivery within the quarter.",
    relevantMarketContext: "Regional logistics capacity is tight but available via third parties.",
    relevantAudienceOrCustomerContext: "Largest account, high churn sensitivity.",
    currentState: "Missed delivery windows for two consecutive quarters.",
    engagementTrigger: "Sales call notes documenting the complaints.",
    relevantCommercialContext: "Account represents material recurring revenue.",
    evidence: ["Sales call notes, two quarters of delivery data referenced therein."],
  },
  strategicChallenge: {
    businessObjective: "Restore reliable delivery.",
    observedSituation: "Two consecutive quarters of missed delivery windows.",
    strategicQuestion: "How to restore delivery reliability given fixed warehouse capacity.",
    whyItMatters: "This account represents material recurring revenue.",
  },
  diagnosis: {
    symptom: "Late delivery complaints.",
    problem: "Delivery reliability has degraded for the largest account.",
    causes: ["Warehouse capacity constraint documented in call notes for two consecutive quarters."],
    constraints: ["Warehouse capacity fixed through year-end."],
    consequences: ["Client trust erosion, churn risk."],
    evidence: ["Sales call notes."],
    diagnosticConclusion: "The capacity constraint is the documented driver of the delivery degradation.",
  },
  strategicOpportunity: {
    opportunity: "Restore reliability ahead of competitors facing the same regional constraint.",
    basis: "Third-party logistics capacity is available now.",
    relevanceToBusinessObjective: "Directly restores the objective.",
    opportunityConditions: ["Partner onboarded within 30 days."],
  },
  strategicObjective: {
    objective: "Restore delivery reliability within the quarter.",
    intendedChange: "Eliminate missed delivery windows for the affected account.",
    businessAlignment: "Protects material recurring revenue.",
    measurementDirection: "Reduction in missed delivery windows.",
  },
  recommendedDirection: {
    direction: "Expand interim delivery capacity via a third-party logistics partner within the quarter.",
    rationale: "Directly addresses the documented capacity constraint within the client's tolerance window.",
    strategicLogic: "Fastest lever given fixed warehouse capacity through year-end.",
    alternativesConsidered: ["Internal capacity expansion (rejected -- not deliverable within the quarter)."],
    selectionBasis: "Speed and directness of fit to the documented constraint.",
  },
  proposedIntervention: {
    interventionName: "Third-party logistics capacity expansion",
    interventionSummary: "Onboard a third-party logistics partner to absorb overflow delivery volume.",
    workstreams: [
      {
        name: "Partner onboarding",
        objective: "Secure and onboard a capable third-party logistics partner.",
        activities: ["Shortlist partners", "Negotiate terms", "Integrate operationally"],
        output: "Operational third-party logistics partner.",
        dependencies: ["Client sign-off on added cost."],
        acceptanceCriteria: ["Partner live and receiving overflow volume within 30 days."],
      },
    ],
  },
  deliverables: [
    { name: "Partner onboarding plan", description: "Step-by-step onboarding plan.", format: "Document", acceptanceCriteria: ["Approved by Martin."] },
  ],
  timeline: {
    status: "Indicative",
    totalDuration: "Approximately 4-6 weeks, indicative.",
    phases: [
      { name: "Partner selection", duration: "2 weeks", activities: ["Shortlist", "Negotiate"], outputs: ["Signed terms"], dependencies: [], reviewPoint: "End of week 2" },
    ],
  },
  entityInputs: {
    requiredInformation: ["Current delivery volumes by region."],
    requiredDocuments: [],
    requiredAccess: [],
    requiredStakeholderParticipation: ["Operations lead."],
    requiredDecisions: ["Approval of added third-party cost."],
  },
  assumptions: [{ assumption: "Third-party logistics partner has available capacity.", basis: "Preliminary market scan.", materiality: "High -- the plan depends on it." }],
  dependencies: [{ dependency: "Client sign-off on added cost.", owner: "Client", impactIfUnavailable: "Programme cannot proceed as scoped." }],
  risksAndConstraints: {
    risks: [{ risk: "Vendor reliability unverified.", potentialEffect: "Delivery issues persist.", mitigationOrResponse: "Phased onboarding with review gate." }],
    constraints: [{ constraint: "Warehouse capacity fixed through year-end.", implication: "Internal expansion is not viable this quarter." }],
  },
  expectedBusinessEffect: {
    intendedEffects: ["Restored delivery reliability."],
    measurableEffects: ["Reduction in missed delivery windows."],
    effectsRequiringBaseline: ["Churn rate change."],
    limitations: ["Exact churn probability if unresolved is not established."],
  },
  successCriteria: [{ criterion: "No missed delivery windows for the account.", measurement: "Monthly delivery log.", evidenceRequired: "Operations delivery records." }],
  commercialScope: {
    included: ["Third-party partner onboarding", "Operational integration"],
    excluded: ["Warehouse capital expansion"],
    expectedResources: ["Operations lead time", "Third-party partner fees"],
    expectedDuration: "4-6 weeks",
    clientResponsibilities: ["Sign-off on added cost."],
    downstreamUnitResponsibilities: ["Finance to price the engagement."],
  },
  strategicRecommendation: {
    recommendation: "Expand interim delivery capacity via a third-party logistics partner within the quarter.",
    rationale: "Directly addresses the documented capacity constraint within the client's tolerance window.",
    evidenceBasis: ["Sales call notes, two quarters of delivery data referenced therein."],
    conditionsOfApproval: ["Partner onboarded within 30 days."],
  },
};

/**
 * Dispatches on the system prompt's own distinguishing text -- specialist
 * selection, diagnosis, proposal drafting, or handoff-routing
 * classification. strategy.specialist_selection is now classified (see
 * policy.ts), so every test using this helper genuinely exercises the real
 * composition entry point -- defaulting to zero domains required keeps
 * every pre-existing test's behavior exactly as before (straight through
 * to the unchanged core diagnosis), now via a real selection call rather
 * than an infrastructure failure.
 */
function fakeAi(diagnosisJson: unknown, routingJson: unknown = { target: "none" }, proposalJson: unknown = RAW_PROPOSAL, revisionJson: unknown = null): Ai {
  return {
    run: async (_model: any, opts: any) => {
      const system = String(opts?.messages?.[0]?.content ?? "");
      // Strategy Analysis's one planning call. An empty plan is the everyday
      // case: Strategy Analysis judged the supplied evidence sufficient on its
      // own, so no bounded domain Skill is invoked at all.
      if (system.includes("This call plans the diagnosis once")) {
        return { response: JSON.stringify({ interpretation: "Directly resolvable from the available evidence.", plan: [], rationale: "No domain method is required." }) };
      }
      if (system.includes("reconciling the bounded Strategy Skill findings")) {
        return { response: JSON.stringify({ sufficient: true, synthesizedContext: "test synthesis" }) };
      }
      if (system.includes("canonical operating procedure")) {
        return { response: JSON.stringify(diagnosisJson) };
      }
      if (system.includes("Expand it into the COMPLETE Strategic Intervention Proposal")) {
        return { response: JSON.stringify(proposalJson) };
      }
      if (system.includes("revise this artifact")) {
        return { response: JSON.stringify(revisionJson ?? proposalJson) };
      }
      if (system.includes("next responsibility belongs to another Unit")) {
        return { response: JSON.stringify(routingJson) };
      }
      throw new Error(`Unexpected AI call in test -- system prompt: ${system.slice(0, 80)}`);
    },
  } as any;
}

/** An env.AI.run that must never be called -- used to prove closed-context failures short-circuit before any AI call. */
function forbiddenAi(): Ai {
  return {
    run: async () => {
      throw new Error("AI must not be called when required context is missing");
    },
  } as any;
}

interface FetchLog {
  handoffPatchBodies: any[];
  handoffCreateBody: any;
  /** Every Activity Log page created by `logActivity` -- the only durable record of a Blocker's own rationale. */
  activityLogBodies: any[];
  sentTexts: string[];
  sentButtons: any[];
  matterPatchBodies: any[];
  /** Every request this harness received, as `METHOD url` -- the evidence for "no additional model/source access". */
  requests: string[];
  /** Every query issued against the Call Notes store -- the only way the evidence order can reach a Call Notes record. */
  callNotesQueryBodies: any[];
  /** Every page id whose block children were read, in order. The proof of WHICH page a body came from. */
  blockReads: string[];
  /** Every request whose target is the Call Notes store or a Call Notes page -- reads only; a write here is the bug these tests exist to catch. */
  callNotesRequests: string[];
  /** Every request to a host that is neither Notion nor Telegram -- evidence-only readers must never produce one. */
  nonNotionHosts: string[];
}

/**
 * The narrative a Call Notes record's `Note` carries by default.
 *
 * Deliberately distinct from every other fixture text so a test can tell
 * "the record's Note reached the prompt" apart from "governance page
 * content reached the prompt" (the mock serves those from DIFFERENT page
 * ids -- see the blocks handler below) and from the Handoff's own evidence.
 */
const DEFAULT_CALL_NOTES_NOTE =
  "Direct client statement: proposals take roughly 20 staff hours to clean up because there is no single system for colours, fonts and layouts, and three logo versions are in circulation.";

/** The canonical Call Notes page a Sources-enabled Handoff names (a real 32-hex Notion id -- the resolver accepts nothing else). */
const SOURCES_PAGE_ID = "aaaa1111-bbbb-2222-cccc-3333dddd4444";
const SOURCES_PAGE_URL = `https://www.notion.so/Acme-Call-Notes-${SOURCES_PAGE_ID}`;

/** Canonical Entity/Matter pages a Sources-enabled Sales -> Strategy Handoff names whose own ids disagree with the tokens it declares -- the cross-check fixture. */
const SOURCE_BINDING_ENTITY_PAGE_ID = "eeee1111-eeee-1111-eeee-1111eeee1111";
const SOURCE_BINDING_MATTER_PAGE_ID = "ffff1111-ffff-1111-ffff-1111ffff1111";
const SOURCE_BINDING_ENTITY_URL = `https://www.notion.so/Acme-Entity-${SOURCE_BINDING_ENTITY_PAGE_ID}`;
const SOURCE_BINDING_MATTER_URL = `https://www.notion.so/Acme-Matter-${SOURCE_BINDING_MATTER_PAGE_ID}`;

/**
 * The canonical Entity/Matter pages the shared mock serves for the fixture
 * tokens (E-47/M-12) -- 32-hex, like every real Notion page id, because the
 * Strategy -> Finance producer resolves those tokens to their canonical
 * pages and writes them into the Handoff's `Sources` as exact page
 * references (a non-hex id would be refused by the governed writer, exactly
 * as it would be in production).
 */
const ENTITY_PAGE_ID = "1111aaaa-22bb-33cc-44dd-556677889900";
const MATTER_PAGE_ID = "9999eeee-88ff-77aa-66bb-554433221100";
/** What the producer writes for those two pages: bare-id canonical links, never title slugs. */
const ENTITY_SOURCE_URL = `https://www.notion.so/${ENTITY_PAGE_ID}`;
const MATTER_SOURCE_URL = `https://www.notion.so/${MATTER_PAGE_ID}`;

function mockFetch(
  t: any,
  opts: {
    verifiedFacts?: string;
    entityToken?: string;
    matterToken?: string;
    /**
     * The Matter record's own operational `Status` as the matters-ds query
     * serves it; defaults to `Qualified` (the canonical precondition state
     * the pickup's advance expects). Other values exercise the guarded
     * advance: at/ beyond the transition makes no write, anything else
     * makes no write and is reported to Operations.
     */
    matterStatus?: string;
    initialStatus?: string;
    requiredNextAction?: string;
    /**
     * When set, the Handoff carries a `Call_Notes_ID` reference and -- unless
     * `verifiedFacts` is given explicitly -- holds NO substantive evidence of
     * its own (evidence order 2 becomes the only route to a situation). The
     * referenced Call Notes record is then served by this mock's query
     * handler.
     */
    callNotesId?: string;
    /** The record's Status; defaults to `Ready`. */
    callNotesStatus?: string;
    /** The record's own `Approval Attestation`, built by the test. */
    callNotesAttestation?: string;
    /** The record's registry Version; defaults to 1. */
    callNotesVersion?: number;
    /**
     * The record's substantive `Note` rich-text property -- the SOLE canonical
     * source of substantive note content. Defaults to a substantive narrative;
     * pass `""` for a metadata-only record (an empty Note).
     */
    callNotesNote?: string;
    /**
     * Full replacement for the record's `Note` property, to exercise a shape
     * defect (wrong type, non-array rich_text, ...). Pass `null` to OMIT the
     * property entirely (a record with no Note at all). When unset, the Note
     * property is built from `callNotesNote`.
     */
    callNotesNoteProperty?: any;
    /**
     * The record's PAGE BODY -- what `/blocks/{id}/children` returns for the
     * Call Notes page. Production NEVER reads it (the Note is the sole
     * source): this exists so a test can serve a substantive body on purpose
     * and prove the reader still refuses -- the body is not a fallback.
     */
    callNotesBody?: string;
    /** The record's `Entity` relation; defaults to the page the fixture's Entity token resolves to. */
    callNotesEntityRelation?: string;
    /** The record's `Matter` relation; defaults to the page the fixture's Matter token resolves to. */
    callNotesMatterRelation?: string;
    /** How many exact-title matches the store returns; defaults to 1. `2` exercises the multiple-match refusal. */
    callNotesMatches?: number;
    /**
     * The durable source-boundary marker recorded in the Handoff's Reason.
     * Defaults to a valid Passed marker built by the same builder the
     * runtime uses, bound to this fixture's own tokens (production shape).
     * Pass `null` to simulate a Handoff with NO recorded evidence (e.g. one
     * created outside the runtime before this contract existed), or a
     * Failed/custom marker to exercise fail-closed handling.
     */
    sourceBoundaryMarker?: string | null;
    /**
     * Direct-page `Sources` property URLs (the Phase 1 compatibility seam).
     * When set, the fixture is a Sources-enabled Sales -> Strategy Handoff:
     * the property is written onto the Handoff alongside From/To Unit, and
     * the canonical Call Notes page it names is served at its exact page id
     * -- never via the query route.
     */
    sourcesUrls?: string[];
    /**
     * Leave the opaque token entries OUT of the `Sources` payload -- the
     * shape a Handoff that declares no identity at all would have. No mock
     * here writes an Entity_Token/Matter_Token Handoff property: those
     * properties no longer exist, and production reads them nowhere.
     */
    omitTokenEntries?: boolean;
    /**
     * The `Call_Notes_ID` written into the Reason, decoupled from the
     * record's own registry id, so a test can make the two transports
     * disagree on purpose.
     */
    reasonCallNotesId?: string;
    /** The record's own `Call Notes ID` registry field; defaults to `callNotesId`, then `CN-007`. */
    recordCallNotesId?: string;
  } = {},
): FetchLog {
  const originalFetch = globalThis.fetch;
  const log: FetchLog = { handoffPatchBodies: [], handoffCreateBody: null, activityLogBodies: [], sentTexts: [], sentButtons: [], matterPatchBodies: [], requests: [], callNotesQueryBodies: [], blockReads: [], callNotesRequests: [], nonNotionHosts: [] };
  const verifiedFacts =
    opts.verifiedFacts ??
    (opts.callNotesId
      // Production shape: a Runtime-created Handoff carries BOTH the
      // Call_Notes_ID reference and the Commercial Value Evidence block
      // Sales writes at creation -- the block is present by default so
      // pickup's fail-fast provenance check passes and a test opts in to
      // its absence deliberately.
      ? `Call_Notes_ID: ${opts.callNotesId}\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`
      : `Sales call notes: recurring client complaints about late delivery over the last two quarters, tied to a named warehouse capacity constraint.\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`);
  // A Handoff that names a Call_Notes_ID in its free text MUST also name the
  // canonical Call Notes page in Sources -- the two transports are refused
  // when they disagree, and the page is the authority. Default the artifact
  // in so every evidence-order fixture is the production shape.
  const sourcesUrls = opts.sourcesUrls ?? (opts.callNotesId ? [SOURCES_PAGE_URL] : undefined);
  const entityToken = opts.entityToken ?? "E-47";
  const matterToken = opts.matterToken ?? "M-12";
  const matterStatus = opts.matterStatus ?? "Qualified";
  const initialStatus = opts.initialStatus ?? "Pending";
  const requiredNextAction = opts.requiredNextAction ?? "";
  const sourceBoundaryMarker =
    opts.sourceBoundaryMarker === null
      ? null
      : (opts.sourceBoundaryMarker ??
        buildSourceBoundaryMarker({ entityToken, matterToken }, "Passed", ["entityName", "matterName"]));
  const reasonCallNotesId = opts.reasonCallNotesId ?? opts.callNotesId;
  const reason = `Commercial fit/progression approved for ${matterToken}. Entry type: inbound_enquiry.${
    reasonCallNotesId ? `\nCall_Notes_ID: ${reasonCallNotesId}` : ""
  }${sourceBoundaryMarker ? `\n${sourceBoundaryMarker}` : ""}`;

  // The record's substantive `Note` -- the sole canonical source of note
  // content -- derived once for both transports; `null` omits it entirely.
  const notePropertyValue = opts.callNotesNote ?? DEFAULT_CALL_NOTES_NOTE;
  const noteProperty =
    opts.callNotesNoteProperty !== undefined
      ? opts.callNotesNoteProperty
      : { rich_text: [{ plain_text: notePropertyValue, text: { content: notePropertyValue } }] };

  // The Call Notes record's canonical shape, shared by BOTH transports:
  // the exact-title query serves it (legacy) and the exact page fetch serves
  // it (Sources) -- one fixture, so "only HOW the record was located
  // changed" is structurally true rather than a coincidence of two builders.
  const buildCallNotesRecord = (index: number) => ({
    id: index > 0 ? `cn-page-1-${index + 1}` : "cn-page-1",
    url: `https://notion.so/cn-page-1${index > 0 ? `-${index + 1}` : ""}`,
    parent: { type: "data_source_id", data_source_id: "call-notes-ds" },
    properties: {
      "Call Notes ID": { title: [{ plain_text: opts.recordCallNotesId ?? opts.callNotesId ?? "CN-007" }] },
      Status: { select: { name: opts.callNotesStatus ?? "Ready" } },
      Version: { number: opts.callNotesVersion ?? 1 },
      "Call Date": { date: { start: "2026-09-01" } },
      "Call Type": { select: { name: "Discovery" } },
      ...(noteProperty === null ? {} : { Note: noteProperty }),
      Entity: { relation: [{ id: opts.callNotesEntityRelation ?? ENTITY_PAGE_ID }] },
      Matter: { relation: [{ id: opts.callNotesMatterRelation ?? MATTER_PAGE_ID }] },
      "Approval Attestation": { rich_text: [{ plain_text: opts.callNotesAttestation ?? "" }] },
    },
  });

  globalThis.fetch = (async (url: string, init?: any) => {
    const urlStr = String(url);
    const method = init?.method ?? "GET";
    // Every request this mock saw, so a test can prove a path performed no
    // read beyond the ones it already performs -- and reached no other host.
    log.requests.push(`${method} ${urlStr}`);
    // A read-only evidence retrieval must touch Notion (and, in this harness,
    // Telegram for the operator message) and nothing else. Anything else is
    // recorded so a test can assert no external retrieval ever happened.
    if (!urlStr.includes("api.notion.com") && !urlStr.includes("api.telegram.org")) {
      log.nonNotionHosts.push(`${method} ${urlStr}`);
    }
    if (urlStr.includes("call-notes-ds") || urlStr.includes("/cn-page-1") || urlStr.includes(SOURCES_PAGE_ID)) {
      log.callNotesRequests.push(`${method} ${urlStr}`);
    }

    if (urlStr.includes("api.telegram.org")) {
      const body = JSON.parse(init.body);
      log.sentTexts.push(body.text ?? "");
      if (body.reply_markup) log.sentButtons.push(body.reply_markup.inline_keyboard);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (urlStr.endsWith("/pages/handoff-1") && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "handoff-1",
          url: "https://notion.so/handoff-1",
          parent: { type: "data_source_id", data_source_id: "handoffs-ds" },
          properties: {
            Status: { select: { name: initialStatus } },
            "Verified Facts & Sources": { rich_text: [{ plain_text: verifiedFacts }] },
            "Required Next Action": { rich_text: [{ plain_text: requiredNextAction }] },
            Reason: { rich_text: [{ plain_text: reason }] },
            // Identity travels ONLY as the opaque pair inside `Sources`.
            // The retired Entity_Token/Matter_Token Handoff properties are
            // written by no fixture and read by no code path.
            Sources: {
              rich_text: [
                ...(opts.omitTokenEntries
                  ? []
                  : [
                      ...(entityToken
                        ? [{ type: "text", text: { content: `token:entity:${entityToken}`, link: null }, plain_text: `token:entity:${entityToken}`, href: null }]
                        : []),
                      ...(matterToken
                        ? [{ type: "text", text: { content: `token:matter:${matterToken}`, link: null }, plain_text: `token:matter:${matterToken}`, href: null }]
                        : []),
                    ]),
                ...(sourcesUrls ?? []).map((url) => ({
                  type: "text",
                  text: { content: url, link: { url } },
                  plain_text: url,
                  href: url,
                })),
              ],
            },
            "From Unit": { select: { name: "Sales" } },
            "To Unit": { select: { name: "Strategy" } },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/handoff-1") && method === "PATCH") {
      log.handoffPatchBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "handoff-1", url: "https://notion.so/handoff-1", parent: { type: "data_source_id", data_source_id: "handoffs-ds" }, properties: {} }), { status: 200 });
    }
    if (urlStr.endsWith("/data_sources/call-notes-ds/query") && method === "POST") {
      // The only route the evidence order has to a Call Notes record. Reads
      // alone: any PATCH/PUT against this store falls through to the throw at
      // the bottom of this mock, which is itself the proof that no write
      // happens on this path.
      const body = JSON.parse(init.body);
      log.callNotesQueryBodies.push(body);
      const requested = body?.filter?.title?.equals;
      const matchCount = opts.callNotesMatches ?? 1;
      if (!opts.callNotesId || requested !== opts.callNotesId || matchCount === 0) {
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          results: Array.from({ length: matchCount }, (_, index) => buildCallNotesRecord(index)),
        }),
        { status: 200 },
      );
    }
    if (urlStr.includes(`/pages/${SOURCES_PAGE_ID}`) && method === "GET") {
      // The canonical page a Sources-enabled Handoff names, fetched by its
      // EXACT id -- the only way a Sources-mode fixture serves a record.
      // Any PATCH/PUT against it falls through to the throw at the bottom of
      // this mock, which is itself the proof that Strategy never writes.
      if (opts.callNotesMatches === 0) {
        // The page id the Handoff names does not resolve to a record.
        return new Response(JSON.stringify({ object: "error", status: 404, message: "Could not find page" }), { status: 404 });
      }
      const page = buildCallNotesRecord(0);
      return new Response(
        JSON.stringify({ ...page, id: SOURCES_PAGE_ID, url: `https://notion.so/${SOURCES_PAGE_ID}` }),
        { status: 200 },
      );
    }
    // NOTE: there is deliberately NO handler for `GET /pages/cn-page-1`.
    // Since the Note alignment, no Call Notes path re-fetches a located
    // record's page: the Note is read straight from the properties each
    // governed read already returned. Any such fetch falls through to the
    // throw at the bottom of this mock, which is itself the proof.

    if (urlStr.includes("/blocks/") && urlStr.includes("/children") && method === "GET") {
      // PAGE-ID AWARE: which page was read decides what it returns, so
      // governance-page content can never be served as Call Notes content
      // (or the reverse) and a test asserting on a prompt can tell them
      // apart. Recorded in log.blockReads as the evidence of which page a
      // body actually came from.
      const pageId = urlStr.split("/blocks/")[1]?.split("/")[0] ?? "(unknown)";
      log.blockReads.push(pageId);
      if (pageId === "cn-page-1" || pageId === SOURCES_PAGE_ID) {
        // Serves EXACTLY what the fixture declared as the record's body --
        // no extra blocks. Production must never request it (the Note is the
        // sole source): a test reaching here proves a body read happened,
        // which the blockReads assertions below pin as NEVER true.
        const bodyText = opts.callNotesBody ?? DEFAULT_CALL_NOTES_NOTE;
        if (!bodyText.trim()) return new Response(JSON.stringify({ results: [] }), { status: 200 });
        return new Response(
          JSON.stringify({
            results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: bodyText }] } }],
          }),
          { status: 200 },
        );
      }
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
      // Everything else from this mock's `/pages` POST is an Activity Log
      // append (`logActivity` swallows its own failures, so a test that wants
      // to assert what a Blocker entry actually recorded has to capture the
      // body here rather than infer it from the user-facing message).
      log.activityLogBodies.push(body);
      return new Response(JSON.stringify({ id: "log-page", url: "https://notion.so/log-page", parent: { type: "data_source_id", data_source_id: "activity-log-ds" }, properties: {} }), { status: 200 });
    }
    // Handoff pickup now resolves the Handoff's own tokens to their real
    // Matter/Entity page IDs (resolveEntityMatterFromTokens) to advance the
    // Matter's operational Status to Commercial Development. Mocked
    // generically here so every existing handlePickup-based test doesn't
    // need its own fixture for this.
    if (urlStr.endsWith("/data_sources/matters-ds/query") && method === "POST") {
      const matterShape = /^([A-Z]{1,6})-(\d{1,6})$/.exec(matterToken);
      if (!matterShape) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      return new Response(
        JSON.stringify({
          results: [
            {
              id: MATTER_PAGE_ID,
              url: `https://notion.so/${MATTER_PAGE_ID}`,
              parent: { type: "data_source_id", data_source_id: "matters-ds" },
              properties: {
                Matter_ID: { unique_id: { prefix: matterShape[1], number: Number(matterShape[2]) } },
                Entity: { relation: [{ id: ENTITY_PAGE_ID }] },
                // The Matter's own operational Status -- production shape:
                // resolveEntityMatterFromTokens reads it in this same query
                // so the pickup can gate its Status advance on it.
                Status: { select: { name: matterStatus } },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith(`/pages/${ENTITY_PAGE_ID}`) && method === "GET") {
      const entityShape = /^([A-Z]{1,6})-(\d{1,6})$/.exec(entityToken);
      return new Response(
        JSON.stringify({
          id: ENTITY_PAGE_ID,
          url: `https://notion.so/${ENTITY_PAGE_ID}`,
          parent: { type: "data_source_id", data_source_id: "entity-ds" },
          properties: entityShape ? { Entity_ID: { unique_id: { prefix: entityShape[1], number: Number(entityShape[2]) } } } : {},
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith(`/pages/${MATTER_PAGE_ID}`) && method === "GET") {
      // The Matter page must be readable as well as writable: updatePage
      // resolves a page's target AUTHORITATIVELY from its real parent before
      // dispatching, so a governed write is preceded by a GET of the page
      // being written. Answering the PATCH without answering this left the
      // target unresolvable, and the Matter status advance at pickup silently
      // failed closed (its error is swallowed and logged) while the pickup
      // itself appeared to succeed.
      const shape = /^([A-Z]{1,6})-(\d{1,6})$/.exec(matterToken);
      return new Response(
        JSON.stringify({
          id: MATTER_PAGE_ID,
          url: `https://notion.so/${MATTER_PAGE_ID}`,
          parent: { type: "data_source_id", data_source_id: "matters-ds" },
          properties: {
            Matter_ID: { unique_id: { prefix: shape?.[1] ?? "M", number: Number(shape?.[2] ?? 1) } },
            Entity: { relation: [{ id: ENTITY_PAGE_ID }] },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith(`/pages/${MATTER_PAGE_ID}`) && method === "PATCH") {
      log.matterPatchBodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: MATTER_PAGE_ID, url: `https://notion.so/${MATTER_PAGE_ID}`, parent: { type: "data_source_id", data_source_id: "matters-ds" }, properties: {} }), { status: 200 });
    }
    // The exact canonical Entity/Matter pages a tokenless (source-based)
    // Sales -> Strategy Handoff names: fetched by id for the binding
    // derivation, and the Matter page is also the target of the guarded
    // status advance (GET before PATCH, exactly as the legacy path).
    if (urlStr.includes(`/pages/${SOURCE_BINDING_ENTITY_PAGE_ID}`) && method === "GET") {
      return new Response(
        JSON.stringify({
          id: SOURCE_BINDING_ENTITY_PAGE_ID,
          url: `https://notion.so/${SOURCE_BINDING_ENTITY_PAGE_ID}`,
          parent: { type: "data_source_id", data_source_id: "entity-ds" },
          properties: { Entity_ID: { unique_id: { prefix: "E", number: 47 } } },
        }),
        { status: 200 },
      );
    }
    if (urlStr.includes(`/pages/${SOURCE_BINDING_MATTER_PAGE_ID}`) && method === "GET") {
      return new Response(
        JSON.stringify({
          id: SOURCE_BINDING_MATTER_PAGE_ID,
          url: `https://notion.so/${SOURCE_BINDING_MATTER_PAGE_ID}`,
          parent: { type: "data_source_id", data_source_id: "matters-ds" },
          properties: {
            // A DIFFERENT Matter than the Handoff's opaque token names --
            // the cross-check a token-derived binding runs over every
            // canonical `matters` artifact in Sources.
            Matter_ID: { unique_id: { prefix: "M", number: 99 } },
            Entity: { relation: [{ id: SOURCE_BINDING_ENTITY_PAGE_ID }] },
            // The Matter's own operational Status.
            Status: { select: { name: matterStatus } },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.includes(`/pages/${SOURCE_BINDING_MATTER_PAGE_ID}`) && method === "PATCH") {
      log.matterPatchBodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({ id: SOURCE_BINDING_MATTER_PAGE_ID, url: `https://notion.so/${SOURCE_BINDING_MATTER_PAGE_ID}`, parent: { type: "data_source_id", data_source_id: "matters-ds" }, properties: {} }),
        { status: 200 },
      );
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

const SUFFICIENT_DIAGNOSIS: StrategyDiagnosisResult = {
  sufficient: true,
  situation: {
    symptoms: "Repeated client complaints about late delivery.",
    businessConditions: "Two consecutive quarters of missed delivery windows.",
    constraints: "Warehouse capacity fixed through year-end.",
    consequences: "Client trust erosion, risk of churn on largest account.",
    stakeholders: "Operations lead, key account client contact.",
    objectives: "Restore reliable delivery within the quarter.",
  },
  diagnosis: {
    symptom: "Late delivery complaints.",
    problem: "Delivery reliability has degraded for the largest account.",
    cause: "Warehouse capacity constraint documented in call notes for two consecutive quarters.",
    causationSupported: true,
    constraint: "Warehouse capacity fixed through year-end.",
    consequence: "Client trust erosion, churn risk.",
  },
  strategicProblem: {
    statement: "Delivery reliability is degrading due to a capacity constraint, threatening the largest account.",
    whyItMatters: "This account represents material recurring revenue.",
    keyDrivers: "Fixed warehouse capacity, sustained demand growth.",
    strategicTension: "Invest in capacity now vs. risk further account erosion.",
    materialUncertainty: "Exact churn probability if unresolved.",
  },
  options: [
    {
      name: "Expand interim capacity via third-party logistics",
      intendedEffect: "Restore delivery reliability within one quarter.",
      rationale: "Fastest lever given fixed warehouse capacity through year-end.",
      evidenceBasis: "Call notes documenting the capacity constraint.",
      assumptions: "Third-party logistics partner has available capacity.",
      constraintsRisks: "Added cost; vendor reliability unverified.",
      conditionsForSuccess: "Partner onboarded within 30 days.",
    },
  ],
  recommendedDirection: "Expand interim delivery capacity via a third-party logistics partner within the quarter.",
  recommendationRationale: "Directly addresses the documented capacity constraint within the client's tolerance window.",
  evidenceSources: "Sales call notes, two quarters of delivery data referenced therein.",
  assumptions: "Third-party logistics partner has available capacity.",
  unresolvedQuestions: "Exact cost of third-party logistics expansion.",
};

/** A sufficient diagnosis with no recommendation yet -- the only case eligible for the generic (non-Finance) downstream-routing classifier. */
const NO_RECOMMENDATION_DIAGNOSIS: StrategyDiagnosisResult = {
  sufficient: true,
  situation: SUFFICIENT_DIAGNOSIS.situation,
  diagnosis: { ...SUFFICIENT_DIAGNOSIS.diagnosis, causationSupported: true },
  strategicProblem: SUFFICIENT_DIAGNOSIS.strategicProblem,
  noRecommendationReason: "Market-level evidence on third-party logistics capacity in this region is not yet established.",
  evidenceSources: SUFFICIENT_DIAGNOSIS.evidenceSources,
  assumptions: SUFFICIENT_DIAGNOSIS.assumptions,
  unresolvedQuestions: "Which logistics partners have verifiable regional capacity.",
};

test("1. Strategy Analyst identity resolves correctly", () => {
  assert.strictEqual(STRATEGY_ANALYST.name, "Strategy Analyst");
  assert.strictEqual(STRATEGY_ANALYST.unit, "Strategy");
  assert.strictEqual(STRATEGY_ANALYST.specialization, "Strategic Assessment & Synthesis");
  assert.ok(ALL_HATS.some((h) => h.name === "Strategy Analyst" && h.unit === "Strategy"));
});

test("3. Strategy picks up a Pending Handoff", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.ok(result.strategy?.question, "the strategic question/context must be populated from the Handoff");
  assert.notStrictEqual(result.stage, "awaiting_pickup", "pickup must actually progress the work item");
  assert.ok(log.handoffPatchBodies.some((p) => p.properties?.Status?.select?.name === "Picked-up"), "the claim step must set Picked-up");
});

test("3b. Handoff pickup advances the Matter's operational Status to Commercial Development -- now authorized per the identity architecture decision", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  await handlePickup(env, state, STRATEGY_SKILLS);

  assert.ok(
    log.matterPatchBodies.some((p) => p.properties?.Status?.select?.name === "Commercial Development"),
    "the Matter's own operational Status must advance at Handoff pickup, not just the Handoff's",
  );
});

// --- WP4: the Matter Status advance is guarded by its precondition ----------

test("WP4a. A Matter already at or beyond the transition makes NO Status write -- re-pickup stays idempotent", async (t) => {
  for (const status of ["Commercial Development", "Proposal", "Converted"]) {
    const log = mockFetch(t, { initialStatus: "Pending", matterStatus: status });
    const env = fakeEnv();
    env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
    const state = fakeState();

    const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
    assert.strictEqual(log.matterPatchBodies.length, 0, `a Matter already at '${status}' must not be written at pickup`);
    assert.ok(
      !log.sentTexts.some((m) => m.includes("expected 'Qualified' -- not advanced.")),
      `the idempotent '${status}' case sends no not-advanced Operations notice`,
    );
    assert.ok(result.strategy?.question, `the diagnosis still runs after the no-op '${status}' pickup`);
  }
});

test("WP4b. A Matter at 'Open' makes NO write, reports the exact Operations notice, and the diagnosis still runs", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending", matterStatus: "Open" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(log.matterPatchBodies.length, 0, "only Qualified may advance -- an 'Open' Matter must not be written");
  const notice = log.sentTexts.find((m) => m.includes("expected 'Qualified' -- not advanced."));
  assert.ok(notice, "the not-advanced Operations notice was sent");
  assert.ok(
    notice!.includes(`Matter ${result.matterToken} is 'Open', expected 'Qualified' -- not advanced.`),
    `the notice must carry the exact required text; got: ${notice}`,
  );
  // Diagnosis is NOT blocked by a non-Qualified Matter (governance
  // question of refusing such Handoffs deliberately not implemented).
  assert.ok(result.strategy?.question, "the diagnosis still runs in the Open case");
  assert.notStrictEqual(result.stage, "strategy_blocked", "the notice must not block the diagnosis");
  assert.ok(
    !log.handoffPatchBodies.some((p) => p.properties?.Status?.select?.name === "Held"),
    "the Handoff is not Held for a non-Qualified Matter",
  );
});

test("3c. Handoff pickup BLOCKS when the Handoff's opaque token pair doesn't resolve to a real Matter -- the defect is named, the Handoff is left Pending, and no AI call happens", async (t) => {
  const originalFetch = globalThis.fetch;
  const telegramMessages: string[] = [];
  const telegramPatches: any[] = [];
  globalThis.fetch = (async (url: string, init?: any) => {
    const urlStr = String(url);
    const method = init?.method ?? "GET";
    if (urlStr.includes("api.telegram.org")) {
      const body = JSON.parse(init.body);
      telegramMessages.push(body.text ?? "");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }
    if (urlStr.endsWith("/pages/handoff-1") && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "handoff-1",
          url: "https://notion.so/handoff-1",
          parent: { type: "data_source_id", data_source_id: "handoffs-ds" },
          properties: {
            Status: { select: { name: "Pending" } },
            // Otherwise-valid Handoff: production-shaped provenance plus a
            // real Passed marker bound to these very tokens, so the ONLY
            // defect this pickup can find is the unresolvable Matter.
            "Verified Facts & Sources": { rich_text: [{ plain_text: `Sales call notes: recurring client complaints.\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}` }] },
            Reason: {
              rich_text: [
                {
                  plain_text: `Commercial fit approved for M-12. Entry type: inbound_enquiry.\n${buildSourceBoundaryMarker(
                    { entityToken: "E-47", matterToken: "M-12" },
                    "Passed",
                    ["entityName", "matterName"],
                  )}`,
                },
              ],
            },
            // Identity is the opaque pair inside Sources; the retired
            // token properties are written nowhere.
            Sources: {
              rich_text: [
                { type: "text", text: { content: "token:entity:E-47", link: null }, plain_text: "token:entity:E-47", href: null },
                { type: "text", text: { content: "token:matter:M-12", link: null }, plain_text: "token:matter:M-12", href: null },
              ],
            },
            "From Unit": { select: { name: "Sales" } },
            "To Unit": { select: { name: "Strategy" } },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/handoff-1") && method === "PATCH") {
      telegramPatches.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "handoff-1", url: "x", parent: { type: "data_source_id", data_source_id: "handoffs-ds" }, properties: {} }), { status: 200 });
    }
    if (urlStr.includes("/blocks/") && urlStr.includes("/children") && method === "GET") {
      return new Response(JSON.stringify({ results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Gov." }] } }] }), { status: 200 });
    }
    if (urlStr.endsWith("/data_sources/matters-ds/query") && method === "POST") {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    if (urlStr.endsWith("/pages") && method === "POST") {
      return new Response(JSON.stringify({ id: "p", url: "x", properties: {} }), { status: 200 });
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

    throw new Error(`Unexpected fetch: ${method} ${urlStr}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const env = fakeEnv();
  let aiCalls = 0;
  env.AI = {
    run: async () => {
      aiCalls++;
      throw new Error("AI must not be called for a pickup with a known Handoff defect");
    },
  } as any;
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked", "the defect stops the pickup via the existing handleBlocked path");
  assert.strictEqual(result.awaiting, "strategy_clarification");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis is produced");
  assert.strictEqual(aiCalls, 0, "zero AI calls on the fail-fast path");
  const message = telegramMessages.join("\n");
  assert.match(
    message,
    /the opaque token pair E-47 \/ M-12 this Handoff's Sources property declares does not resolve to real, correctly-related Entity\/Matter records/,
    "the reason names the exact defect, on its own line",
  );
  // The identity gate moved into the ONE context resolution, so an
  // unresolvable token pair now surfaces as Clarification Needed rather
  // than as a Held write -- still fail-closed, still no write, and still
  // the existing blocked path rather than a new mechanism.
  assert.match(message, /Clarification needed/, "the stop is the existing blocked path, not a new mechanism");
  assert.ok(
    !telegramPatches.some((patch) => ["Closed", "Delivered", "Approved"].includes(patch?.properties?.Status?.select?.name)),
    "an identity that cannot be established never advances the Handoff past its blocked state",
  );
});

// --- WP2: fail fast on known Handoff defects, before any AI call -----------
//
// handlePickup collects every defect it can see after its three reads --
// unusable source-boundary attestation, missing Commercial Value Evidence
// block (direct_request exempt, mirroring both proposal-gate checks),
// present tokens that resolve to nothing -- and stops through the EXISTING
// handleBlocked path with every defect named on its own line, in plain
// words. No AI call happens on this path; the proposal-gate checks stay
// unchanged as defence in depth.

/** Any AI call on a fail-fast path is a bug: counted AND thrown. */
function countingZeroAi(): { ai: Ai; calls: () => number } {
  let calls = 0;
  const ai = {
    run: async () => {
      calls++;
      throw new Error("AI must not be called on the fail-fast pickup path");
    },
  } as any as Ai;
  return { ai, calls: () => calls };
}

test("WP2a. An unusable source-boundary attestation stops the pickup before any AI call -- stage strategy_blocked, the reason names the defect", async (t) => {
  const log = mockFetch(t, { sourceBoundaryMarker: null });
  const env = fakeEnv();
  const { ai, calls } = countingZeroAi();
  env.AI = ai;
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_clarification", "the existing handleBlocked stop -- no new hold mechanism");
  assert.strictEqual(calls(), 0, "ZERO AI calls on the fail-fast path");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis is produced");
  assert.strictEqual(result.strategy?.proposal, undefined, "no Proposal is ever staged");
  const message = log.sentTexts.join("\n");
  assert.match(message, /source-boundary attestation is not usable: no source_boundary_check attestation marker is recorded on this Handoff/, "the reason names the defect in plain words");
  assert.ok(!log.sentTexts.some((m) => /Strategy Proposal Ready for Review/i.test(m)), "never presented -- the proposal gate's own attestation check remains as defence in depth");
});

test("WP2b. A missing Commercial Value Evidence block stops the pickup before any AI call -- stage strategy_blocked, the reason names the defect", async (t) => {
  const log = mockFetch(t, { verifiedFacts: "Sales call notes: recurring client complaints about late delivery over two quarters." });
  const env = fakeEnv();
  const { ai, calls } = countingZeroAi();
  env.AI = ai;
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_clarification");
  assert.strictEqual(calls(), 0, "ZERO AI calls on the fail-fast path");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis is produced");
  assert.strictEqual(result.strategy?.commercialValueEvidenceBlock, undefined);
  const message = log.sentTexts.join("\n");
  assert.match(message, /Commercial Value Evidence is not usable: the === COMMERCIAL VALUE EVIDENCE === block is absent/, "the reason names the defect in plain words");
  assert.ok(!log.sentTexts.some((m) => /Strategy Proposal Ready for Review/i.test(m)), "never presented -- the proposal gate's own provenance check remains as defence in depth");
});

test("WP2c. Two defects at once are BOTH named -- one per line, in plain words", async (t) => {
  const log = mockFetch(t, { sourceBoundaryMarker: null, verifiedFacts: "Sales call notes: recurring client complaints about late delivery over two quarters." });
  const env = fakeEnv();
  const { ai, calls } = countingZeroAi();
  env.AI = ai;
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(calls(), 0, "ZERO AI calls on the fail-fast path");
  const held = log.sentTexts.find((m) => m.includes("Strategy diagnosis held"));
  assert.ok(held, "the stop goes through the existing handleBlocked path");
  const lines = held!.split("\n");
  assert.ok(
    lines.some((l) => l.includes("source-boundary attestation is not usable")),
    "defect 1 is named on its own line",
  );
  assert.ok(
    lines.some((l) => l.includes("Commercial Value Evidence is not usable")),
    "defect 2 is named on its own line",
  );
});

test("WP2d. A direct_request with no Commercial Value Evidence block is NOT blocked by this check -- pickup proceeds exactly like before", async (t) => {
  const log = mockFetch(t, { verifiedFacts: "Sales call notes: recurring client complaints about late delivery over two quarters." });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState({ entryType: "direct_request" });

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.notStrictEqual(result.stage, "strategy_blocked", "direct_request is exempt from the Commercial Value Evidence check, mirroring both proposal-gate checks -- a direct request carries no Sales -> Strategy Handoff to read a block from");
  assert.notStrictEqual(result.stage, "awaiting_pickup", "pickup actually progressed");
  assert.ok(result.strategy?.question, "the diagnosis pipeline ran past the fail-fast check");
  assert.ok(!log.sentTexts.some((m) => /Strategy diagnosis held/i.test(m)), "no fail-fast hold message on the exempt path");
});

// --- WP3: a failed AI call is told by its cause, never as an evidence gap ---

test("WP3. A gate-blocked diagnosis tells the caller the Outbound Data Gate refused the call, with its reason codes -- never 'Insufficient evidence'", async (t) => {
  const log = mockFetch(t, {
    initialStatus: "Pending",
    // The situation text itself is what the gate refuses: "Hotel Group"
    // survives identity redaction and trips COMPANY_SUFFIX_DETECTED on
    // every provider attempt of both the planning call and the diagnosis.
    verifiedFacts: `Hotel Group pricing strategy situation: recurring client complaints about late delivery over two quarters.\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`,
  });
  const env = fakeEnv();
  let aiCalls = 0;
  env.AI = {
    run: async () => {
      aiCalls++;
      throw new Error("AI must not execute -- the Outbound Data Gate must block the call first");
    },
  } as any;
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_clarification");
  assert.strictEqual(aiCalls, 0, "the gate blocks before any provider executes -- ZERO AI calls");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis is produced");
  assert.strictEqual(result.strategy?.skillCycleUnavailable, true, "the planning call degraded to core diagnosis, exactly as documented");
  assert.strictEqual(result.strategy?.skillCycleUnavailableCause, "outbound_gate_blocked", "the CAUSE is recorded in WorkState");
  const message = log.sentTexts.join("\n");
  assert.match(message, /The AI call was refused by the Outbound Data Gate \(COMPANY_SUFFIX_DETECTED\)/, "the hold reason states the gate refusal with its reason CODE");
  assert.ok(!message.includes("Insufficient evidence to complete a defensible diagnosis"), "a policy refusal is never phrased as an evidence judgement");
  const heldPatch = lastHandoffPatch(log);
  assert.strictEqual(heldPatch.properties.Status.select.name, "Held");
  assert.match(
    heldPatch.properties["Open Questions"].rich_text[0].text.content,
    /refused by the Outbound Data Gate/,
    "the Handoff's Open Questions carry the true cause too",
  );
});

test("Required Next Action content is folded into the diagnosis context, not silently ignored", async (t) => {
  // Regression test for a live incident: a human returned a Held Handoff
  // to Pending directly in Notion, writing detailed refinement guidance
  // into Required Next Action (the field a person naturally edits) rather
  // than through the bot's own Telegram reply flow (which appends to
  // Verified Facts & Sources instead). resolveStrategyHandoffContext only
  // ever read Verified Facts & Sources/Reason, so the guidance was never
  // seen and re-diagnosis reproduced the identical Held outcome.
  mockFetch(t, { requiredNextAction: "Re-run the diagnosis using evidence-bounded framing: do not assert an unproven causal link to lost revenue." });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.match(result.strategy?.context ?? "", /evidence-bounded framing/, "guidance written into Required Next Action must reach the diagnosis input");
});

test("4. Strategy refuses a Handoff already Picked-up", async (t) => {
  const log = mockFetch(t, { initialStatus: "Picked-up" });
  const env = fakeEnv();
  env.AI = forbiddenAi();
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.diagnosis, undefined, "must not process a Handoff that isn't genuinely Pending");
  assert.strictEqual(log.handoffPatchBodies.length, 0, "no Notion write should occur -- refused before any processing");
});

test("5. Strategy refuses a Closed Handoff", async (t) => {
  const log = mockFetch(t, { initialStatus: "Closed" });
  const env = fakeEnv();
  env.AI = forbiddenAi();
  const state = fakeState();

  await handlePickup(env, state, STRATEGY_SKILLS);

  assert.strictEqual(log.handoffPatchBodies.length, 0);
});

// WP1 -- the same refusal in the scheduled (alarm) shape. WorkSession.alarm()
// consumes the pending kind and calls EXACTLY the one runner discovery
// scheduled (wired in src/session.ts; the storage/dispatch side is covered in
// sessionRouting.test.ts). Here the chain is completed against an already
// claimed Handoff: the scheduled runner reaches handlePickup, which refuses
// before any pickup work or AI call.
test("4b. An alarm-scheduled pickup for an already-claimed Handoff does no pickup work and makes no AI call", async (t) => {
  const log = mockFetch(t, { initialStatus: "Picked-up" });
  const env = fakeEnv();
  let aiCalls = 0;
  env.AI = {
    run: async () => {
      aiCalls++;
      throw new Error("AI must not be called for an already-claimed Handoff");
    },
  } as any;
  const state = fakeState();

  // The WorkSession's own storage, pre-loaded with the pending kind exactly
  // as schedulePickupAlarm would leave it.
  const store = new Map<string, string>();
  store.set(PENDING_PICKUP_KIND_KEY, "Strategy");
  const storage: PickupAlarmStorage = {
    get: async <T = unknown>(key: string): Promise<T | undefined> => (store.has(key) ? (store.get(key) as unknown as T) : undefined),
    put: async (key: string, value: unknown) => {
      store.set(key, String(value));
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    setAlarm: async () => {},
  };

  const ran = await dispatchScheduledPickup(storage, {
    Strategy: async () => {
      await handlePickup(env, state, STRATEGY_SKILLS);
    },
    Finance: async () => {
      throw new Error("only the scheduled runner may run");
    },
  });

  assert.strictEqual(ran, "Strategy", "the alarm consumed the scheduled kind");
  assert.strictEqual(store.has(PENDING_PICKUP_KIND_KEY), false, "the pending kind is cleared");
  assert.strictEqual(aiCalls, 0, "zero AI calls -- refused before any diagnosis");
  assert.strictEqual(log.handoffPatchBodies.length, 0, "no pickup work happened (no Notion write at all)");
  assert.strictEqual(state.strategy?.diagnosis, undefined, "no diagnosis was produced");
});

test("6. Strategy can place a blocked case on Held", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ sufficient: false, blockedCategory: "ambiguous_question", blockedReason: "The strategic question could mean either a pricing problem or a delivery problem -- materially different diagnoses follow from each." });
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_clarification");
  const heldPatch = lastHandoffPatch(log);
  assert.strictEqual(heldPatch.properties.Status.select.name, "Held");
  assert.match(heldPatch.properties["Open Questions"].rich_text[0].text.content, /materially different diagnoses/);
});

test("Insufficient evidence blocks rather than inventing a diagnosis", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ sufficient: false, blockedCategory: "insufficient_evidence", blockedReason: "No evidence is supplied connecting the stated symptom to any business condition -- cannot responsibly diagnose." });
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  const heldPatch = lastHandoffPatch(log);
  assert.match(heldPatch.properties["Open Questions"].rich_text[0].text.content, /No evidence is supplied/);
});

test("Unsupported causation is rejected -- runtime overrides sufficient: true", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({
    ...SUFFICIENT_DIAGNOSIS,
    diagnosis: { ...SUFFICIENT_DIAGNOSIS.diagnosis, causationSupported: false },
  });
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked", "a recommendation resting on unsupported causation must never be delivered as-is");
  const heldPatch = lastHandoffPatch(log);
  assert.match(heldPatch.properties["Open Questions"].rich_text[0].text.content, /causation/i);
});

test("evaluateCausationDiscipline: rejects a recommendation when causation is not marked supported", () => {
  const result = evaluateCausationDiscipline({
    ...SUFFICIENT_DIAGNOSIS,
    diagnosis: { ...SUFFICIENT_DIAGNOSIS.diagnosis, causationSupported: false },
  });
  assert.strictEqual(result.valid, false);
});

test("evaluateCausationDiscipline: accepts a fully supported diagnosis", () => {
  const result = evaluateCausationDiscipline(SUFFICIENT_DIAGNOSIS);
  assert.strictEqual(result.valid, true);
});

test("evaluateCausationDiscipline: requires a stated reason when no recommendation is given", () => {
  const result = evaluateCausationDiscipline({
    sufficient: true,
    diagnosis: { problem: "Problem.", cause: "Cause.", causationSupported: true },
  });
  assert.strictEqual(result.valid, false);
});

// --- Three separate questions: problem, cause, direction ---------------------------
// `sufficient` = the problem is supported; `diagnosis.causationSupported` = the cause is
// supported; `directionSupport` = the recommended direction is itself supported.

const UNPROVEN_CAUSE_DIAGNOSIS: StrategyDiagnosisResult = {
  ...SUFFICIENT_DIAGNOSIS,
  diagnosis: { ...SUFFICIENT_DIAGNOSIS.diagnosis, causationSupported: false },
  recommendedDirection: "Run a focused diagnostic of delivery operations to establish the cause of the late deliveries.",
};

test("Gate: supported cause + supported direction proceeds", () => {
  const result = evaluateCausationDiscipline({ ...SUFFICIENT_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: false } });
  assert.strictEqual(result.valid, true);
  // A supported cause with a direction that does depend on it is exactly the normal case.
  assert.strictEqual(evaluateCausationDiscipline({ ...SUFFICIENT_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: true } }).valid, true);
});

test("Gate: unsupported cause + independently supported direction proceeds", () => {
  const result = evaluateCausationDiscipline({ ...UNPROVEN_CAUSE_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: false } });
  assert.strictEqual(result.valid, true);
});

test("Gate: unsupported cause + direction that materially depends on it is blocked", () => {
  const result = evaluateCausationDiscipline({ ...UNPROVEN_CAUSE_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: true } });
  assert.strictEqual(result.valid, false);
  if (!result.valid) assert.match(result.reason, /materially depends on a diagnosed cause/);
});

test("Gate: a direction that is itself insufficiently supported is blocked, whether or not the cause is supported", () => {
  for (const base of [SUFFICIENT_DIAGNOSIS, UNPROVEN_CAUSE_DIAGNOSIS]) {
    const result = evaluateCausationDiscipline({ ...base, directionSupport: { supported: false, dependsOnUnsupportedCause: false } });
    assert.strictEqual(result.valid, false);
    if (!result.valid) assert.match(result.reason, /direction itself is not sufficiently supported/);
  }
});

test("Gate: unsupported cause with NO statement about the direction is still blocked -- the existing causation gate is not weakened", () => {
  for (const directionSupport of [undefined, { supported: true } as any]) {
    const result = evaluateCausationDiscipline({ ...UNPROVEN_CAUSE_DIAGNOSIS, directionSupport });
    assert.strictEqual(result.valid, false);
  }
});

test("Gate: ambiguous or malformed direction evidence is held, never coerced -- whether or not the cause is supported", () => {
  // Ambiguous: the field is simply absent while the cause is unproven, so
  // there is no direction evidence to weigh.
  assert.strictEqual(evaluateCausationDiscipline({ ...UNPROVEN_CAUSE_DIAGNOSIS, directionSupport: undefined }).valid, false);

  // Malformed: present but not the two booleans the contract declares. It is
  // refused on its own terms rather than being read as "supported", and the
  // refusal does not depend on how the cause fared.
  const malformed: unknown[] = [
    { supported: true },                                     // incomplete -- no dependsOnUnsupportedCause
    { dependsOnUnsupportedCause: false },                    // incomplete -- no supported
    { supported: "yes", dependsOnUnsupportedCause: false },  // wrong type
    { supported: true, dependsOnUnsupportedCause: "no" },    // wrong type
    { supported: 1, dependsOnUnsupportedCause: 0 },          // numbers are not booleans
    { supported: true, dependsOnUnsupportedCause: undefined },
    "supported",                                             // not an object at all
    true,
    null,                                                    // explicit null is present, not absent
    [],
  ];
  for (const base of [SUFFICIENT_DIAGNOSIS, UNPROVEN_CAUSE_DIAGNOSIS]) {
    for (const directionSupport of malformed) {
      const result = evaluateCausationDiscipline({ ...base, directionSupport } as any);
      assert.strictEqual(result.valid, false, `expected hold for ${JSON.stringify(directionSupport)} on ${base === SUFFICIENT_DIAGNOSIS ? "supported" : "unproven"} cause`);
      if (!result.valid) assert.match(result.reason, /directionSupport evidence is malformed/);
    }
  }
});

test("Gate: an incomplete causal explanation never becomes a generic ask for more market/churn data -- every hold names the specific direction defect", () => {
  const reasons: string[] = [];
  const holds = [
    { directionSupport: { supported: true, dependsOnUnsupportedCause: true } },   // depends on the unproven cause
    { directionSupport: { supported: false, dependsOnUnsupportedCause: false } }, // direction itself unsupported
    { directionSupport: { supported: true } },                                    // malformed / partial
  ];
  for (const hold of holds) {
    const result = evaluateCausationDiscipline({ ...UNPROVEN_CAUSE_DIAGNOSIS, ...hold } as any);
    assert.strictEqual(result.valid, false, `expected a hold for ${JSON.stringify(hold)}`);
    if (!result.valid) reasons.push(result.reason);
  }
  assert.strictEqual(reasons.length, holds.length);
  for (const reason of reasons) {
    // The hold must name the direction/dependence defect -- it must never
    // fall back to a generic request for market, churn or "more data".
    assert.doesNotMatch(reason, /\bmarket\b|\bchurn\b|more data|additional evidence/i, `hold reason must not demand generic market/churn input: ${reason}`);
    assert.match(reason, /direction/i);
  }
});

test("applyUnprovenCauseDiscipline: an unsupported cause is kept as an explicit, labelled hypothesis -- idempotent, and a supported cause is untouched", () => {
  const proceeding: StrategyDiagnosisResult = { ...UNPROVEN_CAUSE_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: false } };
  const once = applyUnprovenCauseDiscipline(proceeding);
  assert.ok(once.diagnosis!.cause!.startsWith(UNPROVEN_CAUSE_MARKER));
  assert.match(once.unresolvedQuestions!, /is unproven; the recommended direction does not depend on it/);
  assert.deepStrictEqual(applyUnprovenCauseDiscipline(once), once, "applying it twice changes nothing");
  assert.strictEqual(proceeding.diagnosis!.cause, SUFFICIENT_DIAGNOSIS.diagnosis!.cause, "the input is not mutated");

  assert.strictEqual(applyUnprovenCauseDiscipline(SUFFICIENT_DIAGNOSIS), SUFFICIENT_DIAGNOSIS, "supported cause: unchanged");
  assert.strictEqual(applyUnprovenCauseDiscipline(NO_RECOMMENDATION_DIAGNOSIS), NO_RECOMMENDATION_DIAGNOSIS, "no recommendation: unchanged");
});

test("Pickup: supported cause + supported direction proceeds to a proposal for Martin's approval", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ ...SUFFICIENT_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: false } });

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "awaiting_intervention_approval");
  assert.strictEqual(result.strategy!.diagnosis!.diagnosis!.cause, SUFFICIENT_DIAGNOSIS.diagnosis!.cause, "a supported cause is not relabelled");
});

test("Pickup: unsupported cause + independently supported direction proceeds, and the cause stays explicitly unproven", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ ...UNPROVEN_CAUSE_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: false } });

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "awaiting_intervention_approval", "an independently supported direction proceeds although the cause is unresolved");
  const diagnosis = result.strategy?.diagnosis!;
  assert.strictEqual(diagnosis.diagnosis!.causationSupported, false, "causationSupported keeps its meaning");
  assert.ok(diagnosis.diagnosis!.cause!.startsWith(UNPROVEN_CAUSE_MARKER), "the unsupported cause is never presented as established fact");
  assert.match(diagnosis.unresolvedQuestions!, /is unproven/);
  assert.ok(log.sentTexts.some((text) => text.includes("UNPROVEN HYPOTHESIS")), "the uncertainty is visible to Martin, not only in state");
  assert.strictEqual(log.handoffCreateBody, null, "no Handoff is created before Martin approves");
});

test("Pickup: unsupported cause + direction that materially depends on it is blocked and the Handoff is Held", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ ...UNPROVEN_CAUSE_DIAGNOSIS, directionSupport: { supported: true, dependsOnUnsupportedCause: true } });

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.proposal, undefined);
  const held = lastHandoffPatch(log);
  assert.strictEqual(held.properties.Status.select.name, "Held");
  assert.match(held.properties["Open Questions"].rich_text[0].text.content, /materially depends on a diagnosed cause/);
});

test("Pickup: a direction with insufficient support is blocked -- it does not proceed to a proposal", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi({ ...SUFFICIENT_DIAGNOSIS, directionSupport: { supported: false, dependsOnUnsupportedCause: false } });

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.proposal, undefined);
  assert.match(lastHandoffPatch(log).properties["Open Questions"].rich_text[0].text.content, /direction itself is not sufficiently supported/);
});

test("Pickup: with no recommendation, the existing no-recommendation path is unchanged", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);
  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.strictEqual(result.strategy?.proposal, undefined);
});

test("7. Held case can explicitly return to Pending", async (t) => {
  const log = mockFetch(t, { initialStatus: "Held" });
  const env = fakeEnv();
  const state = fakeState({ stage: "strategy_blocked", awaiting: "strategy_clarification", strategy: { context: "Original context." } });

  const result = await handleStrategyClarification(env, state, "The problem is specifically about delivery, not pricing.", STRATEGY_SKILLS);

  assert.strictEqual(result.stage, "strategy_retry_queued");
  const patch = lastHandoffPatch(log);
  assert.strictEqual(patch.properties.Status.select.name, "Pending", "an explicit retry must return the Handoff to Pending, not process it inline");
  assert.match(patch.properties["Verified Facts & Sources"].rich_text[0].text.content, /delivery, not pricing/);
});

test("7b. A clarification whose combined context exceeds 1,900 characters is stored completely -- Martin's added evidence is never truncated off the end", async (t) => {
  const log = mockFetch(t, { initialStatus: "Held" });
  const env = fakeEnv();
  const original = `Original context. ${"Established client facts. ".repeat(140)}`; // ~3,700 chars, well past the old 1,900 cut
  assert.ok(original.length > 3000);
  const state = fakeState({ stage: "strategy_blocked", awaiting: "strategy_clarification", strategy: { context: original } });
  const detail = "ADDED EVIDENCE: the delivery delays began after the warehouse consolidation in Q2, per the operations lead.";

  const result = await handleStrategyClarification(env, state, detail, STRATEGY_SKILLS);

  assert.strictEqual(result.stage, "strategy_retry_queued");
  const patch = lastHandoffPatch(log);
  assert.strictEqual(patch.properties.Status.select.name, "Pending", "the Handoff is still returned to Pending for re-pickup");
  const items = patch.properties["Verified Facts & Sources"].rich_text;
  assert.ok(items.length > 1, "content past one 2,000-char rich-text item is chunked, not cut");
  for (const item of items) assert.ok(item.text.content.length <= 2000);
  const stored = items.map((item: any) => item.text.content).join("");
  assert.strictEqual(stored, `${original}\n\nAdditional detail: ${detail}`, "the complete context, original and added, is persisted verbatim");
  assert.ok(stored.length > 1900);
  assert.ok(stored.endsWith(detail), "the clarification text at the end survives in full");
});

test("8. Pending retry can be picked up again exactly once", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);
  const state = fakeState();

  const first = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.notStrictEqual(first.stage, "awaiting_pickup");
  const afterFirst = log.handoffPatchBodies.length;

  // A duplicate discovery trigger invoking pickup again on the SAME
  // session after it already progressed past Pending -- the live Notion
  // record is now Picked-up/Closed (per the mock's static initialStatus,
  // simulating the real post-claim state), so a second call must refuse.
  const secondLog = mockFetch(t, { initialStatus: "Closed" });
  const second = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(secondLog.handoffPatchBodies.length, 0, "the second pickup must not process anything");
  void afterFirst;
  void second;
});

test("9. A recommended diagnosis develops a full Strategic Intervention Proposal requiring Martin approval -- no Finance Handoff auto-created", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "awaiting_intervention_approval");
  assert.strictEqual(result.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL");
  assert.ok(result.strategy?.proposal, "a strategyProposal must be set");
  assert.strictEqual(result.strategy!.proposal!.proposalVersion, 1);
  assert.ok(result.strategy?.pendingApproval, "a pendingStrategyApproval must be set");
  assert.strictEqual(result.strategy!.pendingApproval!.proposalId, result.strategy!.proposal!.proposalId);
  assert.strictEqual(result.strategy!.pendingApproval!.proposalVersion, 1);
  assert.deepStrictEqual(result.strategy!.pendingApproval!.decisionOptions, ["approve", "refine", "reject"]);
  assert.strictEqual(log.handoffCreateBody, null, "no Handoff of any kind may be created before Martin approves");
  // The originating Handoff must NOT be closed yet either -- it stays live
  // (Picked-up) until the intervention is actually approved.
  const patches = log.handoffPatchBodies;
  assert.ok(!patches.some((p) => p.properties?.Status?.select?.name === "Closed"), "must not close the incoming Handoff before approval");
  assert.ok(log.sentTexts.some((t) => /not yet an approved decision/i.test(t)));
  assert.ok(log.sentTexts.some((t) => /Strategy Proposal Ready for Review/i.test(t)));
});

test("A fresh Strategy Proposal that passes both checks receives a complete strategyProposalTokenSafety attestation bound to v1", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const attestation = result.strategy?.proposalTokenSafety;
  assert.strictEqual(attestation?.proposalId, result.strategy!.proposal!.proposalId);
  assert.strictEqual(attestation?.proposalVersion, 1);
  assert.strictEqual(attestation?.sourceBoundary.checked, true);
  assert.deepStrictEqual([...attestation!.sourceBoundary.identityFieldsChecked].sort(), ["entityName", "matterName"]);
  assert.strictEqual(attestation?.proposalContent.checked, true);
  // entityName/matterName are never checkable content-scan fields (see
  // KnownIdentityCheckInput); this default fakeState has no entityDraft
  // (contactName/email/phone), so nothing was available to check.
  assert.deepStrictEqual(attestation!.proposalContent.identityFieldsChecked, []);
});

test("Missing durable boundary evidence fails closed -- a Passed WorkState session copy cannot substitute for the Handoff's recorded attestation, and the Proposal is never presented", async (t) => {
  const log = mockFetch(t, { sourceBoundaryMarker: null });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  // Deliberately NO state override: fakeState carries a Passed session copy
  // (as a same-session Sales creation would leave behind). The durable
  // marker on the Handoff is absent, so pickup must re-seed from the record
  // and fail closed -- missing evidence is never inferred as Passed, and a
  // stale session copy cannot mask it.
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.sourceBoundaryAttestation, undefined, "no usable durable evidence must leave the attestation unset");
  assert.strictEqual(result.strategy?.proposal, undefined, "no Proposal is set when the source-boundary check is missing");
  assert.strictEqual(result.strategy?.proposalTokenSafety, undefined);
  assert.strictEqual(result.stage, "strategy_blocked", "pickup fails fast -- before any AI call -- instead of diagnosis-then-gate");
  assert.strictEqual(result.awaiting, "strategy_clarification", "the existing handleBlocked stop, no new hold mechanism");
  const message = log.sentTexts.join("\n");
  assert.match(message, /Strategy diagnosis held/, "the defect stops the pickup through the existing handleBlocked path");
  assert.match(message, /source-boundary attestation is not usable: no source_boundary_check attestation marker/, "the reason names the exact defect");
  assert.ok(!log.sentTexts.some((t) => /Strategy Proposal Ready for Review/i.test(t)), "never presented to Martin");
});

test("Failed durable boundary evidence fails closed -- the Proposal is never presented for approval", async (t) => {
  const log = mockFetch(t, {
    sourceBoundaryMarker: buildSourceBoundaryMarker({ entityToken: "E-47", matterToken: "M-12" }, "Failed", ["entityName", "matterName"]),
  });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.sourceBoundaryAttestation, undefined, "a recorded Failed result must never be accepted as evidence");
  assert.strictEqual(result.strategy?.proposal, undefined);
  assert.strictEqual(result.stage, "strategy_blocked", "pickup fails fast -- before any AI call -- instead of diagnosis-then-gate");
  const message = log.sentTexts.join("\n");
  assert.match(message, /Strategy diagnosis held/, "the defect stops the pickup through the existing handleBlocked path");
  assert.match(message, /source-boundary attestation is not usable: the recorded source_boundary_check result is Failed/, "the reason names the exact defect");
  assert.ok(!log.sentTexts.some((t) => /Strategy Proposal Ready for Review/i.test(t)), "never presented to Martin");
});

test("Missing operational Entity/Matter reference fails closed -- the Proposal is never presented for approval", async (t) => {
  const log = mockFetch(t, { matterToken: "" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.proposal, undefined);
  assert.strictEqual(result.strategy?.proposalTokenSafety, undefined);
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.ok(log.sentTexts.some((t) => /requires an opaque Matter token/.test(t)), "the missing token is named, and nothing is inferred to fill it");
  assert.ok(!log.sentTexts.some((t) => /Strategy Proposal Ready for Review/i.test(t)), "never presented to Martin");
});

test("Fresh Strategy session consumes the durable attestation from the Handoff and reaches proposal approval using only Entity_ID/Matter_ID -- entityName/matterName never required or populated", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  // Fresh session: no shared Sales WorkState at all -- no attestation copy,
  // no entityName/matterName. Evidence comes only from the Handoff record;
  // operational context comes only from Entity_ID/Matter_ID.
  const state = fakeState({ strategy: { sourceBoundaryAttestation: undefined }, entityName: undefined, matterName: undefined });

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.ok(result.strategy?.pendingApproval, "a fresh session must reach the proposal-approval stage");
  assert.strictEqual(result.strategy!.proposal!.proposalVersion, 1);
  // The attestation was seeded from the durable marker, bound to this Handoff.
  assert.strictEqual(result.strategy?.sourceBoundaryAttestation?.checked, true);
  assert.strictEqual(result.strategy?.sourceBoundaryAttestation?.result, "Passed");
  assert.strictEqual(result.strategy?.sourceBoundaryAttestation?.handoffId, "handoff-1");
  assert.deepStrictEqual([...result.strategy!.sourceBoundaryAttestation!.checks].sort(), [...SOURCE_BOUNDARY_CHECKS].sort());
  // Operational references only -- Strategy never resolves real-world identity.
  assert.strictEqual(result.entityToken, "E-47");
  assert.strictEqual(result.matterToken, "M-12");
  assert.strictEqual(result.entityName, undefined, "Strategy must never populate entityName as a workaround");
  assert.strictEqual(result.matterName, undefined, "Strategy must never populate matterName as a workaround");
});

test("A drafted Strategy Proposal containing a known identity value fails closed -- never presented, never routed downstream", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const leaked = {
    ...RAW_PROPOSAL,
    executiveSummary: { ...RAW_PROPOSAL.executiveSummary, businessSituation: "Confirm with comfort@meridianfoods.com before proceeding." },
  };
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS, undefined, leaked);
  // entityName/matterName are never checkable content-scan fields (they're
  // always the token, never a real name) -- entityDraft.email is the real
  // identity value this test needs to prove still leaks-detects correctly.
  const state = fakeState({ entityDraft: { name: "", email: "comfort@meridianfoods.com", phone: "", type: "Organisation" } });

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.proposal, undefined, "the leaked proposal must never become the current Proposal");
  assert.strictEqual(result.strategy?.proposalTokenSafety, undefined);
  assert.ok(log.sentTexts.some((t) => /known identity value \(matched field: email\)/.test(t)));
  assert.ok(!log.sentTexts.some((t) => /Strategy Proposal Ready for Review/i.test(t)));
  // The violation detail is never echoed -- the actual matched value must never reach Telegram or the Handoff.
  assert.ok(!log.sentTexts.join("").includes("comfort@meridianfoods.com"));
});

test("Proposal contains every required structural section", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const p = result.strategy?.proposal as StrategyProposal;

  assert.ok(p.strategicObjective.objective, "must contain a strategic objective");
  assert.ok(p.recommendedDirection.direction, "must contain a recommended direction");
  assert.ok(p.proposedIntervention.workstreams.length > 0, "must contain intervention workstreams");
  assert.ok(p.deliverables.length > 0, "must contain deliverables");
  assert.ok(p.timeline.totalDuration, "must contain a timeline");
  assert.ok(["Indicative", "Confirmed"].includes(p.timeline.status));
  assert.ok(p.commercialScope.included.length > 0, "must contain scope boundaries");
  assert.ok(p.assumptions.length > 0, "must contain assumptions");
  assert.ok(p.dependencies.length > 0, "must contain dependencies");
  assert.ok(p.risksAndConstraints.risks.length > 0 || p.risksAndConstraints.constraints.length > 0, "must contain risks/constraints");
  assert.ok(p.expectedBusinessEffect.intendedEffects.length > 0, "must contain expected business effects");
  assert.ok(p.successCriteria.length > 0, "must contain success criteria");
});

test("evaluateProposalCompleteness: accepts a fully-populated proposal", () => {
  const proposal = { ...(RAW_PROPOSAL as any), proposalId: "p1", proposalVersion: 1 };
  const result = evaluateProposalCompleteness(proposal);
  assert.strictEqual(result.valid, true);
});

test("evaluateProposalCompleteness: rejects a proposal missing required sections (workstreams, deliverables, success criteria)", () => {
  const proposal = {
    ...(RAW_PROPOSAL as any),
    proposalId: "p1",
    proposalVersion: 1,
    proposedIntervention: { ...RAW_PROPOSAL.proposedIntervention, workstreams: [] },
    deliverables: [],
    successCriteria: [],
  };
  const result = evaluateProposalCompleteness(proposal);
  assert.strictEqual(result.valid, false);
  if (!result.valid) {
    assert.match(result.reason, /intervention workstreams/);
    assert.match(result.reason, /deliverables/);
    assert.match(result.reason, /success criteria/);
  }
});

// ---------------------------------------------------------------------------
// checkStrategyProposalForKnownIdentity: the bounded known-identity check.
// ---------------------------------------------------------------------------

function cleanProposal(overrides: Partial<StrategyProposal> = {}): StrategyProposal {
  return { ...(RAW_PROPOSAL as any), proposalId: "p1", proposalVersion: 1, ...overrides } as StrategyProposal;
}

test("checkStrategyProposalForKnownIdentity: a clean token-safe proposal passes", () => {
  const result = checkStrategyProposalForKnownIdentity(cleanProposal(), { contactName: "Comfort Agyare" });
  assert.strictEqual(result.violation, null);
  assert.deepStrictEqual([...result.identityFieldsChecked].sort(), ["contactName"]);
});

// entityName/matterName are deliberately NOT checkable fields (see
// KnownIdentityCheckInput's own doc comment): per the identity
// architecture decision recorded in Notion (Sept 2026), those are always
// the Entity/Matter's own token, never a real name, and a Strategy
// Proposal legitimately references its own token throughout -- scanning
// for it would false-positive-block ordinary content, not catch a leak.
test("checkStrategyProposalForKnownIdentity: entityName/matterName are not accepted as identity fields at all -- a Matter token appearing in the proposal's own content is never flagged", () => {
  const proposal = cleanProposal({ strategicChallenge: { ...RAW_PROPOSAL.strategicChallenge, observedSituation: "Directly concerns the MAT-20 Cold Chain Logistics Redesign effort." } });
  const result = checkStrategyProposalForKnownIdentity(proposal, {});
  assert.strictEqual(result.violation, null);
  assert.deepStrictEqual(result.identityFieldsChecked, []);
});

test("checkStrategyProposalForKnownIdentity: a proposal containing a known email fails when email is part of the available identity set", () => {
  const proposal = cleanProposal({ diagnosis: { ...RAW_PROPOSAL.diagnosis, diagnosticConclusion: "Confirm with comfort@meridianfoods.com before proceeding." } });
  const result = checkStrategyProposalForKnownIdentity(proposal, { email: "comfort@meridianfoods.com" });
  assert.match(result.violation ?? "", /matched field: email/);
  assert.ok(result.identityFieldsChecked.includes("email"));
});

test("checkStrategyProposalForKnownIdentity: a proposal containing a known phone fails, with punctuation normalized like findViolation", () => {
  const proposal = cleanProposal({ diagnosis: { ...RAW_PROPOSAL.diagnosis, diagnosticConclusion: "Contact reachable at +233 24 412 3456 if needed." } });
  const result = checkStrategyProposalForKnownIdentity(proposal, { phone: "+233-24-412-3456" });
  assert.match(result.violation ?? "", /matched field: phone/);
});

test("checkStrategyProposalForKnownIdentity: a proposal containing a known contact name fails when contactName is supplied", () => {
  const proposal = cleanProposal({ diagnosis: { ...RAW_PROPOSAL.diagnosis, diagnosticConclusion: "Follow up with Comfort Agyare about the timeline." } });
  const result = checkStrategyProposalForKnownIdentity(proposal, { contactName: "Comfort Agyare" });
  assert.match(result.violation ?? "", /matched field: contactName/);
});

test("checkStrategyProposalForKnownIdentity: matching is case-insensitive, consistent with findViolation's existing semantics", () => {
  const proposal = cleanProposal({ executiveSummary: { ...RAW_PROPOSAL.executiveSummary, businessSituation: "comfort agyare is the primary contact." } });
  const result = checkStrategyProposalForKnownIdentity(proposal, { contactName: "Comfort Agyare" });
  assert.match(result.violation ?? "", /matched field: contactName/);
});

test("checkStrategyProposalForKnownIdentity: nested fields (workstreams, deliverables, arrays) are inspected, not just top-level fields", () => {
  const proposal = cleanProposal({
    proposedIntervention: {
      ...RAW_PROPOSAL.proposedIntervention,
      workstreams: [{ name: "Vendor onboarding", objective: "Loop in Comfort Agyare as the preferred contact.", activities: [], output: "", dependencies: [], acceptanceCriteria: [] }],
    },
  });
  const result = checkStrategyProposalForKnownIdentity(proposal, { contactName: "Comfort Agyare" });
  assert.match(result.violation ?? "", /matched field: contactName/);
});

test("checkStrategyProposalForKnownIdentity: an arbitrary unknown name is not falsely classified as a violation merely for being a name", () => {
  const proposal = cleanProposal({ diagnosis: { ...RAW_PROPOSAL.diagnosis, diagnosticConclusion: "Comparable to the approach a firm like Jonathan Osei Consulting might take." } });
  const result = checkStrategyProposalForKnownIdentity(proposal, { contactName: "Comfort Agyare" });
  assert.strictEqual(result.violation, null, "an unknown third-party name is out of scope for the bounded known-identity check");
});

test("checkStrategyProposalForKnownIdentity: only contactName present -- optional fields are not recorded as checked when absent", () => {
  const result = checkStrategyProposalForKnownIdentity(cleanProposal(), { contactName: "Comfort Agyare" });
  assert.deepStrictEqual(result.identityFieldsChecked, ["contactName"]);
  assert.ok(!result.identityFieldsChecked.includes("email"));
  assert.ok(!result.identityFieldsChecked.includes("phone"));
});

test("An incomplete AI-drafted proposal is held (not presented for approval) -- the deterministic completeness check overrides the AI's own JSON output", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const incompleteProposal = {
    ...RAW_PROPOSAL,
    proposedIntervention: { ...RAW_PROPOSAL.proposedIntervention, workstreams: [] },
    deliverables: [],
    successCriteria: [],
  };
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS, { target: "none" }, incompleteProposal);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked", "an incomplete proposal must be held, not presented for approval");
  assert.strictEqual(result.awaiting, "strategy_clarification");
  assert.strictEqual(result.strategy?.proposal, undefined, "no proposal should be adopted into state on a completeness failure");
  assert.strictEqual(result.strategy?.pendingApproval, undefined);
  const heldPatch = lastHandoffPatch(log);
  assert.strictEqual(heldPatch.properties.Status.select.name, "Held");
  assert.match(heldPatch.properties["Open Questions"].rich_text[0].text.content, /missing required section/i);
  assert.ok(!log.sentTexts.some((t) => /Strategy Proposal Ready for Review/i.test(t)), "the incomplete proposal must never reach the approval preview");
});

test("10. Approval creates the Strategy -> Finance Handoff and closes the Sales -> Strategy Handoff", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();
  // BD-8: closing the originating Handoff now routes through the generic
  // Result review gate, so the fixture carries a fully satisfied review
  // (the live manifest contract -> independent bound verdict -> Martin's
  // bound approval) and the test keeps asserting what it is about: the
  // closure happens once the approved proposal is transferred. The gate's
  // refusal cases live in resultReview.test.ts / handoffLifecycle.test.ts.
  await installSatisfiedResultReview(state, declaredResultContract(strategyManifest, "commit_diagnosis"), [{ kind: "strategy_proposal", ref: "fixture-proposal" }]);
  // The approval binds to the KIND of evidence the Result rests on (2026-11-14), so the fixture records the same kind the handler under test records.

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;

  const afterApproval = await handleInterventionApproval(env, afterPickup, proposalVersion, "approve");

  assert.strictEqual(afterApproval.stage, "awaiting_finance");
  assert.strictEqual(afterApproval.strategy?.approvalState, "APPROVED");
  assert.strictEqual(afterApproval.strategy?.pendingApproval, undefined);
  const created = log.handoffCreateBody;
  assert.ok(created, "the Strategy -> Finance Handoff must be created");
  const props = created.properties;
  assert.strictEqual(props["From Unit"].select.name, "Strategy");
  assert.strictEqual(props["From Hat"].rich_text[0].text.content, "Strategy Analyst");
  assert.strictEqual(props["To Unit"].select.name, "Finance");
  assert.strictEqual(props["To Hat"].rich_text[0].text.content, "Value-Based Pricing Assessor");
  assert.strictEqual(props.Status.select.name, "Pending");
  // The originating Sales -> Strategy Handoff must now be Closed.
  const originatingPatch = log.handoffPatchBodies.find((p) => p.properties?.Status?.select?.name === "Closed");
  assert.ok(originatingPatch, "the originating Handoff must be closed once the approved proposal is transferred");
  assert.strictEqual(afterApproval.pendingHandoffAutoCheck, true, "successful Strategy -> Finance Handoff creation must automatically invoke the existing /checkhandoffs path");
});

test("18. Strategy -> Finance carries the originating Handoff's tokens AND its canonical Sources -- the Entity/Matter pages those tokens resolve to, never a real name", async (t) => {
  const log = mockFetch(t, { entityToken: "E-47", matterToken: "M-12" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(afterPickup.entityToken, "E-47");
  assert.strictEqual(afterPickup.matterToken, "M-12");

  await handleInterventionApproval(env, afterPickup, afterPickup.strategy!.pendingApproval!.proposalVersion, "approve");

  const props = log.handoffCreateBody.properties;
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(props, "Entity_Token"),
    false,
    "the retired Handoff property is written nowhere",
  );
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, "Matter_Token"), false);
  // Identity travels as the opaque pair INSIDE Sources, followed by the
  // canonical Entity/Matter pages those tokens resolve to -- bare-id links
  // (never title slugs; slug text is identity-bearing and `Sources` is a
  // protected field). This upstream Handoff carried no canonical Call Notes
  // reference, so none is invented to fill the optional slot.
  const entries = props.Sources.rich_text;
  assert.strictEqual(entries[0].text.content, "token:entity:E-47");
  assert.ok(!entries[0].text.link, "a token entry is link-less rich text, never a page link");
  assert.strictEqual(entries[1].text.content, "token:matter:M-12");
  assert.ok(!entries[1].text.link);
  // The canonical Entity/Matter pages those tokens resolve to are NOT
  // rewritten as page links: the tokens themselves are the durable
  // transport, and every re-derivation would be a second reference to
  // disagree with the first.
  assert.deepStrictEqual(
    entries.slice(2),
    [],
    "nothing but the opaque pair travels -- a Finance Handoff identity is never restated as a page link",
  );
});

test("Sources forwarding: a Sources-enabled upstream Handoff's canonical Call Notes reference rides on to Finance -- the same exact page, re-validated first, and never its content", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
  });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);

  const afterPickup = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  await handleInterventionApproval(env, afterPickup, afterPickup.strategy!.pendingApproval!.proposalVersion, "approve");

  const props = log.handoffCreateBody?.properties;
  assert.ok(props, "the Finance Handoff must be created");
  assert.deepStrictEqual(
    props.Sources.rich_text.map((item: any) => item.text.content),
    [
      "token:entity:E-47",
      "token:matter:M-12",
      // The SAME canonical Call Notes page the upstream Handoff declared --
      // same exact page id, rebuilt in bare-id form so no title slug
      // (identity-bearing text, and `Sources` is a protected field) is
      // copied into this Handoff.
      `https://www.notion.so/${SOURCES_PAGE_ID}`,
    ],
    "the opaque pair, then the upstream Handoff's own validated Call Notes reference, forwarded",
  );
  assert.ok(
    props.Sources.rich_text.slice(0, 2).every((item: any) => !item.text.link),
    "the tokens travel as link-less rich text -- a token is never a page reference",
  );
  assert.ok(
    !props.Sources.rich_text.some((item: any) => item.text.link?.url?.startsWith("https://www.notion.so/token")),
    "no token is ever written as a canonical page link",
  );
  // Forwarded as a REFERENCE only: the canonical record's content never
  // travels into the Handoff, and the free-text Call_Notes_ID convention is
  // not duplicated beside the structural transport.
  const handoffText = [props.Reason, props["Verified Facts & Sources"], props["Required Next Action"]]
    .map((p: any) => p.rich_text.map((i: any) => i.text.content).join(""))
    .join("\n");
  assert.ok(!handoffText.includes(DEFAULT_CALL_NOTES_NOTE), "the Call Notes record's Note is never copied into the Handoff");
  assert.ok(!handoffText.includes("Call_Notes_ID"), "no free-text reference is written beside the canonical Sources reference");
});

test("buildStrategyFinanceHandoffSources: tokens that resolve to no canonical records throw -- a Finance Handoff identity is never fabricated", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  await assert.rejects(
    () => buildStrategyFinanceHandoffSources(env, fakeState({ entityToken: "", matterToken: "" })),
    /a Finance Handoff is never written without an established operational identity/,
  );
  assert.strictEqual(log.handoffCreateBody, null, "no Handoff is written when the canonical identity cannot be established");
});

test("buildStrategyFinanceHandoffSources: an upstream Sources declaration that fails re-validation throws -- an unverifiable Call Notes reference is never forwarded", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    // The canonical record is no longer in a readable lifecycle state, so
    // re-validation on the upstream route must refuse it.
    callNotesStatus: "Draft",
  });
  const env = fakeEnv();
  await assert.rejects(
    () => buildStrategyFinanceHandoffSources(env, fakeState({ entityToken: "E-47", matterToken: "M-12" })),
    /could not be validated/,
  );
  assert.strictEqual(log.handoffCreateBody, null, "no Handoff is written when the upstream reference cannot be re-validated");
});

test("26-29. Strategy -> Finance carries the complete curated Strategy boundary representation -- timeline, deliverables, scope, not merely a bare conclusion", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  await handleInterventionApproval(env, afterPickup, afterPickup.strategy!.pendingApproval!.proposalVersion, "approve");

  const items: { text: { content: string } }[] = log.handoffCreateBody.properties["Verified Facts & Sources"].rich_text;
  const factsText = items.map((i) => i.text.content).join("");
  assert.match(factsText, new RegExp(STRATEGY_BOUNDARY_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(factsText, new RegExp(STRATEGY_BOUNDARY_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const block = extractLabeledBlock(factsText, STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END)!;
  const rep = JSON.parse(block);
  assert.strictEqual(typeof rep.proposalId, "string");
  assert.strictEqual(rep.proposalVersion, 1);
  assert.ok(rep.executiveSummary.businessSituation);
  assert.ok(rep.executiveSummary.strategicProblem);
  assert.ok(rep.recommendedDirection.direction);
  assert.ok(rep.proposedIntervention.interventionName);
  assert.ok(rep.proposedIntervention.workstreams.length > 0);
  assert.ok(rep.deliverables.length > 0);
  assert.strictEqual(rep.timeline.status, "Indicative");
  assert.ok(rep.commercialScope.included.length > 0);
  assert.ok(rep.expectedBusinessEffect.intendedEffects.length > 0);
  assert.ok(rep.successCriteria.length > 0);
  // Deliberately excluded from the boundary representation -- stays Strategy-internal.
  assert.strictEqual(rep.businessContext, undefined);
  assert.strictEqual(rep.strategicRecommendation, undefined);
});

test("The Strategy boundary representation is not truncated at 1900 characters -- richTextLong chunks the full content", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  // RAW_PROPOSAL's own realistic prose already exceeds 1900 chars once
  // serialized as the curated boundary representation (confirmed directly:
  // the OLD formatter alone already produced 2192 chars from this exact
  // fixture) -- the richer boundary representation this task adds is larger
  // still, so this fixture is sufficient to prove no truncation occurs.
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  await handleInterventionApproval(env, afterPickup, afterPickup.strategy!.pendingApproval!.proposalVersion, "approve");

  const items: { text: { content: string } }[] = log.handoffCreateBody.properties["Verified Facts & Sources"].rich_text;
  assert.ok(items.length > 1, "content beyond a single 2,000-char rich-text item must be split, not truncated");
  const factsText = items.map((i) => i.text.content).join("");
  assert.ok(factsText.length > 1900, `expected the serialized boundary representation to exceed 1900 chars, got ${factsText.length}`);

  const block = extractLabeledBlock(factsText, STRATEGY_BOUNDARY_START, STRATEGY_BOUNDARY_END)!;
  const rep = JSON.parse(block); // throws if truncated mid-JSON -- proves the full block survived intact
  assert.ok(rep.diagnosis.causes.length > 0);
  assert.ok(rep.assumptions.length > 0);
  assert.ok(rep.risksAndConstraints.risks.length > 0 || rep.risksAndConstraints.constraints.length > 0);
});

/** An upstream determination that does NOT satisfy the value-evidence rule -- provenance complete, sufficiency absent. */
const INSUFFICIENT_COMMERCIAL_VALUE_BLOCK = serializeCommercialValueEvidenceBlock({
  determination: "Insufficient Evidence",
  evidenceText: "No numerical value connected to the business problem or opportunity has been established.",
  evidence: null,
});

test("Provenance gate: a Sales -> Strategy Handoff with NO Commercial Value Evidence block fails the Strategy proposal gate closed -- never presented, never routed to Finance", async (t) => {
  const log = mockFetch(t, {
    verifiedFacts:
      "Sales call notes: recurring client complaints about late delivery over the last two quarters, tied to a named warehouse capacity constraint.",
  });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked", "missing provenance must fail closed -- now already at pickup, before any AI call");
  assert.strictEqual(result.awaiting, "strategy_clarification");
  assert.strictEqual(result.strategy?.approvalState, undefined, "no approval request is staged without provenance");
  assert.strictEqual(result.strategy?.proposal, undefined, "the proposal is never adopted on a provenance failure");
  assert.strictEqual(result.strategy?.commercialValueEvidenceBlock, undefined);
  assert.strictEqual(log.handoffCreateBody, null, "no Strategy -> Finance Handoff is ever created");
  const message = log.sentTexts.join("\n");
  assert.match(message, /Strategy diagnosis held/, "the defect stops the pickup through the existing handleBlocked path");
  assert.match(message, /Commercial Value Evidence is not usable/, "the failure names the exact block that is missing");
  assert.match(message, /COMMERCIAL VALUE EVIDENCE/, "and the block's own marker, so the sender knows what to write");
  assert.ok(!log.sentTexts.some((t) => /Strategy Proposal Ready for Review/i.test(t)), "never presented -- the proposal-gate provenance check remains as defence in depth");
});

test("Provenance gate: a malformed Commercial Value Evidence block fails closed and names what could not be parsed -- never repaired, never ignored", async (t) => {
  const log = mockFetch(t, {
    verifiedFacts:
      `Sales call notes: recurring client complaints about late delivery over the last two quarters, tied to a named warehouse capacity constraint.\n\n` +
      `${COMMERCIAL_VALUE_EVIDENCE_START}\n{"determination": "Insufficient Evidence", "evidenceText": \n${COMMERCIAL_VALUE_EVIDENCE_END}`,
  });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.commercialValueEvidenceBlock, undefined, "an unparseable block is never carried as if it were valid");
  assert.match(result.strategy?.commercialValueEvidenceError ?? "", /not valid JSON/);
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(log.handoffCreateBody, null);
  assert.match(log.sentTexts.join("\n"), /not valid JSON/, "the gate reports the exact parse failure");
});

test("An upstream `Insufficient Evidence` determination does NOT fail the Strategy proposal gate -- the gate checks provenance, pricing sufficiency is Finance's call", async (t) => {
  const log = mockFetch(t, {
    verifiedFacts:
      `Sales call notes: recurring client complaints about late delivery over the last two quarters, tied to a named warehouse capacity constraint.\n\n` +
      INSUFFICIENT_COMMERCIAL_VALUE_BLOCK,
  });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(afterPickup.stage, "awaiting_intervention_approval", "Strategy may be approved even when nothing is quantified upstream");
  assert.ok(afterPickup.strategy?.pendingApproval, "Approval Needed is reached as usual");
  const carried = parseCommercialValueEvidenceBlock(afterPickup.strategy?.commercialValueEvidenceBlock ?? "");
  assert.ok(carried.ok, carried.ok ? "" : carried.reason);
  assert.strictEqual(carried.record.determination, "Insufficient Evidence", "the determination is carried as-is, unchanged by Strategy");

  // Strategy does not add a numerical-value requirement of its own: proposal
  // completeness is unaffected by the determination.
  assert.strictEqual(evaluateProposalCompleteness(afterPickup.strategy?.proposal!).valid, true);

  // And the approval still commits a Finance Handoff carrying both blocks.
  await handleInterventionApproval(env, afterPickup, afterPickup.strategy!.pendingApproval!.proposalVersion, "approve");
  const factsText = (log.handoffCreateBody.properties["Verified Facts & Sources"].rich_text as { text: { content: string } }[])
    .map((i) => i.text.content)
    .join("");
  assert.ok(factsText.includes(INSUFFICIENT_COMMERCIAL_VALUE_BLOCK), "the insufficient determination still travels downstream verbatim");
});

test("Strategy copies the upstream Commercial Value Evidence block byte-identically into the Finance Handoff, beside the unchanged Strategy boundary representation", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(afterPickup.strategy?.commercialValueEvidenceBlock, DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK, "pickup holds the sender's bytes");

  await handleInterventionApproval(env, afterPickup, afterPickup.strategy!.pendingApproval!.proposalVersion, "approve");

  const items: { text: { content: string } }[] = log.handoffCreateBody.properties["Verified Facts & Sources"].rich_text;
  const factsText = items.map((i) => i.text.content).join("");

  // Finance receives BOTH blocks.
  assert.ok(factsText.includes(DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK), "the Commercial Value Evidence block is copied byte-for-byte, never paraphrased or regenerated");
  const copied = extractLabeledBlock(factsText, COMMERCIAL_VALUE_EVIDENCE_START, COMMERCIAL_VALUE_EVIDENCE_END);
  assert.strictEqual(
    `${COMMERCIAL_VALUE_EVIDENCE_START}\n${copied}\n${COMMERCIAL_VALUE_EVIDENCE_END}`,
    DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK,
    "byte-equality of the carried block",
  );
  assert.ok(factsText.includes(STRATEGY_BOUNDARY_START) && factsText.includes(STRATEGY_BOUNDARY_END), "the approved Strategy boundary representation is present too");

  // Deterministic parse of what Finance will read -- no interpretation needed.
  const parsed = parseCommercialValueEvidenceBlock(factsText);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.reason);
  assert.strictEqual(parsed.record.determination, "Satisfied");
  assert.strictEqual(parsed.block, DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK);
});

test("A Strategy clarification preserves the upstream Commercial Value Evidence block when the evidence base came from approved Call Notes (order 2)", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const state = fakeState({
    handoffId: "handoff-1",
    stage: "strategy_clarification",
    awaiting: "strategy_clarification",
    strategy: { // Order-2 evidence base: the Handoff's own narrative carried only a
    // reference, so `strategyContext` holds the retrieved Call Notes text
    // and does NOT contain the block -- exactly the shape whose rewrite used
    // to delete it.
      context: "Fulfilment delays: recurring stockouts across the regional warehouse network.", commercialValueEvidenceBlock: DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK },
  });

  await handleStrategyClarification(env, state, "The board review is scheduled for the last week of the quarter.", STRATEGY_SKILLS);

  const patch = log.handoffPatchBodies.find((p) => p.properties?.["Verified Facts & Sources"]);
  assert.ok(patch, "the clarification requeues by rewriting Verified Facts & Sources");
  const facts = (patch.properties["Verified Facts & Sources"].rich_text as { text: { content: string } }[])
    .map((i) => i.text.content)
    .join("");
  assert.match(facts, /Additional detail: The board review is scheduled/);
  assert.ok(facts.includes(DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK), "the block is re-appended verbatim, so the next pickup's provenance gate still passes");
  const reparsed = parseCommercialValueEvidenceBlock(facts);
  assert.ok(reparsed.ok, reparsed.ok ? "" : reparsed.reason);
  assert.strictEqual(reparsed.block, DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK, "byte-identical after the rewrite");
});

test("30. Finance cannot receive an unapproved proposal -- never budget/WTP as the pricing basis", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  await handleInterventionApproval(env, afterPickup, afterPickup.strategy!.pendingApproval!.proposalVersion, "approve");

  const props = log.handoffCreateBody.properties;
  assert.match(props["Required Next Action"].rich_text[0].text.content, /redesign/i);
  assert.match(props["Required Next Action"].rich_text[0].text.content, /willingness-to-pay/i);
  for (const key of ["Quoted Price", "Price", "Quote"]) {
    assert.strictEqual(props[key], undefined, `Strategy must never set a pricing property (${key})`);
  }
});

test("11/21/22. Refine does not create a Finance Handoff, and a new proposal version increments proposalVersion", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;
  const originalProposalId = afterPickup.strategy!.proposal!.proposalId;
  const v1Attestation = afterPickup.strategy?.proposalTokenSafety;
  assert.strictEqual(v1Attestation?.proposalVersion, 1, "v1 must have its own attestation");

  const afterRefine = await handleInterventionApproval(env, afterPickup, proposalVersion, "refine");

  assert.strictEqual(afterRefine.stage, "strategy_refining");
  assert.strictEqual(afterRefine.awaiting, "strategy_refinement_reason");
  assert.strictEqual(afterRefine.strategy?.approvalState, "REFINEMENT_REQUESTED");
  assert.strictEqual(afterRefine.strategy?.pendingApproval, undefined, "the superseded approval identity must be cleared");
  assert.deepStrictEqual(afterRefine.strategy?.pendingRefinement, { proposalId: originalProposalId, proposalVersion }, "the refinement instruction must be bound to the exact proposal Martin was shown");
  assert.strictEqual(log.handoffCreateBody, null, "a refinement must never create a Finance Handoff");
  assert.ok(!log.handoffPatchBodies.some((p) => p.properties?.Status?.select?.name === "Closed"), "refinement must not close the originating Handoff -- the work session is retained");

  // Simulate Martin's refinement reasoning being submitted -- a new
  // proposal version must be produced FROM the existing proposal (same
  // lineage/proposalId, version incremented), and the old version preserved
  // as history. Note: afterRefine and afterPickup are the SAME mutated
  // state object (execute()'s handlers mutate and return the same
  // reference), so the prior proposalId must be captured before this call,
  // not read off afterPickup afterward.
  const afterRevision = await handleStrategyRefinement(env, afterRefine, "Consider a phased rollout instead.");
  assert.strictEqual(afterRevision.strategy!.proposal!.proposalVersion, 2, "refinement must increment proposalVersion");
  assert.strictEqual(afterRevision.strategy!.proposal!.proposalId, originalProposalId, "a revision keeps the same proposal lineage -- it is not a fresh proposal");
  assert.strictEqual(afterRevision.strategy?.proposalHistory?.length, 1, "the prior version must be preserved as historical context");
  assert.strictEqual(afterRevision.strategy?.proposalHistory![0].proposalId, originalProposalId, "the exact prior version must be what's preserved");
  assert.strictEqual(afterRevision.strategy?.proposalHistory![0].proposalVersion, 1, "the prior version's own version number must be preserved");
  assert.strictEqual(afterRevision.strategy?.pendingRefinement, undefined, "the consumed refinement binding must be cleared");
  assert.strictEqual(afterRevision.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL", "the revised proposal must re-enter the approval gate, never become approved by being generated");
  assert.strictEqual(afterRevision.strategy?.pendingApproval?.proposalVersion, 2, "the new approval request must be bound to the revised version");

  // v2 gets its OWN independent attestation -- never inherited from v1's,
  // per the "v1 must not authorize v2" requirement.
  const v2Attestation = afterRevision.strategy?.proposalTokenSafety;
  assert.strictEqual(v2Attestation?.proposalVersion, 2);
  assert.strictEqual(v2Attestation?.proposalId, originalProposalId);
  assert.notDeepStrictEqual(v2Attestation, v1Attestation, "v2's attestation must be its own, not a copy/reuse of v1's");
});

// ---------------------------------------------------------------------------
// Strategy Refinement boundary: Martin's free text is control input against
// the existing proposal, never business evidence merged into
// state.strategyContext. See handleStrategyRefinement's own doc comment.
// ---------------------------------------------------------------------------

test("SR1. Refinement text is NOT appended to state.strategyContext", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const contextBefore = afterPickup.strategy?.context;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;
  const afterRefine = await handleInterventionApproval(env, afterPickup, proposalVersion, "refine");

  const afterRevision = await handleStrategyRefinement(env, afterRefine, "Consider a phased rollout instead, and emphasise the digital channel.");

  assert.strictEqual(afterRevision.strategy?.context, contextBefore, "state.strategyContext must be completely unchanged by a refinement");
  assert.ok(!afterRevision.strategy?.context?.includes("phased rollout"), "the refinement instruction text must never appear inside strategyContext");
});

test("SR2. A refinement request containing 'Meridian Foods Ghana Ltd' does not contaminate Strategy business context", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const contextBefore = afterPickup.strategy?.context;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;
  const afterRefine = await handleInterventionApproval(env, afterPickup, proposalVersion, "refine");

  const afterRevision = await handleStrategyRefinement(env, afterRefine, "Use the same direction, but make it more suitable for Meridian Foods Ghana Ltd.");

  assert.strictEqual(afterRevision.strategy?.context, contextBefore, "strategyContext must be byte-for-byte unchanged");
  assert.ok(!afterRevision.strategy?.context?.includes("Meridian"), "the real company name must never enter strategyContext");
  assert.ok(!JSON.stringify(afterRevision.strategy?.proposalHistory ?? []).includes("Meridian"), "nor the preserved proposal history");
});

test("SR3. A refinement request containing 'Ama Mensah' does not contaminate Strategy business context", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const contextBefore = afterPickup.strategy?.context;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;
  const afterRefine = await handleInterventionApproval(env, afterPickup, proposalVersion, "refine");

  const afterRevision = await handleStrategyRefinement(env, afterRefine, "Loop in Ama Mensah's feedback -- she thinks the timeline is too slow.");

  assert.strictEqual(afterRevision.strategy?.context, contextBefore, "strategyContext must be byte-for-byte unchanged");
  assert.ok(!afterRevision.strategy?.context?.includes("Ama Mensah"), "the real person name must never enter strategyContext");
});

test("SR4. The existing Strategy Proposal remains the revision source -- the system prompt is grounded in it, not in re-diagnosis", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  let capturedSystem = "";
  env.AI = {
    run: async (_model: any, opts: any) => {
      const system = String(opts?.messages?.[0]?.content ?? "");
      if (system.includes("canonical operating procedure")) return { response: JSON.stringify(SUFFICIENT_DIAGNOSIS) };
      if (system.includes("Expand it into the COMPLETE Strategic Intervention Proposal")) return { response: JSON.stringify(RAW_PROPOSAL) };
      if (system.includes("revise this artifact")) {
        capturedSystem = system;
        return { response: JSON.stringify(RAW_PROPOSAL) };
      }
      throw new Error(`Unexpected AI call -- ${system.slice(0, 60)}`);
    },
  } as any;
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const originalProposal = afterPickup.strategy?.proposal!;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;
  const afterRefine = await handleInterventionApproval(env, afterPickup, proposalVersion, "refine");

  await handleStrategyRefinement(env, afterRefine, "Tighten the timeline.");

  // The pipeline's own pre-existing identity-protection step (ai/identityRedaction.ts,
  // unmodified by this change) rewrites "Martin" -> "[ENIG_OPERATOR]" in EVERY
  // outbound message, including this one -- the fixture proposal's own
  // acceptanceCriteria text ("Approved by Martin.") is redacted the same way
  // any other outbound content would be, so the embedded JSON is expected to
  // differ from the raw object by exactly that substitution. Comparing after
  // applying the identical redaction confirms the prompt is still grounded in
  // the existing proposal's substance, not a re-diagnosis.
  assert.ok(capturedSystem.includes(redactIdentityTerms(JSON.stringify(originalProposal))), "the revision prompt must be grounded in the exact existing proposal object");
  assert.ok(!capturedSystem.includes("canonical operating procedure"), "the revision call is not the diagnosis call");
});

test("SR5. A stale refinement request (proposal moved on since Refine was tapped) is rejected -- fail closed, no AI call, no mutation", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  let aiCalled = false;
  env.AI = {
    run: async () => {
      aiCalled = true;
      throw new Error("AI must not be called for a stale refinement request");
    },
  } as any;
  const currentProposal = { ...RAW_PROPOSAL, proposalId: "current-proposal-id", proposalVersion: 3 } as any;
  const state = fakeState({
    strategy: { proposal: currentProposal, // Bound to a DIFFERENT (older) proposal than what's now current --
    // simulates the proposal having moved on since Refine was tapped.
      pendingRefinement: { proposalId: "current-proposal-id", proposalVersion: 1 } },
  });

  const result = await handleStrategyRefinement(env, state, "Make it shorter.");

  assert.strictEqual(aiCalled, false, "a stale refinement request must never reach the AI");
  assert.deepStrictEqual(result.strategy?.proposal, currentProposal, "the current proposal must be completely untouched");
  assert.strictEqual(result.strategy?.pendingRefinement, undefined, "the stale binding must be cleared");
});

test("SR6. The revised proposal still requires Martin's Approve/Refine/Reject -- it is never approved merely by being generated", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;
  const afterRefine = await handleInterventionApproval(env, afterPickup, proposalVersion, "refine");

  const afterRevision = await handleStrategyRefinement(env, afterRefine, "Add a training workstream.");

  assert.strictEqual(afterRevision.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL");
  assert.ok(afterRevision.pendingActionSummary, "a fresh approval prompt with buttons must be presented");
  assert.ok(afterRevision.pendingActionSummary!.buttons.flat().some((b: any) => b.text.includes("Approve")));
});

test("SR7. Refinement does not write the raw instruction into Handoff Verified Facts & Sources", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;
  const afterRefine = await handleInterventionApproval(env, afterPickup, proposalVersion, "refine");

  await handleStrategyRefinement(env, afterRefine, "Reprioritise the workstreams for Meridian Foods Ghana Ltd specifically.");

  const factsWrites = log.handoffPatchBodies
    .map((p) => p.properties?.["Verified Facts & Sources"]?.rich_text?.[0]?.text?.content)
    .filter((c): c is string => typeof c === "string");
  for (const facts of factsWrites) {
    assert.ok(!facts.includes("Meridian"), "the refinement instruction must never reach Verified Facts & Sources");
    assert.ok(!facts.includes("Reprioritise the workstreams"), "the raw instruction text must never reach Verified Facts & Sources");
  }
});

test("12/25. Reject records the rejection, closes the current attempt, and creates no Finance Handoff", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const { proposalVersion } = afterPickup.strategy?.pendingApproval!;

  const afterReject = await handleInterventionApproval(env, afterPickup, proposalVersion, "reject");

  assert.strictEqual(afterReject.stage, "strategy_rejected");
  assert.strictEqual(afterReject.strategy?.approvalState, "REJECTED");
  assert.strictEqual(afterReject.strategy?.pendingApproval, undefined);
  assert.strictEqual(log.handoffCreateBody, null, "rejection must never create a Finance Handoff");
  const closedPatch = log.handoffPatchBodies.find((p) => p.properties?.Status?.select?.name === "Closed");
  assert.ok(closedPatch, "the current strategic attempt (originating Handoff) must be closed on rejection");
  assert.notStrictEqual(afterReject.pendingHandoffAutoCheck, true, "no Handoff was queued, so the /checkhandoffs continuation must not be invoked");
});

test("23. Old approval callback (superseded proposal version) cannot approve a revised proposal", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const proposalV2: StrategyProposal = {
    ...(RAW_PROPOSAL as any),
    proposalId: "current-proposal",
    proposalVersion: 2,
  };
  const state = fakeState({
    stage: "awaiting_intervention_approval",
    strategy: { approvalState: "AWAITING_INTERVENTION_APPROVAL", proposal: proposalV2, pendingApproval: {
      kind: "strategy_intervention",
      strategyWorkSessionId: "work_strat_1",
      proposalId: "current-proposal",
      proposalVersion: 2,
      decisionOptions: ["approve", "refine", "reject"],
    } },
  });

  // A callback carrying an OLD version (1) -- simulating a stale button
  // from before Refine produced v2. Only proposalVersion travels through
  // the actual Telegram callback (see the byte-limit test below), so this
  // is the operative staleness check.
  const result = await handleInterventionApproval(env, state, 1, "approve");

  assert.strictEqual(log.handoffCreateBody, null, "a version-mismatched callback must never create the Finance Handoff");
  assert.strictEqual(result.strategy?.pendingApproval?.proposalVersion, 2, "the current pending approval must remain untouched");
});

/** Titles of every Activity Log entry written so far. */
function activityLogTitles(log: FetchLog): string[] {
  return log.activityLogBodies.map((b) => String(b.properties?.Entry?.title?.[0]?.text?.content ?? ""));
}

test("Lifecycle guard: a WorkSession awaiting intervention approval is never picked up again, even when its Handoff is back at Pending (HO-86)", async (t) => {
  // The mock serves the Handoff as Pending -- exactly HO-86's state after a
  // manual Notion edit returned it to Pending while Proposal v1 was waiting.
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  env.AI = forbiddenAi();
  const proposalV1: StrategyProposal = { ...(RAW_PROPOSAL as any), proposalId: "proposal-v1", proposalVersion: 1 };
  const pendingV1 = {
    kind: "strategy_intervention" as const,
    strategyWorkSessionId: "work_strat_1",
    proposalId: "proposal-v1",
    proposalVersion: 1,
    decisionOptions: ["approve", "refine", "reject"] as Array<"approve" | "refine" | "reject">,
  };
  const state = fakeState({
    stage: "awaiting_intervention_approval",
    strategy: { approvalState: "AWAITING_INTERVENTION_APPROVAL", proposal: proposalV1, pendingApproval: pendingV1 },
  });
  const proposalBefore = structuredClone(state.strategy?.proposal);
  const pendingBefore = structuredClone(state.strategy?.pendingApproval);
  const historyBefore = structuredClone(state.strategy?.proposalHistory);

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  // forbiddenAi() throws on any AI call, so reaching here means none happened.
  assert.deepStrictEqual(result.strategy?.proposal, proposalBefore, "Proposal v1 is untouched");
  assert.strictEqual(result.strategy?.proposal?.proposalVersion, 1, "no version increment");
  assert.deepStrictEqual(result.strategy?.pendingApproval, pendingBefore, "the pending v1 approval is untouched");
  assert.deepStrictEqual(result.strategy?.proposalHistory, historyBefore, "proposal history is untouched");
  assert.strictEqual(result.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL", "approval state unchanged");
  assert.strictEqual(result.stage, "awaiting_intervention_approval", "stage unchanged");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis ran");
  assert.deepStrictEqual(log.handoffPatchBodies, [], "no claim (Pending -> Picked-up) and no other Handoff write -- the Status is left exactly as found");
  assert.strictEqual(log.sentButtons.length, 0, "no new approval request is sent");

  const titles = activityLogTitles(log);
  assert.ok(!titles.some((tt) => tt.startsWith("Strategy Proposal")), "no Strategy Proposal is created or revised");
  assert.ok(!titles.some((tt) => tt.startsWith("Strategy picked up request")), "the normal pickup entry is never written");
  const refusal = log.activityLogBodies.find((b) => String(b.properties?.Entry?.title?.[0]?.text?.content ?? "").startsWith("Strategy pickup refused — proposal already awaiting"));
  assert.ok(refusal, `the refusal is logged (got: ${titles.join(" | ")})`);
  assert.strictEqual(refusal.properties?.Type?.select?.name, "Blocker");
  const rationale = String(refusal.properties?.["Decision Rationale"]?.rich_text?.[0]?.text?.content ?? "");
  assert.match(rationale, /AWAITING_INTERVENTION_APPROVAL/);
  assert.match(rationale, /governed Refine path/);
});

test("Lifecycle guard: REFINEMENT_REQUESTED also refuses re-pickup, and explicit Refine still produces v2 and returns to AWAITING_INTERVENTION_APPROVAL", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);

  // A real first pickup produces v1 and enters the approval gate.
  const afterPickup = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(afterPickup.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL");
  const v1Id = afterPickup.strategy!.proposal!.proposalId;

  // Martin taps Refine on v1.
  const afterRefine = await handleInterventionApproval(env, afterPickup, 1, "refine");
  assert.strictEqual(afterRefine.strategy?.approvalState, "REFINEMENT_REQUESTED");
  const refinementBefore = structuredClone(afterRefine.strategy?.pendingRefinement);

  // The Handoff is (still) served as Pending -- a re-pickup in this state is refused.
  env.AI = forbiddenAi();
  const patchesBefore = log.handoffPatchBodies.length;
  const afterRepickup = (await handlePickup(env, afterRefine, STRATEGY_SKILLS)).state;
  assert.strictEqual(afterRepickup.strategy?.approvalState, "REFINEMENT_REQUESTED", "refinement state unchanged");
  assert.strictEqual(afterRepickup.strategy?.proposal?.proposalVersion, 1, "no version increment from a pickup");
  assert.deepStrictEqual(afterRepickup.strategy?.pendingRefinement, refinementBefore, "the Refine binding is untouched");
  assert.strictEqual(afterRepickup.awaiting, "strategy_refinement_reason", "still waiting for Martin's refinement text");
  assert.strictEqual(log.handoffPatchBodies.length, patchesBefore, "no claim and no Handoff write");
  assert.ok(activityLogTitles(log).some((tt) => tt.startsWith("Strategy pickup refused — proposal already awaiting")), "the refusal is logged");

  // The governed Refine path still produces v2 and returns to the approval gate.
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const afterRevision = await handleStrategyRefinement(env, afterRepickup, "Consider a phased rollout instead.");
  assert.strictEqual(afterRevision.strategy!.proposal!.proposalVersion, 2, "Refine increments the version");
  assert.strictEqual(afterRevision.strategy!.proposal!.proposalId, v1Id, "same proposal lineage");
  assert.strictEqual(afterRevision.strategy?.proposalHistory?.[0]?.proposalVersion, 1, "v1 preserved as history");
  assert.strictEqual(afterRevision.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL", "v2 re-enters the approval gate");
  assert.strictEqual(afterRevision.strategy?.pendingApproval?.proposalVersion, 2);
  assert.ok(activityLogTitles(log).some((tt) => tt.startsWith("Strategy Proposal revised (v2)")), "v2 is logged as a revision, not a fresh proposal");
});

test("24. Stale approval callback (wrong stage) does not mutate current work", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  const state = fakeState({ stage: "delivered", strategy: { approvalState: undefined, pendingApproval: undefined } });

  const result = await handleInterventionApproval(env, state, 1, "approve");

  assert.strictEqual(result.stage, "delivered", "stage must not change on a stale callback");
  assert.strictEqual(log.handoffCreateBody, null);
});

test("17. A callback for a completed/superseded session (no matching pendingStrategyApproval at all) is a no-op", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  // Simulates a callback arriving after the session moved on (e.g. already
  // approved and awaiting Finance) -- pendingStrategyApproval/strategyProposal
  // are already cleared, so there is nothing for any version number to match.
  const state = fakeState({
    stage: "awaiting_finance",
    strategy: { approvalState: "APPROVED", proposal: undefined, pendingApproval: undefined },
  });

  const result = await handleInterventionApproval(env, state, 1, "approve");

  assert.strictEqual(log.handoffCreateBody, null, "a callback for a completed/superseded session must never create the Finance Handoff");
  assert.strictEqual(result.stage, "awaiting_finance", "the completed session's state must not be disturbed");
});

test("Telegram callback_data byte-limit regression: every strategy-proposal button stays within Telegram's hard 64-byte limit", async (t) => {
  mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  // A realistic-length workId (crypto.randomUUID() shape, 36 chars) -- the
  // actual production failure this test guards against: the prior
  // callback_data format embedded a second full UUID (proposalId)
  // alongside workId and silently exceeded 64 bytes, causing Telegram to
  // reject the entire message (buttons included) with no visible error.
  const state = fakeState({ workId: "a1b2c3d4-e5f6-47a8-89ab-cdef01234567" });

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.ok(result.strategy?.pendingApproval, "a pendingStrategyApproval must be set for this test to be meaningful");

  const buttonRows = state.pendingActionSummary!.buttons;
  for (const row of buttonRows) {
    for (const button of row) {
      const byteLength = Buffer.byteLength(button.callback_data, "utf8");
      assert.ok(byteLength <= 64, `callback_data "${button.callback_data}" is ${byteLength} bytes, exceeding Telegram's 64-byte limit`);
    }
  }
});

test("Marketing-specific work is routed to Marketing when there is no recommendation yet (not absorbed by Strategy)", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS, { target: "marketing", reason: "Positioning decision needed." });
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(afterPickup.strategy!.pendingHandoff!.unit, "Marketing");
  assert.strictEqual(afterPickup.strategy!.pendingHandoff!.hat, "Marketing Strategist");

  const afterApproval = await handleStrategyHandoffApproval(env, afterPickup, true);
  const props = log.handoffCreateBody.properties;
  assert.strictEqual(props["To Unit"].select.name, "Marketing");
  assert.deepStrictEqual(
    props.Sources.rich_text.map((item: any) => item.text.content),
    ["token:entity:E-47", "token:matter:M-12"],
    "the downstream Handoff's identity is the opaque pair inside its Sources -- no token property is written",
  );
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, "Entity_Token"), false, "the retired Handoff property is written nowhere");
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, "Matter_Token"), false);
  assert.strictEqual(afterApproval.pendingHandoffAutoCheck, true, "successful Strategy -> downstream Handoff creation must automatically invoke the existing /checkhandoffs path");
});

test("Strategy -> downstream: a failed Handoff creation must not invoke the /checkhandoffs continuation", async (t) => {
  mockFetch(t, {}); // baseline mock, then override POST /pages to fail for this test
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS, { target: "marketing", reason: "Positioning decision needed." });
  const state = fakeState();
  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: any) => {
    const urlStr = String(url);
    if (urlStr.endsWith("/pages") && init?.method === "POST") {
      const body = JSON.parse(init.body);
      if (body.parent?.data_source_id === "handoffs-ds") {
        return new Response("simulated failure", { status: 500 });
      }
    }
    return originalFetch(url, init);
  }) as typeof fetch;
  try {
    const afterApproval = await handleStrategyHandoffApproval(env, afterPickup, true);
    assert.notStrictEqual(afterApproval.pendingHandoffAutoCheck, true, "a failed Handoff creation must not invoke the /checkhandoffs continuation");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Missing-evidence work is NOT routed anywhere: a 'research' target resolves to no route, so the diagnosis stays blocked rather than reaching a retired Unit", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  // Research & Intelligence is retired and no owning Action/runtime path has
  // been designed for evidence recovery. Even if a (misbehaving) classifier
  // returned "research", it is not a key in HANDOFF_ROUTES, so nothing is
  // proposed and no Handoff is ever created.
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS, { target: "research", reason: "Regional logistics capacity evidence needed." });
  const state = fakeState();

  const afterPickup = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(afterPickup.strategy?.pendingHandoff, undefined, "no downstream Handoff may be proposed for a missing-evidence diagnosis");
  assert.strictEqual(log.handoffCreateBody, null, "and none may be written");
});

test("39. The generic downstream classifier can never route to Finance -- Finance is reachable only via the Approve gate", async (t) => {
  const log = mockFetch(t);
  const env = fakeEnv();
  // Even if a (misbehaving) classifier returned "finance", it isn't a key
  // in HANDOFF_ROUTES any more, so no route resolves and nothing is proposed.
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS, { target: "finance", reason: "should be impossible" });
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.pendingHandoff, undefined);
  assert.strictEqual(log.handoffCreateBody, null);
});

test("formatDiagnosisForHandoff includes the full reasoning chain, not just the conclusion", () => {
  const text = formatDiagnosisForHandoff(SUFFICIENT_DIAGNOSIS);
  assert.match(text, /Symptom:/);
  assert.match(text, /Problem:/);
  assert.match(text, /Cause:/);
  assert.match(text, /Constraint:/);
  assert.match(text, /Consequence:/);
  assert.match(text, /Recommended direction:/);
  assert.match(text, /Rationale:/);
});

test("36/37/38. Closed-context protections remain intact -- missing Entity_Token blocks before any AI call", async (t) => {
  mockFetch(t, { entityToken: "" });
  const env = fakeEnv();
  env.AI = forbiddenAi();
  const state = fakeState();

  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis should have been attempted");
});

test("Missing Telegram stream configuration fails closed rather than throwing", async (t) => {
  mockFetch(t);
  const env = fakeEnv({ TELEGRAM_GROUP_CHAT_ID: undefined, WORKSPACE_TOPIC_ID: undefined });
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);
  const state = fakeState();

  // Must not throw even though every sendWorkspaceHatMessage call in the
  // pipeline will fail closed (return undefined) for lack of stream config.
  const result = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
});

test("Material events use the existing logActivity mechanism", async (t) => {
  const originalFetch = globalThis.fetch;
  const logEntries: any[] = [];
  globalThis.fetch = (async (url: string, init?: any) => {
    const urlStr = String(url);
    const method = init?.method ?? "GET";
    if (urlStr.includes("api.telegram.org")) return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    if (urlStr.endsWith("/pages/handoff-1") && method === "GET") {
      return new Response(
        JSON.stringify({
          id: "handoff-1",
          url: "https://notion.so/handoff-1",
          parent: { type: "data_source_id", data_source_id: "handoffs-ds" },
          properties: {
            Status: { select: { name: "Pending" } },
            // Production-shaped evidence: the situation, the Commercial
            // Value Evidence block Sales writes at creation, and a Passed
            // source-boundary marker bound to these very tokens -- so the
            // pickup's fail-fast checks pass and this test still exercises
            // exactly what it means to: the material events themselves.
            "Verified Facts & Sources": { rich_text: [{ plain_text: `Some documented situation with evidence.\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}` }] },
            Reason: {
              rich_text: [
                {
                  plain_text: `Commercial fit approved for M-1. Entry type: inbound_enquiry.\n${buildSourceBoundaryMarker(
                    { entityToken: "E-1", matterToken: "M-1" },
                    "Passed",
                    ["entityName", "matterName"],
                  )}`,
                },
              ],
            },
            // Identity is the opaque pair inside Sources.
            Sources: {
              rich_text: [
                { type: "text", text: { content: "token:entity:E-1", link: null }, plain_text: "token:entity:E-1", href: null },
                { type: "text", text: { content: "token:matter:M-1", link: null }, plain_text: "token:matter:M-1", href: null },
              ],
            },
            "From Unit": { select: { name: "Sales" } },
            "To Unit": { select: { name: "Strategy" } },
          },
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/handoff-1") && method === "PATCH") return new Response(JSON.stringify({ id: "handoff-1", url: "x", parent: { type: "data_source_id", data_source_id: "handoffs-ds" }, properties: {} }), { status: 200 });
    if (urlStr.includes("/blocks/") && urlStr.includes("/children") && method === "GET") {
      return new Response(JSON.stringify({ results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: "Gov." }] } }] }), { status: 200 });
    }
    if (urlStr.endsWith("/pages") && method === "POST") {
      const body = JSON.parse(init.body);
      if (body.parent?.data_source_id === "activity-log-ds") logEntries.push(body.properties);
      return new Response(JSON.stringify({ id: "p", url: "x", properties: {} }), { status: 200 });
    }
    if (urlStr.endsWith("/data_sources/matters-ds/query") && method === "POST") {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "matter-page-1",
              url: "https://notion.so/matter-page-1",
              parent: { type: "data_source_id", data_source_id: "matters-ds" },
              properties: {
                Matter_ID: { unique_id: { prefix: "M", number: 1 } },
                Entity: { relation: [{ id: "entity-page-1" }] },
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (urlStr.endsWith("/pages/entity-page-1") && method === "GET") {
      return new Response(JSON.stringify({ id: "entity-page-1", url: "x", parent: { type: "data_source_id", data_source_id: "entity-ds" }, properties: { Entity_ID: { unique_id: { prefix: "E", number: 1 } } } }), { status: 200 });
    }
    if (urlStr.endsWith("/pages/matter-page-1") && method === "GET") {
      // See the first mock's equivalent: updatePage resolves a governed page's
      // target from its real parent before dispatching, so the Matter page has
      // to be readable as well as writable.
      return new Response(JSON.stringify({ id: "matter-page-1", url: "x", parent: { type: "data_source_id", data_source_id: "matters-ds" }, properties: { Matter_ID: { unique_id: { prefix: "M", number: 1 } }, Entity: { relation: [{ id: "entity-page-1" }] } } }), { status: 200 });
    }
    if (urlStr.endsWith("/pages/matter-page-1") && method === "PATCH") {
      return new Response(JSON.stringify({ id: "matter-page-1", url: "x", parent: { type: "data_source_id", data_source_id: "matters-ds" }, properties: {} }), { status: 200 });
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

    throw new Error(`Unexpected fetch: ${method} ${urlStr}`);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);
  const state = fakeState();
  await handlePickup(env, state, STRATEGY_SKILLS);

  assert.ok(logEntries.length >= 2, "pickup and completion must both be logged");
  for (const entry of logEntries) {
    assert.ok(entry.Entry, "every log entry must have an Entry");
    assert.ok(entry.Type, "every log entry must have a Type");
    assert.ok(entry.Area, "every log entry must have an Area");
    assert.ok(entry.Outcome, "every log entry must have an Outcome");
  }
});

// ---------------------------------------------------------------------------
// handleDirectRequest / handleDirectRequestClarification -- the
// direct_request origination path (Migration path Step 4): a fresh
// diagnosis Martin starts directly from chat, with no upstream Handoff.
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
    workId: "work_direct_1",
    chatId: 1,
    unit: "Strategy",
    hat: "Strategy Analyst",
    actionName: "diagnose",
    stage: "awaiting_pickup",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

test("handleDirectRequest resolves an explicit Matter token, runs the shared diagnosis pipeline, and marks entryType direct_request", async (t) => {
  mockDirectRequestFetch(t);
  const env = fakeEnv();
  // NO_RECOMMENDATION_DIAGNOSIS, not SUFFICIENT_DIAGNOSIS: a recommended
  // direction routes into developStrategyProposal's own
  // checkStrategyProposalForKnownIdentity gate, which requires a
  // Sales-sourced strategySourceBoundaryAttestation -- direct-entry work
  // has none, so it correctly holds there (see the dedicated test below).
  // This test proves origination into the shared diagnosis pipeline
  // itself, the actual scope of this step.
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Strategy, diagnose MAT-20: recurring delivery complaints for this account.", STRATEGY_SKILLS);

  assert.strictEqual(result.entryType, "direct_request");
  assert.strictEqual(result.matterToken, "MAT-20");
  assert.strictEqual(result.entityToken, "E-7");
  assert.ok(result.strategy?.question, "the strategic question must be populated from Martin's own text");
  assert.strictEqual(result.stage, "delivered", "a diagnosis with no recommendation must complete, not hold");
});

test("handleDirectRequest: a diagnosis WITH a recommended direction reaches an approvable Strategy Proposal -- direct_request sets entityName/matterName to the tokens themselves and is exempt from the Sales-sourced source-boundary attestation (nothing to attest to with no Handoff)", async (t) => {
  mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS);
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Strategy, diagnose MAT-20: recurring delivery complaints for this account.", STRATEGY_SKILLS);

  assert.strictEqual(result.entryType, "direct_request");
  assert.strictEqual(result.matterToken, "MAT-20");
  assert.strictEqual(result.entityName, result.entityToken, "entityName is the token itself, never a real name");
  assert.strictEqual(result.matterName, result.matterToken, "matterName is the token itself, never a real name");
  assert.ok(result.strategy?.pendingApproval, "must reach the approval gate, not be held");
  assert.strictEqual(result.strategy?.pendingApproval?.decisionOptions.includes("approve"), true);
});

test("handleDirectRequest: a Proposal that genuinely mentions its own Matter token in its content is NOT false-positive-blocked -- regression test for the risk introduced by setting entityName/matterName to the token", async (t) => {
  mockDirectRequestFetch(t);
  const env = fakeEnv();
  const proposalMentioningOwnToken = {
    ...RAW_PROPOSAL,
    strategicChallenge: { ...RAW_PROPOSAL.strategicChallenge, observedSituation: "Recurring delivery complaints for MAT-20 stem from inconsistent handoff between warehouse and dispatch." },
  };
  env.AI = fakeAi(SUFFICIENT_DIAGNOSIS, undefined, proposalMentioningOwnToken);
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Strategy, diagnose MAT-20: recurring delivery complaints for this account.", STRATEGY_SKILLS);

  assert.ok(result.strategy?.pendingApproval, "a Proposal mentioning its own token must still be presented, not blocked as a false identity leak");
});

test("handleDirectRequest fails closed with a clarifying message when no Matter token is present -- never guesses which Matter", async (t) => {
  const { sentTexts } = mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = forbiddenAi();
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Strategy, we have recurring delivery complaints for this account.", STRATEGY_SKILLS);

  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_direct_request_matter");
  assert.strictEqual(result.entryType, undefined, "must never proceed without a resolved Matter");
  assert.ok(sentTexts.some((m) => m.includes("Which Matter")), "must ask Martin to name the Matter rather than guessing");
});

test("handleDirectRequest fails closed when the token in the text doesn't resolve to any real Matter", async (t) => {
  const { sentTexts } = mockDirectRequestFetch(t, { matterFound: false });
  const env = fakeEnv();
  env.AI = forbiddenAi();
  const state = fakeDirectRequestState();

  const result = await handleDirectRequest(env, state, "Strategy, diagnose MAT-999: this Matter doesn't exist.", STRATEGY_SKILLS);

  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_direct_request_matter");
  assert.ok(sentTexts.some((m) => m.includes("Which Matter")), "an unresolvable token must fail closed exactly like a missing one, never guess");
});

test("handleDirectRequestClarification re-attempts resolution against Martin's follow-up text", async (t) => {
  mockDirectRequestFetch(t);
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);
  const state = fakeDirectRequestState({ stage: "strategy_blocked", awaiting: "strategy_direct_request_matter" });

  const result = await handleDirectRequestClarification(env, state, "It's MAT-20, sorry -- recurring delivery complaints.", STRATEGY_SKILLS);

  assert.strictEqual(result.matterToken, "MAT-20");
  assert.strictEqual(result.entityToken, "E-7");
  assert.strictEqual(result.stage, "delivered", "supplying the token on follow-up must unblock and complete the request");
});


/**
 * Composable-Skills composition tests (ENIG Core Structure v3.0): plan once,
 * run in parallel, synthesize once.
 *
 * Strategy is ONE organizational Hat; the specialist domains are Skills that
 * a single plan may name; every Skill reaches execution only through the
 * generic Registry (the set is resolved from the manifest's own
 * `skill_requirements`, exactly as production resolves it). These replace the
 * sequential-cycle tests (one move per Skill, invocation cap, retry rule):
 * there is no loop left for those rules to bound.
 *
 * `strategy.specialist_selection` / `business_diagnosis` / `brand_diagnosis` /
 * `communication_diagnosis` / `specialist_synthesis` are classified
 * business_sensitive/TOKEN_SAFE_RUNTIME in PRODUCTION_TASK_SENSITIVITY/
 * PRODUCTION_OUTBOUND_POLICY (see policy.ts), so the composition genuinely
 * runs against the real production policy tables here -- no test-time policy
 * override is needed or used.
 */
type PlanEntry = { skillId: string; question?: string };

type CycleScript = {
  /** The planning call's `plan`. Defaults to an empty plan (no Skill needed). "throw" simulates a provider failure. */
  plan?: PlanEntry[] | "throw";
  /** Overrides the whole planning response, for malformed-plan cases. */
  planResponse?: unknown;
  /** Per-Skill responses, keyed by Skill id. Defaults to a completed finding. */
  skills?: Record<string, unknown | "throw">;
  synthesis?: unknown;
  diagnosis?: unknown;
  routing?: unknown;
  proposal?: unknown;
};

interface RecordedCall {
  kind: "plan" | "skill" | "synthesis" | "diagnosis" | "routing" | "proposal";
  skillId?: string;
  prompt: string;
}

/** Same dispatch as fakeAi, plus the composition's own steps -- and a record of every call, so prompts are assertable. */
function fakeAiCycle(script: CycleScript): { ai: Ai; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const defaultSkillFinding = (skillId: string) => ({
    sufficient: true,
    finding: `${skillId} established a bounded domain finding.`,
    evidenceLimitation: `${skillId} could not establish cost or market size from the evidence given.`,
    implication: `${skillId} implies the open question is the binding constraint.`,
    unresolvedQuestion: `What does ${skillId} still need to know?`,
  });
  const ai = {
    run: async (_model: any, opts: any) => {
      const system = String(opts?.messages?.[0]?.content ?? "");
      const all = JSON.stringify(opts?.messages ?? []);
      const respond = (val: unknown) => {
        if (val === "throw") throw new Error("simulated provider failure");
        return { response: JSON.stringify(val) };
      };

      if (system.includes("This call plans the diagnosis once")) {
        calls.push({ kind: "plan", prompt: all });
        if (script.planResponse !== undefined) return respond(script.planResponse);
        if (script.plan === "throw") throw new Error("simulated Strategy Analysis provider failure");
        const plan = (script.plan ?? []).map((p) => ({ skillId: p.skillId, question: p.question ?? `what does ${p.skillId} establish about the open question?` }));
        return respond({ interpretation: "the evidence leaves the binding constraint open", plan, rationale: "these domains of judgment are required" });
      }

      const skillMatch = system.match(/applying one bounded Strategy Skill: `([^`]+)`/);
      if (skillMatch) {
        const skillId = skillMatch[1];
        calls.push({ kind: "skill", skillId, prompt: all });
        return respond(script.skills?.[skillId] ?? defaultSkillFinding(skillId));
      }

      if (system.includes("reconciling the bounded Strategy Skill findings")) {
        calls.push({ kind: "synthesis", prompt: all });
        return respond(script.synthesis ?? { sufficient: true, synthesizedContext: "reconciled findings" });
      }
      if (system.includes("canonical operating procedure")) {
        calls.push({ kind: "diagnosis", prompt: all });
        return respond(script.diagnosis ?? NO_RECOMMENDATION_DIAGNOSIS);
      }
      if (system.includes("Expand it into the COMPLETE Strategic Intervention Proposal")) {
        calls.push({ kind: "proposal", prompt: all });
        return respond(script.proposal ?? RAW_PROPOSAL);
      }
      if (system.includes("next responsibility belongs to another Unit")) {
        calls.push({ kind: "routing", prompt: all });
        return respond(script.routing ?? { target: "none" });
      }
      throw new Error(`Unexpected AI call in composition test -- system prompt: ${system.slice(0, 120)}`);
    },
  } as any;
  return { ai, calls };
}

const COMPLETED_SKILL_FINDING = {
  sufficient: true,
  finding: "Fulfilment capacity has not scaled with demand for two quarters.",
  evidenceLimitation: "No cost or vendor-capacity figures were supplied.",
  implication: "The binding constraint appears commercial rather than brand.",
  unresolvedQuestion: "What is the cost of adding capacity?",
};

const FAILED_BUSINESS_FINDING = { sufficient: false, blockedReason: "the supplied evidence cannot support a defensible business finding" };

const BUSINESS_AND_BRAND: PlanEntry[] = [
  { skillId: "business_strategy", question: "is the commercial model the binding constraint?" },
  { skillId: "brand_strategy", question: "is positioning implicated in the perception symptom?" },
];

test("Skills: Strategy's diagnose Action resolves exactly its declared Strategy Skill set through the generic Registry -- research_signal is not declared", async () => {
  assert.deepStrictEqual(
    STRATEGY_SKILLS.declared,
    ["strategy_analysis", "brand_strategy", "business_strategy", "communication_strategy"],
    "the multi-Skill Responsibility declares the planning/synthesis Skill and the three bounded domain Skills -- no Skill is duplicated and none is mandatory",
  );
  assert.ok(!STRATEGY_SKILLS.declared.includes("research_signal"), "a client's facts come from the approved Call Notes record, never web research; Strategy does not declare research_signal");
  // Resolved content is the Registry's own verified package, not something
  // the handler built -- the same call production makes at the execution
  // boundary.
  assert.match(STRATEGY_SKILLS.get("strategy_analysis").content, /planning and synthesis discipline/);
  assert.strictEqual(STRATEGY_SKILLS.get("strategy_analysis").version, "2.0.0");
  assert.match(STRATEGY_SKILLS.get("strategy_analysis").content, /Judge sufficiency for the diagnosis, not for completeness/);
  // There is no mandatory primary Skill: every one of them is optional
  // methodology, and a plan may follow none at all (asserted below).
  assert.strictEqual(strategyManifest.hats["Strategy Analyst"].actions.filter((a) => a.skill_requirements?.length).length, 1);
});

test("Skills: Strategy remains ONE organizational Hat -- the specialist Hats are not registered and can never be addressed or switched to", () => {
  assert.deepStrictEqual(Object.keys(strategyManifest.hats), ["Strategy Analyst"]);
  const strategyHats = ALL_HATS.filter((h) => h.unit === "Strategy");
  assert.deepStrictEqual(strategyHats.map((h) => h.name), ["Strategy Analyst"], "Strategy owns exactly one Hat");
  for (const retired of ["Business Strategist", "Brand Strategist", "Communication Strategist"]) {
    assert.ok(!ALL_HATS.some((h) => h.name === retired), `${retired} must no longer exist as a Hat`);
  }
  // Marketing Strategist stays exclusively Marketing's, as before.
  assert.ok(!ALL_HATS.some((h) => h.name === "Marketing Strategist" && h.unit === "Strategy"));
});

test("Skills: no composition call is ever addressed as a specialist Hat -- the Strategy Analyst stays the single accountable actor", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({ plan: BUSINESS_AND_BRAND });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.strictEqual(result.hat, "Strategy Analyst", "Hat switching must never happen -- the accountable Hat is unchanged");
  assert.ok(calls.some((c) => c.kind === "skill"), "the Skills genuinely ran");
  for (const call of calls) {
    for (const retired of ["Business Strategist Hat", "Brand Strategist Hat", "Communication Strategist Hat"]) {
      assert.ok(!call.prompt.includes(retired), `no composition call may be addressed as the retired ${retired}`);
    }
  }
  // The composition steps are Skill methodology only -- none of them fetches
  // or follows a Hat Definition. (The unchanged core-diagnosis step still
  // does, and still should: it is the Strategy Analyst's own governance.)
  for (const call of calls.filter((c) => c.kind === "plan" || c.kind === "skill" || c.kind === "synthesis")) {
    assert.ok(!call.prompt.includes("Hat Definition"), "a Strategy Skill is methodology, not a fetched Hat Definition");
  }
});

test("plan: one planned Strategy Skill runs and the diagnosis finishes", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({
    plan: [{ skillId: "brand_strategy", question: "is positioning the real constraint?" }],
    skills: { brand_strategy: COMPLETED_SKILL_FINDING },
  });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.skillFindings?.length, 1);
  assert.strictEqual(result.strategy?.skillFindings?.[0].skillId, "brand_strategy");
  assert.strictEqual(result.strategy?.skillFindings?.[0].status, "completed");
  assert.strictEqual(result.strategy?.skillCycleUnavailable, undefined, "a Skill genuinely ran -- this must never read as a no-Skill/unavailable state");
  assert.strictEqual(result.stage, "delivered", "synthesis folded into context, core diagnosis still completes normally");
  assert.deepStrictEqual(calls.filter((c) => c.kind === "skill").map((c) => c.skillId), ["brand_strategy"], "exactly one Skill was invoked");
});

test("plan: Strategy Analysis plans exactly once; the planned Skills each run once, independently, and their findings keep the plan's order", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({
    plan: [
      { skillId: "business_strategy", question: "is the commercial model the binding constraint?" },
      { skillId: "brand_strategy", question: "is the perception symptom a positioning problem?" },
      { skillId: "communication_strategy", question: "does the proposal material communicate capability?" },
    ],
    skills: { business_strategy: COMPLETED_SKILL_FINDING },
  });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(calls.filter((c) => c.kind === "plan").length, 1, "one planning decision -- no move-by-move loop");
  assert.deepStrictEqual(
    result.strategy?.skillFindings?.map((f) => f.skillId),
    ["business_strategy", "brand_strategy", "communication_strategy"],
    "recorded in the plan's order",
  );
  assert.deepStrictEqual(
    calls.filter((c) => c.kind === "skill").map((c) => c.skillId).sort(),
    ["brand_strategy", "business_strategy", "communication_strategy"],
    "each planned Skill runs exactly once",
  );
  const brandCall = calls.find((c) => c.kind === "skill" && c.skillId === "brand_strategy")!;
  assert.ok(brandCall.prompt.includes("is the perception symptom a positioning problem?"), "each Skill is handed its own planned question");
  assert.ok(
    !brandCall.prompt.includes("Fulfilment capacity has not scaled with demand for two quarters."),
    "a Skill never sees another Skill's finding -- they run independently against the same evidence",
  );
  const kinds = calls.map((c) => c.kind);
  assert.strictEqual(kinds.indexOf("synthesis"), kinds.lastIndexOf("synthesis"), "synthesis runs once");
  assert.ok(kinds.indexOf("synthesis") > kinds.lastIndexOf("skill"), "synthesis runs after every planned Skill returned");
  assert.strictEqual(result.stage, "delivered");
});

test("plan: a failed Skill is never re-run and Strategy Analysis is never asked again -- there is no loop to repeat it", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({ plan: BUSINESS_AND_BRAND, skills: { business_strategy: FAILED_BUSINESS_FINDING } });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(calls.filter((c) => c.kind === "plan").length, 1);
  assert.strictEqual(calls.filter((c) => c.kind === "skill" && c.skillId === "business_strategy").length, 1, "the failed Skill ran once");
  assert.deepStrictEqual(result.strategy?.skillFindings?.map((f) => f.status), ["failed", "completed"]);
  assert.ok(calls.find((c) => c.kind === "synthesis")?.prompt.includes("UNAVAILABLE"), "synthesis is told the finding is missing -- never given it as if it were neutral");
  assert.strictEqual(result.stage, "delivered");
});

test("plan: an empty plan skips every Skill -- a genuine no-Skill determination is distinct from the plan being unavailable", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({ plan: [] });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.deepStrictEqual(result.strategy?.skillFindings, [], "no Skill was invoked");
  assert.strictEqual(calls.filter((c) => c.kind === "skill").length, 0, "a skipped Skill is never invoked 'for completeness'");
  assert.strictEqual(calls.filter((c) => c.kind === "synthesis").length, 0, "nothing to reconcile");
  assert.strictEqual(result.strategy?.skillCycleUnavailable, false, "Strategy Analysis genuinely ran and determined no Skill was needed -- never conflated with the plan not being obtainable");
  assert.strictEqual(result.stage, "delivered");
});

test("plan: a planning call that fails degrades to the unchanged core diagnosis, recorded as unavailable", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai } = fakeAiCycle({ plan: "throw" });
  env.AI = ai;

  const originalWarn = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => warned.push(args.map(String).join(" "));
  t.after(() => {
    console.warn = originalWarn;
  });

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.deepStrictEqual(result.strategy?.skillFindings, []);
  assert.strictEqual(result.strategy?.skillCycleUnavailable, true, "a genuine provider failure on the plan must be recorded as unavailable, never conflated with no Skill being needed");
  assert.strictEqual(result.stage, "delivered", "a composition failure must never block an otherwise-resolvable core diagnosis");
  assert.ok(warned.some((w) => w.includes("Skill cycle unavailable")), "the degradation is logged, never silently swallowed");
});

test("plan: a malformed plan is unusable and degrades the same way -- nothing it names is run", async (t) => {
  const malformed: Array<{ name: string; response: unknown }> = [
    { name: "plan is not a list", response: { plan: "business_strategy" } },
    {
      name: "more than MAX_PLANNED_STRATEGY_SKILLS entries",
      response: {
        plan: [
          { skillId: "business_strategy", question: "a" },
          { skillId: "brand_strategy", question: "b" },
          { skillId: "communication_strategy", question: "c" },
          { skillId: "business_strategy", question: "d" },
        ],
      },
    },
    { name: "a Skill named twice", response: { plan: [{ skillId: "business_strategy", question: "a" }, { skillId: "business_strategy", question: "b" }] } },
    { name: "an entry with no question of its own", response: { plan: [{ skillId: "business_strategy", question: "  " }] } },
  ];
  for (const { name, response } of malformed) {
    mockFetch(t, { initialStatus: "Pending" });
    const env = fakeEnv();
    const { ai, calls } = fakeAiCycle({ planResponse: response });
    env.AI = ai;

    const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
    assert.strictEqual(calls.filter((c) => c.kind === "skill").length, 0, `${name}: nothing runs`);
    assert.strictEqual(result.strategy?.skillCycleUnavailable, true, `${name}: recorded as unavailable`);
    assert.strictEqual(result.stage, "delivered", `${name}: the core diagnosis still runs`);
  }
});

test("plan: every planned Strategy Skill failing fails closed via the existing handleBlocked -- never proceeds as if the findings were complete", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({ plan: [{ skillId: "business_strategy" }], skills: { business_strategy: FAILED_BUSINESS_FINDING } });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "core diagnosis must never run when the only requested finding is unavailable");
  assert.strictEqual(calls.filter((c) => c.kind === "synthesis").length, 0, "nothing to reconcile");
  assert.ok(log.handoffPatchBodies.some((p) => p.properties?.Status?.select?.name === "Held"));
  assert.ok(activityLogBlocker(log).includes("Every Strategy Skill invoked"));
});

test("plan: synthesis judged insufficient fails closed and never produces a proposal", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai } = fakeAiCycle({
    plan: BUSINESS_AND_BRAND,
    synthesis: { sufficient: false, insufficiencyReason: "The business and brand findings materially conflict on root cause and cannot be reconciled from the supplied evidence." },
  });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "must never proceed to core diagnosis/proposal on an unreconciled conflict");
  assert.strictEqual(result.strategy?.proposal, undefined);
  assert.ok(log.handoffPatchBodies.some((p) => p.properties?.["Open Questions"]?.rich_text?.[0]?.text?.content?.includes("conflict")));
});

test("plan: synthesis judges sufficiency for the diagnosis -- it sees the situation, and known unknowns and to-be-produced figures are uncertainty, not insufficiency", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({ plan: BUSINESS_AND_BRAND });
  env.AI = ai;
  const state = fakeState();

  await handlePickup(env, state, STRATEGY_SKILLS);

  const synthesis = calls.find((c) => c.kind === "synthesis")!.prompt;
  assert.match(synthesis, /Judge sufficiency for the DIAGNOSIS, not for completeness/);
  assert.match(synthesis, /intervention scope, budget, price/, "figures the diagnosis is meant to produce are named as uncertainty, never a precondition");
  assert.match(synthesis, /specific fact that could be obtained is missing and would change the problem definition or the direction/);
  assert.ok(synthesis.includes("=== SITUATION (already sanitized) ==="), "synthesis reads the situation, so it can see which unknowns are already recorded as unknown");
});

test("plan: the planning prompt offers exactly the declared domain methods, once, with no retry or move-by-move machinery", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({ plan: [] });
  env.AI = ai;

  await handlePickup(env, fakeState(), STRATEGY_SKILLS);

  const plan = calls.find((c) => c.kind === "plan")!.prompt;
  for (const id of ["business_strategy", "brand_strategy", "communication_strategy"]) {
    assert.ok(plan.includes(`- ${id}:`), `${id} is offered`);
  }
  assert.ok(!plan.includes("- research_signal:"), "research_signal is not offered");
  assert.ok(!plan.includes("retryRationale"), "no retry rule exists to describe");
  assert.match(plan, /At most 3 entries/);
  assert.match(plan, /runs once, independently and at the same time/);
});

test("plan: a plan naming a Skill this Action did not declare is refused at the point of use -- nothing runs", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  // Only two Skills declared -- `communication_strategy` is a real Strategy
  // domain Skill, but not one THIS Action requires.
  const twoSkills = createResolvedActionSkillSet([resolveSkill("strategy_analysis"), resolveSkill("brand_strategy")]);
  const { ai, calls } = fakeAiCycle({ plan: [{ skillId: "brand_strategy" }, { skillId: "communication_strategy" }] });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), twoSkills)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined);
  assert.strictEqual(calls.filter((c) => c.kind === "skill").length, 0, "the plan is checked whole before any Skill runs");
  assert.ok(log.handoffPatchBodies.some((p) => p.properties?.["Open Questions"]?.rich_text?.[0]?.text?.content?.includes("did not declare")));
});

test("plan: a plan naming something that is not a Strategy domain Skill (including research_signal) is refused -- no improvisation substitutes for a declared Skill", async (t) => {
  for (const id of ["opportunity_qualification_gate", "research_signal"]) {
    const log = mockFetch(t, { initialStatus: "Pending" });
    const env = fakeEnv();
    const { ai, calls } = fakeAiCycle({ plan: [{ skillId: id }] });
    env.AI = ai;

    const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
    assert.strictEqual(result.stage, "strategy_blocked", `${id}: refused`);
    assert.strictEqual(result.strategy?.diagnosis, undefined);
    assert.strictEqual(calls.filter((c) => c.kind === "skill").length, 0);
    assert.ok(log.handoffPatchBodies.some((p) => p.properties?.["Open Questions"]?.rich_text?.[0]?.text?.content?.includes("not a Strategy domain Skill")));
  }
});

test("plan: which Strategy Skills ran is observable in logs -- otherwise execution is unreconstructable after the fact (nothing else persists it)", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai } = fakeAiCycle({ plan: BUSINESS_AND_BRAND });
  env.AI = ai;

  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  t.after(() => {
    console.log = originalLog;
  });

  await handlePickup(env, fakeState(), STRATEGY_SKILLS);

  assert.ok(logged.some((l) => l.includes("invoked 2 Strategy Skill(s): business_strategy:completed, brand_strategy:completed")), "must log which Skills ran and their outcome");
  assert.ok(logged.some((l) => l.includes("synthesis") && l.includes("sufficient")), "must log that synthesis was folded into the diagnosis");
});

test("plan: a genuine no-Skill determination is also observable in logs, distinct from the Skills-invoked case", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai } = fakeAiCycle({ plan: [] });
  env.AI = ai;

  const originalLog = console.log;
  const logged: string[] = [];
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  t.after(() => {
    console.log = originalLog;
  });

  await handlePickup(env, fakeState(), STRATEGY_SKILLS);

  assert.ok(logged.some((l) => l.includes("no Strategy Skill was required")), "must log the genuine no-Skill determination distinctly from a planning failure");
});

test("composition never lets a Strategy Skill touch the canonical Strategy Proposal -- state.strategyProposal is untouched immediately after composition/diagnosis, set only later by the existing approval-gated developStrategyProposal step", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai } = fakeAiCycle({ plan: [{ skillId: "business_strategy" }], skills: { business_strategy: COMPLETED_SKILL_FINDING } });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  // NO_RECOMMENDATION_DIAGNOSIS (this file's default composition-test
  // diagnosis) never reaches developStrategyProposal at all -- confirming
  // strategyProposal stays undefined throughout composition/diagnosis/
  // routing, exactly like every existing no-recommendation test above.
  assert.strictEqual(result.strategy?.proposal, undefined);
  assert.strictEqual(result.stage, "delivered");
});

test("composition reaches the existing Strategy Approval Needed gate -- a recommended direction still stops for Martin's decision, never auto-approves", async (t) => {
  mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai } = fakeAiCycle({
    plan: [{ skillId: "business_strategy" }],
    skills: { business_strategy: COMPLETED_SKILL_FINDING },
    diagnosis: SUFFICIENT_DIAGNOSIS,
  });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "awaiting_intervention_approval");
  assert.strictEqual(result.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL");
  assert.ok(result.strategy?.proposal, "the approval-gated proposal is built by the unchanged step, after the composition");
  assert.ok(result.strategy?.pendingApproval, "Approval Needed is reached: Martin's explicit Approve/Refine/Reject is still required");
  assert.deepStrictEqual(result.strategy!.pendingApproval!.decisionOptions, ["approve", "refine", "reject"]);
});

/**
 * Governed evidence-retrieval order tests (ENIG Core Structure v3.0) --
 * orders 1, 2 and 4 of strategyEvidence.ts, plus the KoraGrid-shaped case
 * they exist for.
 *
 * Order 3 (any other explicitly governed approved source) has no
 * implementation because none exists; it is documented as a deliberate
 * no-op rather than a speculative lookup, so there is deliberately nothing
 * here to assert for it beyond that.
 */
function recordAi(inner: Ai, prompts: string[]): Ai {
  return {
    run: async (model: any, opts: any) => {
      prompts.push(JSON.stringify(opts?.messages ?? []));
      return inner.run(model, opts);
    },
  } as any;
}

const CALL_NOTES_APPROVAL_RECORD = {
  callNotesId: "CN-007",
  entity: "E-47",
  matter: "M-12",
  callDate: "2026-09-01",
  callType: "Discovery",
  version: 1,
};

test("Evidence order: when the Handoff holds substantive approved evidence of its own, that is order 1 and the Call Notes store is never queried", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    verifiedFacts: `Recurring client complaints about late delivery over two quarters, tied to a warehouse capacity constraint.\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`,
  });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "order 1 must short-circuit -- no governed secondary source is consulted while the Handoff's own evidence is usable");
});

test("Evidence order: a reference-only Handoff falls through to the approved Call Notes record, read-only, and the diagnosis is grounded in it", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(NO_RECOMMENDATION_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "the exact page id replaces the title search entirely -- no nearest-record pass, and never inferred from Entity/Matter");
  assert.strictEqual(
    log.requests.filter((r) => r.includes(`GET https://api.notion.com/v1/pages/${SOURCES_PAGE_ID}`)).length,
    1,
    "exactly one exact page fetch -- the canonical page the Handoff itself names",
  );
  assert.ok(
    prompts.some((p) => p.includes("Call_Notes_ID: CN-007") && p.includes("Call Date: 2026-09-01")),
    "the diagnosis is actually grounded in the governed record's registry fields, not in a bare reference",
  );
  assert.ok(
    prompts.some((p) => p.includes("canonical page named in the Handoff's Sources property")),
    "the provenance of the evidence is stated to the diagnosis rather than passed off as the Handoff's own narrative",
  );
  assert.strictEqual(result.stage, "delivered", "the existing core-diagnosis gate still decides sufficiency on top of the retrieved evidence");
});

test("Evidence order: an already-Consumed Call Notes record is still readable -- Strategy's read is idempotent and consumes nothing", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesStatus: "Consumed" });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered", "a Consumed record still carries approved evidence; Strategy's Held -> Pending -> re-pickup loop must be able to re-read it every attempt");
  assert.strictEqual(
    log.requests.filter((r) => r.includes(`GET https://api.notion.com/v1/pages/${SOURCES_PAGE_ID}`)).length,
    1,
    "read once, by its exact page id",
  );
});

test("Evidence order: a Superseded Call Notes record is refused -- there is no approved current evidence to diagnose from", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesStatus: "Superseded" });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "must never diagnose from a superseded record");
  const message = log.sentTexts.join("\n");
  assert.match(message, /Clarification needed/);
  assert.match(message, /Status "Superseded"/, "the reason names the exact unresolved fact");
  assert.match(message, /materially affects the decision/);
  assert.strictEqual(result.strategy?.approvalState, undefined, "Clarification Needed is kept separate from Approval Needed");
});

test("Evidence order: a record whose Approval Attestation does not match its own registry fields is refused, and the refusal names the mismatch", async (t) => {
  // A syntactically valid attestation whose fields_hash no longer matches
  // what the record actually holds -- the record was altered after approval.
  const valid = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const tampered = valid.replace(/fields_hash=[0-9a-f]+/, `fields_hash=${"0".repeat(64)}`);
  assert.notStrictEqual(tampered, valid, "the fixture must actually differ from a valid attestation");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: tampered });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "an unverifiable attestation is never treated as approved evidence");
  const message = log.sentTexts.join("\n");
  assert.match(message, /Clarification needed/);
  assert.match(message, /fields_hash does not match/, "the reason names the exact unresolved fact rather than a generic 'not enough context'");
  assert.match(message, /materially affects the decision/, "order 4 must explain why the unresolved fact changes the decision");
});

test("Evidence order: with no governed reference anywhere on the Handoff, Clarification Needed names the exact fact and the Call Notes store is never queried", async (t) => {
  const log = mockFetch(t, { verifiedFacts: "Call_Notes_ID: CN-007" });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "a reference is never inferred from Entity/Matter -- nothing is looked up without one");
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_clarification", "Clarification Needed, kept separate from Approval Needed");
  assert.strictEqual(result.strategy?.approvalState, undefined, "clarification must never read as an approval request");
  const message = log.sentTexts.join("\n");
  assert.match(message, /the business situation this diagnosis is about has not been established/);
  assert.match(message, /materially affects the decision/);
  assert.match(message, /points at evidence rather than being evidence/);
});

test("Evidence order: a bare Call Notes id as the whole Verified Facts (HO-86's original shape) is a reference, never the situation", async (t) => {
  const log = mockFetch(t, { verifiedFacts: "CN-a7f2d9c1-4e15-42b8-9d8f-3c6b1a2f5e8d" });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked", "the diagnosis never runs on an id as if it were a business situation");
  assert.strictEqual(result.awaiting, "strategy_clarification", "Clarification Needed names the gap instead");
  assert.strictEqual(result.strategy?.approvalState, undefined);
  assert.match(log.sentTexts.join("\n"), /the business situation this diagnosis is about has not been established/);
});

test("Evidence order: hasSubstantiveEvidence treats a Call_Notes_ID reference as pointing at evidence, never being it", () => {
  assert.strictEqual(hasSubstantiveEvidence(""), false);
  assert.strictEqual(hasSubstantiveEvidence("   \n  "), false);
  assert.strictEqual(hasSubstantiveEvidence("Call_Notes_ID: CN-007"), false);
  assert.strictEqual(hasSubstantiveEvidence("Call_Notes_ID: CN-007\nCall_Notes_ID: CN-007"), false);
  assert.strictEqual(hasSubstantiveEvidence("CN-a7f2d9c1-4e15-42b8-9d8f-3c6b1a2f5e8d"), false, "a bare Call Notes id is a reference too");
  assert.strictEqual(hasSubstantiveEvidence("  CN-007  \n\nCall_Notes_ID: CN-007"), false);
  assert.strictEqual(
    hasSubstantiveEvidence("CN-007\nRecurring delivery complaints over two quarters."),
    true,
    "a bare id alongside a real account is retained, not discarded",
  );
  assert.strictEqual(hasSubstantiveEvidence("CN-007 confirmed recurring delivery complaints."), true, "only a line that is nothing but the id is removed");
  assert.strictEqual(hasSubstantiveEvidence("Recurring delivery complaints over two quarters, tied to warehouse capacity."), true, "narrative is substantive even though it carries no structured reference");
  assert.strictEqual(
    hasSubstantiveEvidence("Call_Notes_ID: CN-007\nRecurring delivery complaints over two quarters."),
    true,
    "a reference alongside a real account is retained, not discarded",
  );
});

test("KoraGrid: the case progresses from an approved Call Notes Handoff all the way to Strategy Approval Needed, without Martin doing the diagnosis", async (t) => {
  // KoraGrid-shaped fixture: the Handoff carries no narrative of its own --
  // only the governed Call_Notes_ID reference -- so the entire situation
  // reaches the diagnosis through evidence order 2. It DOES carry the
  // structured Commercial Value Evidence block every Sales -> Strategy
  // Handoff now writes (provenance for the proposal gate, deliberately not
  // counted as narrative -- see hasSubstantiveEvidence). Nothing in
  // production knows the name; this is a fixture, not a special case.
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    initialStatus: "Pending",
    verifiedFacts: `Call_Notes_ID: CN-007\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`,
  });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(SUFFICIENT_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "no title search is issued -- the canonical page id is the whole reference");
  assert.strictEqual(
    log.requests.filter((r) => r.includes(`GET https://api.notion.com/v1/pages/${SOURCES_PAGE_ID}`)).length,
    1,
    "the approved Call Notes record is read once, read-only",
  );
  assert.ok(
    prompts.some((p) => p.includes("Call_Notes_ID: CN-007")),
    "the diagnosis ran on the retrieved evidence rather than on a bare reference",
  );
  assert.strictEqual(result.stage, "awaiting_intervention_approval");
  assert.strictEqual(result.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL");
  assert.ok(result.strategy?.proposal, "the unchanged approval-gated proposal step ran on top of the retrieved evidence");
  assert.ok(result.strategy?.pendingApproval, "Approval Needed is reached -- Martin still decides; nothing auto-approves");
  assert.deepStrictEqual(result.strategy!.pendingApproval!.decisionOptions, ["approve", "refine", "reject"]);
});

/**
 * The substantive-Note retrieval (strategyEvidence.ts's gate 6): after every
 * existing gate has proven WHICH approved record this is, the record's own
 * `Note` property is read from its properties and is what the diagnosis is
 * actually grounded in.
 *
 * The registry fields remain, but as identification -- and a record with no
 * Note of its own is refused rather than promoted into evidence. The page
 * body is NEVER read: every test below pins that the block-read log stays
 * empty for Call Notes pages.
 */
test("Evidence order: the approved Call Notes record's own Note reaches the Strategy diagnosis prompt, clearly separated from its registry metadata", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(NO_RECOMMENDATION_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.deepStrictEqual(
    log.blockReads.filter((id) => id === "cn-page-1"),
    [],
    "the record's page body is NEVER read -- the Note property is the sole source of substantive content",
  );
  const prompt = prompts.find((p) => p.includes("Call_Notes_ID: CN-007"));
  assert.ok(prompt, "the diagnosis prompt carries the governed Call Notes record");
  assert.ok(prompt!.includes(DEFAULT_CALL_NOTES_NOTE), "the substantive narrative itself reaches the prompt -- not only the six registry fields");
  assert.ok(prompt!.includes("=== Call Notes registry fields (identification"), "registry metadata is presented as identification, labelled as such");
  assert.ok(prompt!.includes("=== Approved Call Notes note (the substantive evidence"), "the Note is presented as the substantive evidence, labelled as such");
  const callNotesSection = prompt!.slice(prompt!.indexOf("=== Approved Call Notes note"));
  assert.ok(!callNotesSection.includes("Governance content."), "page-ID-aware: governance-page content is never served as the Call Notes content");
  assert.deepStrictEqual(log.nonNotionHosts, [], "reading the Note reaches nothing outside Notion");
});

test("Evidence order: an approved Call Notes record with no Note never masquerades as substantive evidence -- metadata is not a situation", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesNote: "" });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(SUFFICIENT_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.deepStrictEqual(
    log.blockReads.filter((id) => id === "cn-page-1"),
    [],
    "the page body is never fetched as a fallback -- the refusal comes from the Note itself",
  );
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "a metadata-only record is never the situation a diagnosis runs on");
  assert.strictEqual(result.strategy?.approvalState, undefined, "Clarification Needed stays separate from Approval Needed");
  const message = log.sentTexts.join("\n");
  assert.match(message, /Clarification needed/);
  assert.match(message, /carries an empty Note property/);
  assert.match(message, /registry fields identify the approved record but hold no narrative/);
  assert.match(message, /materially affects the decision/);
  assert.ok(
    !prompts.some((p) => p.includes("Call_Notes_ID: CN-007")),
    "the six registry fields are never handed to a diagnosis as if they were the evidence",
  );
});

test("Evidence order: a Call Notes Note that only points at evidence is refused as non-substantive -- the same test order 1 applies", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    callNotesNote: `Call_Notes_ID: CN-007\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`,
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined);
  const message = log.sentTexts.join("\n");
  assert.match(message, /carries a Note but nothing substantive in it/);
  assert.match(message, /only points at evidence/);
});

test("Evidence order: every gate ahead of the note read fails closed WITHOUT reading the record's page body", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const tampered = attestation.replace(/fields_hash=[0-9a-f]+/, `fields_hash=${"0".repeat(64)}`);
  assert.notStrictEqual(tampered, attestation, "the tampered fixture must actually differ from a valid attestation");

  const cases: Array<{ name: string; opts: Parameters<typeof mockFetch>[1]; match: RegExp }> = [
    {
      name: "wrong Entity relation",
      opts: { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesEntityRelation: "some-other-entity-page" },
      match: /not bound to this Handoff's Entity/,
    },
    {
      name: "wrong Matter relation",
      opts: { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesMatterRelation: "some-other-matter-page" },
      match: /not bound to this Handoff's Matter/,
    },
    {
      name: "invalid Status",
      opts: { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesStatus: "Superseded" },
      match: /Status "Superseded"/,
    },
    {
      name: "tampered Approval Attestation",
      opts: { callNotesId: "CN-007", callNotesAttestation: tampered },
      match: /fields_hash does not match/,
    },
    {
      // The canonical page the Handoff names resolves to no record at all.
      name: "the canonical page is unavailable",
      opts: { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesMatches: 0 },
      match: /Call Notes/,
    },
    {
      // Two transports naming two different records is a conflict, and a
      // conflict is refused rather than silently resolved.
      name: "the free text names a different record than the canonical page",
      opts: { callNotesId: "CN-007", reasonCallNotesId: "CN-999", callNotesAttestation: attestation },
      match: /conflicting references/,
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      const log = mockFetch(st, entry.opts);
      const env = fakeEnv();
      env.AI = forbiddenAi();

      const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
      assert.strictEqual(result.stage, "strategy_blocked", "the gate refuses rather than proceeding");
      assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis runs on an unproven record");
      assert.ok(!log.blockReads.includes("cn-page-1"), "the page body was never read -- the refusal came first, and nothing was fetched for it (the Note is never even parsed into a refusal)");
      assert.strictEqual(log.callNotesQueryBodies.length, 0, "no title search is issued at all");
      assert.ok(
        log.requests.some((r) => r.includes(`GET https://api.notion.com/v1/pages/${SOURCES_PAGE_ID}`)),
        "exactly one exact page fetch, as before",
      );
      const message = log.sentTexts.join("\n");
      assert.match(message, /Clarification needed/);
      assert.match(message, entry.match, "the refusal names the exact unresolved fact");
      assert.match(message, /materially affects the decision/);
    });
  }
});

test("Evidence order: an Evidence Package URL inside the Call Notes Note is text the diagnosis reads, never a retrieval to follow", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const note =
    "Evidence Package Location: https://files.example.com/packages/koragrid-call-note-update.pdf -- Evidence Package ID: /projects/01a101bb/areas/koragrid-call-note-update.md";
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesNote: note });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(NO_RECOMMENDATION_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  const prompt = prompts.find((p) => p.includes("Call_Notes_ID: CN-007"));
  assert.ok(prompt, "the diagnosis prompt carries the record");
  assert.ok(prompt!.includes("https://files.example.com/packages/koragrid-call-note-update.pdf"), "the URL reaches the model as TEXT");
  assert.deepStrictEqual(log.nonNotionHosts, [], "the URL is never followed -- no request to any external host");
  assert.deepStrictEqual(
    log.blockReads.filter((id) => id === "cn-page-1"),
    [],
    "no body read at all: the Note is the evidence, and nothing in it is retrieved",
  );
});

test("Evidence order: order 1 still wins outright -- a substantive Handoff never reaches the Call Notes record OR its body", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    verifiedFacts: `Recurring client complaints about late delivery over two quarters, tied to a warehouse capacity constraint.\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`,
  });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "order 1 short-circuits -- the store is never queried");
  assert.ok(!log.blockReads.includes("cn-page-1"), "and the record's page body is never read either");
});

test("Evidence order: repeated Strategy pickup re-reads the same Note read-only -- no Status write, no consumption, on either attempt", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation, callNotesStatus: "Ready" });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(NO_RECOMMENDATION_DIAGNOSIS), prompts);

  const first = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  const second = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(first.stage, "delivered");
  assert.strictEqual(second.stage, "delivered", "the Held -> Pending -> re-pickup loop re-reads the same approved evidence every attempt");
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "no title search is issued on either attempt");
  assert.strictEqual(
    log.requests.filter((r) => r.includes(`GET https://api.notion.com/v1/pages/${SOURCES_PAGE_ID}`)).length,
    2,
    "one exact page fetch per pickup",
  );
  assert.deepStrictEqual(
    log.blockReads.filter((id) => id === "cn-page-1"),
    [],
    "neither attempt ever reads a page body -- the Note property is re-read from the record's own properties each time",
  );
  assert.ok(
    prompts.filter((p) => p.includes("Call_Notes_ID: CN-007")).length >= 2,
    "the Note reaches the prompt on both attempts rather than being consumed away",
  );
  assert.ok(
    log.callNotesRequests.every((request) => /^(GET|POST) /.test(request)),
    `the Call Notes record is only ever read (requests made: ${log.callNotesRequests.join(" | ")}) -- a Status transition would be a PATCH, and the mock has no write route for this store`,
  );
  assert.ok(
    log.callNotesRequests.every((request) => request.startsWith("GET ")),
    "every Call Notes request is a read of the exact canonical page the Handoff itself names -- no store query is issued at all",
  );
});

test("Evidence order: a Note that cannot be read is a named gap on the structured refusal path, never a body-read fallback and not a generic exception about Handoff access", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    callNotesNoteProperty: null,
    callNotesBody: DEFAULT_CALL_NOTES_NOTE,
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked", "the failure is converted into the existing structured refusal, so the flow stays fail-closed");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis runs on a record whose substantive content could not be read");
  assert.deepStrictEqual(
    log.blockReads.filter((id) => id === "cn-page-1"),
    [],
    "the page body was never fetched as a fallback even though it holds substantive text",
  );
  const message = log.sentTexts.join("\n");
  assert.match(message, /Clarification needed/);
  assert.match(message, /carries no Note property/);
  assert.match(message, /page body is never read as a fallback/);
  assert.match(message, /materially affects the decision/);
  assert.ok(
    !message.includes("handoff record access"),
    "the failure is NOT reported as the generic outer Handoff-access exception",
  );
});

/** The Activity Log Blocker entry's own rationale, exactly as `logActivity` wrote it. */
function activityLogBlocker(log: FetchLog): string {
  const entry = log.activityLogBodies.find((body) => body.properties?.Type?.select?.name === "Blocker");
  return String(entry?.properties?.["Decision Rationale"]?.rich_text?.[0]?.text?.content ?? "");
}

const THREE_SKILL_PLAN: PlanEntry[] = [
  { skillId: "business_strategy", question: "is the commercial model the binding constraint?" },
  { skillId: "brand_strategy", question: "is the perception symptom a positioning problem?" },
  { skillId: "communication_strategy", question: "does the material communicate capability?" },
];

test("failure observability: a held diagnosis records which Skills ran -- plan order, skillId:status, original reason preserved, no finding prose", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const insufficiency = "Whether the capacity constraint predates the positioning change is unestablished and decides the direction.";
  const { ai } = fakeAiCycle({ plan: THREE_SKILL_PLAN, synthesis: { sufficient: false, insufficiencyReason: insufficiency } });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "the hold fails closed -- core diagnosis never runs on it");
  const blocker = activityLogBlocker(log);
  assert.ok(blocker.includes(insufficiency), "the original hold reason is preserved verbatim");
  const expected = ["1. business_strategy:completed", "2. brand_strategy:completed", "3. communication_strategy:completed"];
  let cursor = -1;
  for (const entry of expected) {
    const at = blocker.indexOf(entry);
    assert.ok(at > cursor, `blocker must carry ${entry} in plan order -- got: ${blocker}`);
    cursor = at;
  }
  assert.ok(blocker.indexOf(insufficiency) < blocker.indexOf(expected[0]), "the reason comes first and the metadata summary is appended after it");
  for (const prose of ["established a bounded domain finding", "could not establish cost or market size", "implies the open question", "still need to know", "failureReason", "evidenceLimitation", "implication:"]) {
    assert.ok(!blocker.includes(prose), `no finding prose may appear in the blocker summary (found: ${prose})`);
  }
  const handoffReason = log.handoffPatchBodies
    .map((p) => p.properties?.["Open Questions"]?.rich_text?.[0]?.text?.content)
    .find((c) => typeof c === "string" && c.includes(insufficiency));
  assert.ok(handoffReason?.includes("3. communication_strategy:completed"), "the Handoff's Open Questions carry the same metadata summary");
  assert.ok(
    log.sentTexts.some((s) => s.includes(insufficiency) && s.includes("1. business_strategy:completed")),
    "the operator message carries the same metadata summary",
  );
});

test("failure observability: failed Skills keep their status metadata on the all-failed hold -- blockedReason/failure prose never reaches the blocker", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const failingProse = [
    "FAILING PROSE business: no cost or vendor-capacity figures were supplied",
    "FAILING PROSE brand: no perception evidence was supplied",
    "FAILING PROSE communication: no messaging evidence was supplied",
  ];
  const { ai } = fakeAiCycle({
    plan: THREE_SKILL_PLAN,
    skills: {
      business_strategy: { sufficient: false, blockedReason: failingProse[0] },
      brand_strategy: { sufficient: false, blockedReason: failingProse[1] },
      communication_strategy: { sufficient: false, blockedReason: failingProse[2] },
    },
  });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.ok(result.strategy?.skillFindings?.every((f) => f.status === "failed"));
  const blocker = activityLogBlocker(log);
  assert.ok(blocker.includes("Every Strategy Skill invoked"));
  let cursor = -1;
  for (const entry of ["1. business_strategy:failed", "2. brand_strategy:failed", "3. communication_strategy:failed"]) {
    const at = blocker.indexOf(entry);
    assert.ok(at > cursor, `blocker must carry ${entry} in plan order -- got: ${blocker}`);
    cursor = at;
  }
  assert.ok(!log.sentTexts.join("\n").includes("UNAVAILABLE"), "a failed finding is reported by status only, never by its narrative");
});

test("failure observability: a sufficient synthesis raises no blocker, so no invocation metadata is appended anywhere", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  const { ai, calls } = fakeAiCycle({ plan: [{ skillId: "business_strategy" }] });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.ok(calls.some((c) => c.kind === "synthesis"));
  assert.ok(calls.some((c) => c.kind === "diagnosis"));
  const blockers = log.activityLogBodies.filter((b) => b.properties?.Type?.select?.name === "Blocker");
  assert.strictEqual(blockers.length, 0, "no blocker is raised when synthesis is sufficient");
  assert.ok(!log.sentTexts.join("\n").includes("Strategy Skill invocations"), "no metadata summary is sent on success");
});

test("failure observability: a hold costs exactly one plan call and one call per planned Skill -- no Notion read or external source access to build the summary", async (t) => {
  const log = mockFetch(t, { initialStatus: "Pending" });
  const env = fakeEnv();
  // Every Skill fails, so the composition holds before synthesis -- this
  // measures the cost of the hold path itself.
  const failed = { sufficient: false, blockedReason: "no defensible finding from the supplied evidence" };
  const { ai, calls } = fakeAiCycle({
    plan: THREE_SKILL_PLAN,
    skills: { business_strategy: failed, brand_strategy: failed, communication_strategy: failed },
  });
  env.AI = ai;

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(calls.filter((c) => c.kind === "plan").length, 1, "one planning call");
  assert.strictEqual(calls.filter((c) => c.kind === "skill").length, 3, "one call per planned Skill");
  assert.strictEqual(
    calls.filter((c) => c.kind === "synthesis" || c.kind === "diagnosis" || c.kind === "routing" || c.kind === "proposal").length,
    0,
    "the summary is assembled from the persisted findings alone -- no further model step of any kind runs to produce it",
  );
  assert.deepStrictEqual(
    log.requests.filter((r) => r.includes("/blocks/")),
    [],
    "no Notion page-content (block-children) read is performed to build or write the summary",
  );
  const notionReads = log.requests.filter((r) => r.startsWith("GET ") && r.includes("api.notion.com"));
  assert.ok(
    notionReads.every((r) => new RegExp(`/pages/(handoff-1|${ENTITY_PAGE_ID}|${MATTER_PAGE_ID})$`).test(r)),
    `the only Notion reads are the pre-existing pickup lookups -- no governance page, no Call Notes record and no page body is read to build the summary (got: ${notionReads.join(" | ")})`,
  );
  assert.deepStrictEqual(
    log.requests.filter((r) => !r.includes("api.notion.com") && !r.includes("api.telegram.org")),
    [],
    "no external source is touched",
  );
  assert.strictEqual(
    log.requests.filter((r) => r === "POST https://api.notion.com/v1/pages").length,
    2,
    "the only Activity Log writes are the pre-existing pickup entry and this blocker -- the summary creates nothing new",
  );
});

// ---------------------------------------------------------------------------
// Discuss: a read-only, version-bound conversation about the CURRENT
// proposal. It never changes the proposal, diagnosis, strategyContext, the
// Handoff or Notion; Revise is the unchanged Refine path; End returns the
// Work to the proposal awaiting a decision. Plus the live status message
// and typing indicator the pickup, Discuss and Revise runs show.
// ---------------------------------------------------------------------------

const WORKSPACE_POINTER = "active:-1004435157576:100";
const DISCUSSION_MARKER = "discussing the CURRENT Strategic Intervention Proposal";

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    kv: {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => void store.set(key, value),
      delete: async (key: string) => void store.delete(key),
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as any,
  };
}

interface DiscussionCall {
  system: string;
  user: string;
}

/**
 * fakeAi for the whole pipeline, plus the discussion call: `answer(n)` gives
 * the raw response for the n-th discussion call (0-based). Every discussion
 * call's system prompt and user message are recorded.
 */
function discussionAi(answer: (n: number) => string, base: Ai = fakeAi(SUFFICIENT_DIAGNOSIS)): { ai: Ai; calls: DiscussionCall[] } {
  const calls: DiscussionCall[] = [];
  const ai = {
    run: async (model: any, opts: any) => {
      const system = String(opts?.messages?.[0]?.content ?? "");
      if (system.includes(DISCUSSION_MARKER)) {
        calls.push({ system, user: String(opts?.messages?.[opts.messages.length - 1]?.content ?? "") });
        return { response: answer(calls.length - 1) };
      }
      return base.run(model, opts);
    },
  } as any;
  return { ai, calls };
}

async function presentedProposal(t: any, answer: (n: number) => string = (n) => JSON.stringify({ answer: `Answer number ${n + 1}, from the client evidence.` })) {
  const log = mockFetch(t);
  const { kv, store } = memoryKv();
  const env = fakeEnv({ STATE_KV: kv });
  const { ai, calls } = discussionAi(answer);
  env.AI = ai;
  const state = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(state.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL", "fixture: a proposal is awaiting Martin's decision");
  return { log, env, state, store, calls };
}

const notionWrites = (requests: string[]) => requests.filter((r) => /^(POST|PATCH|PUT|DELETE) https:\/\/api\.notion\.com/.test(r) && !r.includes("/query"));

test("Discuss 1. The proposal offers Approve, Discuss, Refine and Reject, each bound to the proposal version and within Telegram's 64-byte limit", async (t) => {
  const { log, state } = await presentedProposal(t);
  const buttons = log.sentButtons.at(-1)!.flat();
  assert.deepStrictEqual(
    buttons.map((b: any) => b.callback_data),
    // Plus the shared "Approve and save to Google Drive" (2026-11-18): the same approval, then the save picker.
    [`sprop:${state.workId}:1.a`, `sprop:${state.workId}:1.d`, `sprop:${state.workId}:1.r`, `sprop:${state.workId}:1.j`, `sprop:${state.workId}:1.a~save`],
  );
  // The production workId is a 36-character UUID.
  const uuidWork = `sprop:${"x".repeat(36)}:99.d`;
  assert.ok(new TextEncoder().encode(uuidWork).length <= 64);
  assert.ok(new TextEncoder().encode(`sprop:${"x".repeat(36)}:99.a~save`).length <= 64, "the Approve-and-save button fits too");
  assert.deepStrictEqual(state.pendingActionSummary!.buttons, log.sentButtons.at(-1), "the /sessions resend carries the same buttons");
});

test("Discuss 2. Opening a discussion makes no AI call and no Notion write, leaves the approval exactly as staged, and claims the Workspace reply pointer", async (t) => {
  const { log, env, state, store, calls } = await presentedProposal(t);
  const pendingBefore = structuredClone(state.strategy?.pendingApproval);
  const requestsBefore = log.requests.length;

  const result = await handleInterventionApproval(env, state, 1, "discuss");

  assert.strictEqual(calls.length, 0, "opening a discussion asks the AI nothing");
  assert.deepStrictEqual(notionWrites(log.requests.slice(requestsBefore)), [], "opening a discussion writes nothing to Notion");
  assert.strictEqual(result.awaiting, "strategy_discussion");
  assert.strictEqual(result.stage, "strategy_discussing");
  assert.strictEqual(result.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL", "Discuss is not a decision");
  assert.deepStrictEqual(result.strategy?.pendingApproval, pendingBefore, "the staged approval is untouched, so Approve/Refine/Reject keep working");
  assert.deepStrictEqual(result.strategy?.discussion, { proposalId: state.strategy!.proposal!.proposalId, proposalVersion: 1, turns: [] });
  assert.strictEqual(store.get(WORKSPACE_POINTER), state.workId, "plain Workspace messages now reach this Work");
  assert.deepStrictEqual(
    log.sentButtons.at(-1)!.flat().map((b: any) => b.callback_data),
    [`sprop:${state.workId}:1.r`, `sprop:${state.workId}:1.e`],
    "every discussion message carries Revise and End, bound to v1",
  );
});

test("Discuss 3. Several questions are answered from the Work's evidence, findings, diagnosis, proposal and governance -- and nothing they touch changes", async (t) => {
  const { log, env, state, calls } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");
  const proposalBefore = structuredClone(state.strategy?.proposal);
  const contextBefore = state.strategy?.context;
  const diagnosisBefore = structuredClone(state.strategy?.diagnosis);
  const requestsBefore = log.requests.length;

  await handleStrategyDiscussion(env, state, "What did the client actually tell us about delivery?");
  const after = await handleStrategyDiscussion(env, state, "Why is phase two needed?");

  assert.strictEqual(calls.length, 2);
  const [first, second] = calls;
  assert.strictEqual(first.user, "What did the client actually tell us about delivery?", "the question is the call's own user message");
  assert.match(first.system, /recurring client complaints about late delivery/, "grounded in the client evidence captured at pickup");
  assert.match(first.system, /=== STRATEGY SKILL FINDINGS ===/);
  assert.match(first.system, /=== DIAGNOSIS ===/);
  assert.ok(first.system.includes(redactIdentityTerms(JSON.stringify(proposalBefore))), "grounded in the exact current proposal");
  assert.match(first.system, /=== HAT DEFINITION ===/, "the Hat's governance is loaded live, not hardcoded");
  assert.match(first.system, /=== UPSTREAM COMMERCIAL VALUE EVIDENCE/);
  assert.match(second.system, /Q1: What did the client actually tell us about delivery\?\nA1: Answer number 1/, "an earlier exchange is carried, labelled as conversation");

  assert.deepStrictEqual(after.strategy?.proposal, proposalBefore, "the proposal is unchanged");
  assert.strictEqual(after.strategy!.proposal!.proposalVersion, 1, "no new version");
  assert.strictEqual(after.strategy?.proposalHistory, undefined, "nothing was superseded");
  assert.strictEqual(after.strategy?.context, contextBefore, "strategyContext is unchanged");
  assert.deepStrictEqual(after.strategy?.diagnosis, diagnosisBefore, "the diagnosis is unchanged");
  assert.deepStrictEqual(notionWrites(log.requests.slice(requestsBefore)), [], "no Handoff, Activity Log or other Notion write");
  assert.strictEqual(after.strategy!.discussion!.turns.length, 2);
  assert.strictEqual(after.awaiting, "strategy_discussion", "the discussion stays open until Martin ends it");
  assert.ok(log.sentTexts.includes(`Hat: Strategy Analyst.\n\nAnswer number 2, from the client evidence.`), "the answer is shown to Martin");
});

test("Discuss 4. A question the Outbound Data Gate refuses is reported as a gate refusal with its code -- never 'no AI provider' -- and nothing is saved", async (t) => {
  const { log, env, state, calls } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");
  const requestsBefore = log.requests.length;

  const after = await handleStrategyDiscussion(env, state, "What did the Hotel Group say about pricing?");

  assert.strictEqual(calls.length, 0, "the gate blocks before any provider executes");
  const said = log.sentTexts.join("\n");
  assert.match(said, /refused by the Outbound Data Gate \(COMPANY_SUFFIX_DETECTED\)/);
  assert.match(said, /Your question or the material sent with it probably contains/);
  assert.ok(!/no AI provider is currently available/i.test(said));
  assert.match(said, /⛔ Refused by the Outbound Data Gate -- nothing was saved\./, "the status message ends on the real cause");
  assert.deepStrictEqual(after.strategy!.discussion!.turns, [], "a failed turn never enters the saved conversation");
  assert.strictEqual(after.awaiting, "strategy_discussion", "the discussion stays open");
  assert.strictEqual(after.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL", "a failed question never touches the approval state");
  assert.deepStrictEqual(notionWrites(log.requests.slice(requestsBefore)), [], "and never Holds the Handoff");
});

test("Discuss 5. An infrastructure failure says so plainly, and nothing is saved", async (t) => {
  const { log, env, state, calls } = await presentedProposal(t, () => "not json at all");
  await handleInterventionApproval(env, state, 1, "discuss");

  const after = await handleStrategyDiscussion(env, state, "Why phase two?");

  assert.ok(calls.length >= 1);
  const said = log.sentTexts.join("\n");
  assert.match(said, /No AI provider returned a usable result \(unparseable\)\. This is an infrastructure failure/);
  assert.match(said, /⛔ No usable answer came back -- nothing was saved\./);
  assert.deepStrictEqual(after.strategy!.discussion!.turns, []);
});

test("Discuss 6. An answer the gate's own detector would refuse is shown in full but saved withheld -- so it can never block the next question", async (t) => {
  const { log, env, state, calls } = await presentedProposal(t, (n) =>
    JSON.stringify({ answer: n === 0 ? "Name: Kwame Mensah raised the delivery issue." : "Phase two follows from the diagnosis." }),
  );
  await handleInterventionApproval(env, state, 1, "discuss");

  await handleStrategyDiscussion(env, state, "Who raised the delivery issue?");
  const after = await handleStrategyDiscussion(env, state, "Why phase two?");

  assert.ok(log.sentTexts.includes("Hat: Strategy Analyst.\n\nName: Kwame Mensah raised the delivery issue."), "Martin still sees the full answer");
  assert.match(after.strategy!.discussion!.turns[0].answer, /withheld from discussion memory/);
  assert.strictEqual(calls.length, 2, "the next question still reached the AI -- the saved memory did not trip the gate");
  assert.ok(!calls[1].system.includes("Kwame Mensah"), "the flagged answer is never re-sent");
  assert.strictEqual(after.strategy!.discussion!.turns[1].answer, "Phase two follows from the diagnosis.");
});

test("Discuss 7. A question on a discussion the proposal has moved past is refused before any AI call, and the stale discussion is closed", async (t) => {
  const { env, state, store, calls } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");
  // The proposal (and its staged approval) moved on to v2 while the v1
  // discussion was still open: only the discussion's own binding is stale.
  const movedOn = { ...state.strategy?.proposal!, proposalVersion: 2 };
  strategyOf(state).proposal = movedOn;
  strategyOf(state).pendingApproval = { ...state.strategy?.pendingApproval!, proposalVersion: 2 };

  const after = await handleStrategyDiscussion(env, state, "Why phase two?");

  assert.strictEqual(calls.length, 0, "never answered against a version it was not opened on");
  assert.deepStrictEqual(after.strategy?.proposal, movedOn, "the proposal is untouched");
  assert.strictEqual(after.strategy?.discussion, undefined);
  assert.strictEqual(after.awaiting, undefined);
  assert.strictEqual(store.get(WORKSPACE_POINTER), undefined, "the pointer is released");
});

test("Discuss 8. Old-version Discuss and End buttons do nothing -- no discussion opened, a current one left alone, no Activity Log write", async (t) => {
  const { log, env, state } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "refine");
  const v2 = await handleStrategyRefinement(env, state, "Tighten the timeline.");
  assert.strictEqual(v2.strategy!.proposal!.proposalVersion, 2);
  await handleInterventionApproval(env, v2, 2, "discuss");
  const requestsBefore = log.requests.length;

  await handleInterventionApproval(env, v2, 1, "discuss");
  const after = await handleInterventionApproval(env, v2, 1, "end_discussion");

  assert.strictEqual(after.strategy?.discussion?.proposalVersion, 2, "the v2 discussion is still open");
  assert.strictEqual(after.awaiting, "strategy_discussion");
  assert.deepStrictEqual(notionWrites(log.requests.slice(requestsBefore)), [], "a stale Discuss/End press writes nothing to Notion");
  assert.match(log.sentTexts.at(-1)!, /already been resolved or superseded -- nothing to do/);
});

test("Discuss 9. End returns the Work to the proposal awaiting a decision and re-sends its four buttons; the pointer is released only if it is still this Work's", async (t) => {
  const { log, env, state, store } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");
  await handleStrategyDiscussion(env, state, "Why phase two?");
  const proposalBefore = structuredClone(state.strategy?.proposal);

  const after = await handleInterventionApproval(env, state, 1, "end_discussion");

  assert.strictEqual(after.strategy?.discussion, undefined);
  assert.strictEqual(after.awaiting, undefined);
  assert.strictEqual(after.stage, "awaiting_intervention_approval");
  assert.strictEqual(after.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL");
  assert.deepStrictEqual(after.strategy?.proposal, proposalBefore);
  assert.strictEqual(store.get(WORKSPACE_POINTER), undefined);
  assert.deepStrictEqual(log.sentButtons.at(-1), after.pendingActionSummary!.buttons, "the proposal's own four buttons come back");

  // Another Work took the pointer in the meantime: ending must not wipe it.
  await handleInterventionApproval(env, state, 1, "discuss");
  store.set(WORKSPACE_POINTER, "another-work");
  await handleInterventionApproval(env, state, 1, "end_discussion");
  assert.strictEqual(store.get(WORKSPACE_POINTER), "another-work");
});

test("Discuss 10. Revise is the unchanged Refine path: the discussion closes, Martin's own instruction makes v2, and nothing from the discussion reaches the revision", async (t) => {
  const log = mockFetch(t);
  const { kv, store } = memoryKv();
  const env = fakeEnv({ STATE_KV: kv });
  const revisionSystems: string[] = [];
  const base = fakeAi(SUFFICIENT_DIAGNOSIS);
  const { ai } = discussionAi(() => JSON.stringify({ answer: "UNIQUE-DISCUSSION-ANSWER about the rollout." }), {
    run: async (model: any, opts: any) => {
      const system = String(opts?.messages?.[0]?.content ?? "");
      if (system.includes("revise this artifact")) revisionSystems.push(system + String(opts?.messages?.[1]?.content ?? ""));
      return base.run(model, opts);
    },
  } as any);
  env.AI = ai;
  const state = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  await handleInterventionApproval(env, state, 1, "discuss");
  await handleStrategyDiscussion(env, state, "UNIQUE-DISCUSSION-QUESTION: is the rollout too fast?");

  const refining = await handleInterventionApproval(env, state, 1, "refine");
  assert.strictEqual(refining.strategy?.discussion, undefined, "Revise closes the discussion");
  assert.strictEqual(refining.awaiting, "strategy_refinement_reason");
  assert.strictEqual(store.get(WORKSPACE_POINTER), state.workId, "the typed instruction will reach this Work");

  const after = await handleStrategyRefinement(env, refining, "Make phase one six weeks.");

  assert.strictEqual(after.strategy!.proposal!.proposalVersion, 2, "the existing Refine/versioning path made v2");
  assert.strictEqual(after.strategy?.approvalState, "AWAITING_INTERVENTION_APPROVAL");
  assert.strictEqual(revisionSystems.length, 1);
  assert.ok(revisionSystems[0].includes("Make phase one six weeks."), "Martin's own instruction drives the revision");
  assert.ok(!revisionSystems[0].includes("UNIQUE-DISCUSSION"), "no discussion question or answer is passed into Revise");
  assert.strictEqual(store.get(WORKSPACE_POINTER), undefined, "the pointer is released once the instruction is consumed");
  assert.ok(log.sentTexts.some((s) => s.includes("✅ Proposal v2 ready below")), "the Revise run's status message ends on the new version");
});

test("Discuss 11. Approve during a discussion closes it and then approves exactly as before", async (t) => {
  const { log, env, state, store } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");

  const after = await handleInterventionApproval(env, state, 1, "approve");

  assert.strictEqual(after.strategy?.discussion, undefined);
  assert.strictEqual(store.get(WORKSPACE_POINTER), undefined);
  assert.strictEqual(after.strategy?.approvalState, "APPROVED");
  assert.ok(log.handoffCreateBody, "the Finance Handoff is created as before");
});

test("Discuss 12. Reject during a discussion closes it and then rejects exactly as before", async (t) => {
  const { env, state, store } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");

  const after = await handleInterventionApproval(env, state, 1, "reject");

  assert.strictEqual(after.strategy?.discussion, undefined);
  assert.strictEqual(store.get(WORKSPACE_POINTER), undefined);
  assert.strictEqual(after.strategy?.approvalState, "REJECTED");
});

test("Discuss 13. The re-pickup guard still refuses while a discussion is open", async (t) => {
  const { env, state } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");
  env.AI = forbiddenAi();

  const after = (await handlePickup(env, state, STRATEGY_SKILLS)).state;
  assert.strictEqual(after.strategy?.discussion?.proposalVersion, 1, "the open discussion is untouched");
  assert.strictEqual(after.strategy!.proposal!.proposalVersion, 1);
});

test("Discuss 14. With the pointer claimed, a plain Workspace message reaches the Strategy discussion handler through the router's existing pointer check", async (t) => {
  const { env, state, calls } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");
  (env as any).WORK_SESSION = {
    idFromName: (id: string) => id,
    get: (id: string) => ({
      getState: async () => (id === state.workId ? state : undefined),
      handleTextReply: async (text: string) => resolveAwaitingHandler(state)!(env, state, text, STRATEGY_SKILLS),
    }),
  };

  await routeIncomingText(env, -1004435157576, "Why phase two?", 100);

  assert.strictEqual(calls.length, 1, "the typed message became a discussion question");
  assert.strictEqual(calls[0].user, "Why phase two?");
});

test("Status 1. The pickup status message shows the real steps in order, ends on the result, and never shows evidence text; the typing indicator runs", async (t) => {
  const { log } = await presentedProposal(t);
  const statuses = log.sentTexts.filter((s) => s.startsWith("Hat: Strategy Analyst.\n\n🧭"));
  const final = statuses.at(-1)!;
  const order = [
    "✓ Reading the Sales -> Strategy Handoff",
    "✓ Checking the Sales boundary record, the Commercial Value Evidence block and the Matter",
    "✓ Planning which Strategy Skills (if any) this diagnosis needs",
    "✓ Establishing the situation and running the diagnosis",
    "✓ Developing the full Strategic Intervention Proposal",
    "✓ Checking the drafted proposal is complete",
    "✓ Checking the proposal against the approval gates",
    "✅ Proposal v1 ready below -- awaiting your decision.",
  ];
  let at = -1;
  for (const step of order) {
    const next = final.indexOf(step);
    assert.ok(next > at, `"${step}" appears, in order, in:\n${final}`);
    at = next;
  }
  assert.match(final, /^Hat: Strategy Analyst\.\n\n🧭 Strategy Analyst — M-12/, "the header names the Matter by its token once known");
  assert.ok(statuses.every((s) => !s.includes("late delivery")), "status lines never carry evidence text");
  assert.ok(log.requests.some((r) => r.endsWith("/sendChatAction")), "the typing indicator was shown during the AI work");
});

test("Status 2. Reading approved Call Notes shows as its own step, naming only the record ID", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, { callNotesId: "CN-007", callNotesAttestation: attestation });
  const env = fakeEnv();
  env.AI = fakeAi(NO_RECOMMENDATION_DIAGNOSIS);

  await handlePickup(env, fakeState(), STRATEGY_SKILLS);

  const final = log.sentTexts.filter((s) => s.startsWith("Hat: Strategy Analyst.\n\n🧭")).at(-1)!;
  assert.match(final, /✓ Read approved Call Notes CN-007 \(direct-page Sources, read-only, attestation re-verified\)/);
  assert.match(final, /✅ Diagnosis ready below/);
  assert.ok(!final.includes("20 staff hours"), "the Call Notes body never appears in the status");
});

test("Status 3. A held pickup marks the step it stopped on and ends on the hold", async (t) => {
  const log = mockFetch(t, { sourceBoundaryMarker: null });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  await handlePickup(env, fakeState(), STRATEGY_SKILLS);

  const final = log.sentTexts.filter((s) => s.startsWith("Hat: Strategy Analyst.\n\n🧭")).at(-1)!;
  assert.match(final, /✗ Checking the Sales boundary record, the Commercial Value Evidence block and the Matter\n⛔ Held -- the reason is below\./);
});

test("Status 4. A discussion question shows its own steps and ends on the answer", async (t) => {
  const { log, env, state } = await presentedProposal(t);
  await handleInterventionApproval(env, state, 1, "discuss");

  await handleStrategyDiscussion(env, state, "Why phase two?");

  const final = log.sentTexts.filter((s) => s.startsWith("Hat: Strategy Analyst.\n\n🧭")).at(-1)!;
  for (const step of [
    "✓ Checked this discussion is still on proposal v1",
    "✓ Loading the Strategy Analyst's governance from Notion",
    "✓ Gathering what this Work holds: the evidence captured at pickup, 0 Skill findings, the diagnosis, proposal v1",
    "✓ Asking the AI (Strategy discussion task)",
    "✅ Answered below -- proposal v1 is unchanged.",
  ]) {
    assert.ok(final.includes(step), `"${step}" in:\n${final}`);
  }
});

test("Subrequest budget: a full pickup's status costs at most 1 send + 7 edits and ONE typing action (HO-86, 2026-10-08: the refresh loop exhausted the Worker's subrequest budget)", async (t) => {
  const { log } = await presentedProposal(t);
  const typing = log.requests.filter((r) => r.endsWith("/sendChatAction")).length;
  const edits = log.requests.filter((r) => r.endsWith("/editMessageText")).length;
  assert.strictEqual(typing, 1, "one typing signal for the whole AI-backed run");
  assert.ok(edits <= 7, `status edits are capped (got ${edits})`);
});

// ---------------------------------------------------------------------------
// Evidence order 1a -- the Handoff's direct-page Sources property.
//
// A Sources-enabled Handoff declares, structurally, which canonical pages
// its evidence lives on. The pickup resolves and validates those pages
// FIRST (exact page fetch, route contract, real parent database,
// Entity/Matter binding, Status, registry fields, recorded attestation),
// and a defective, unverifiable or uncontracted declaration stops the
// pickup through the existing Clarification path -- never a fallback to
// the narrative, never a fallback to the free-text reference. Legacy
// Handoffs (no Sources property) are untouched by every test below.
// ---------------------------------------------------------------------------

const SUBSTANTIVE_NARRATIVE = `Recurring client complaints about late delivery over two quarters, tied to a warehouse capacity constraint.\n\n${DEFAULT_COMMERCIAL_VALUE_EVIDENCE_BLOCK}`;

test("Sources: the canonical Call Notes page is the evidence base even when the Handoff narrative is substantive -- authoritative because declared, and never duplicated into the Handoff", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    verifiedFacts: SUBSTANTIVE_NARRATIVE,
  });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(NO_RECOMMENDATION_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "the direct page id replaces the exact-title search entirely");
  assert.deepStrictEqual(
    log.blockReads.filter((id) => id === SOURCES_PAGE_ID),
    [],
    "the canonical record's page body is never read -- its Note property is the evidence",
  );
  const prompt = prompts.find((p) => p.includes("Call_Notes_ID: CN-007"));
  assert.ok(prompt, "the diagnosis prompt carries the governed Call Notes registry fields");
  assert.ok(prompt!.includes(DEFAULT_CALL_NOTES_NOTE), "the canonical record's NOTE is the substantive evidence in the prompt");
  assert.ok(
    prompt!.includes("canonical page named in the Handoff's Sources property"),
    "the evidence base is labelled as coming from the declared canonical page",
  );
  assert.ok(
    !prompt!.includes("Recurring client complaints about late delivery"),
    "the Handoff's own narrative is NOT the evidence base for a Sources-enabled Handoff -- the declared canonical page is authoritative",
  );
});

test("Sources: a defective Sources declaration stops the pickup as a clarification BEFORE any AI call -- no fallback to the narrative", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: ["https://www.notion.so/not-an-exact-page"],
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    verifiedFacts: SUBSTANTIVE_NARRATIVE,
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.awaiting, "strategy_clarification");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis runs on a Handoff whose declared sources are defective");
  const message = log.sentTexts.join("\n");
  assert.match(message, /Clarification needed/);
  assert.match(message, /cannot be resolved to an exact page/, "the clarification names the exact defect");
  assert.ok(
    !message.includes("Recurring client complaints about late delivery"),
    "the narrative is never substituted as evidence once the Sources declaration is defective",
  );
  const heldPatch = lastHandoffPatch(log);
  assert.strictEqual(heldPatch.properties.Status.select.name, "Held", "the Handoff is HELD for clarification, not silently diagnosed from something else");
});

test("Sources: an unproven canonical page stops the pickup -- neither the body nor the Note of an unproven record is ever read, the attestation gate holds on the Sources path too", async (t) => {
  const marker = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const tampered = marker.replace(/fields_hash=[0-9a-f]+/, `fields_hash=${"0".repeat(64)}`);
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    callNotesAttestation: tampered,
    verifiedFacts: SUBSTANTIVE_NARRATIVE,
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.ok(!log.blockReads.includes(SOURCES_PAGE_ID), "the body of an unproven record is never retrieved");
  assert.match(log.sentTexts.join("\n"), /fields_hash does not match/);
});

test("Sources: a Superseded canonical page is refused -- no approved current evidence is diagnosed from", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    callNotesStatus: "Superseded",
    verifiedFacts: SUBSTANTIVE_NARRATIVE,
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.match(log.sentTexts.join("\n"), /only Ready or Consumed/);
});

test("Sources: an already-Consumed canonical page still carries approved evidence -- Strategy's read is idempotent, and never writes", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    callNotesStatus: "Consumed",
    verifiedFacts: SUBSTANTIVE_NARRATIVE,
  });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(NO_RECOMMENDATION_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered", "a Consumed record was already consumed by Sales -- its approved evidence is still read here, read-only");
  assert.ok(!log.blockReads.includes(SOURCES_PAGE_ID), "still no body read -- the Note comes from the record's own properties");
  assert.ok(
    log.callNotesRequests.every((request) => /^(GET|POST) /.test(request)),
    `Strategy only ever reads the canonical record (requests: ${log.callNotesRequests.join(" | ")}) -- a PATCH would be a second consumer`,
  );
});

test("Sources: a free-text Call_Notes_ID disagreeing with the canonical page is refused -- conflicting references, never resolved by letting one transport win", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    reasonCallNotesId: "CN-999",
    callNotesAttestation: attestation,
    verifiedFacts: SUBSTANTIVE_NARRATIVE,
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  const message = log.sentTexts.join("\n");
  assert.match(message, /conflicting references/);
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "neither id is looked up -- a conflicted Handoff establishes nothing");
});

test("Sources: a Sources-enabled Handoff needs no free-text Call_Notes_ID at all -- the canonical page stands alone", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesAttestation: attestation,
  });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(NO_RECOMMENDATION_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "delivered");
  assert.strictEqual(log.callNotesQueryBodies.length, 0, "no reference to search for -- the page id is the whole reference");
  const prompt = prompts.find((p) => p.includes("Call_Notes_ID: CN-007"));
  assert.ok(prompt, "the registry fields of the canonical record reach the diagnosis prompt");
  assert.ok(prompt!.includes(DEFAULT_CALL_NOTES_NOTE), "with the record's own Note as the substantive evidence");
});

test("Sources: a Handoff already claimed for another Work is refused before any source page is fetched", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    sourcesUrls: [SOURCES_PAGE_URL],
    callNotesId: "CN-007",
    callNotesAttestation: attestation,
    initialStatus: "Picked-up",
    verifiedFacts: SUBSTANTIVE_NARRATIVE,
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.strategy?.diagnosis, undefined, "must not process a Handoff that isn't genuinely Pending");
  assert.strictEqual(log.handoffPatchBodies.length, 0, "refused before any processing -- no Notion write occurs");
  assert.ok(
    !log.requests.some((request) => request.includes(SOURCES_PAGE_ID)),
    "the claim boundary holds BEFORE the Sources path runs -- no canonical page is even fetched",
  );
});

// ---------------------------------------------------------------------------
// The source-based Handoff end to end at this boundary: a Sales -> Strategy
// Handoff whose operational identity is the opaque token pair INSIDE its
// Sources. The binding, the Matter Status and the source-boundary marker all
// come from the ONE context resolution; the canonical pages the payload also
// names are cross-checked against it and can only ever refuse, never bind.
// ---------------------------------------------------------------------------

test("Sources-based pickup: a Sales -> Strategy Handoff carrying the opaque pair in Sources (and no token properties at all) -- binding, marker and Matter Status all come from the ONE resolution, and the proposal reaches the approval preview", async (t) => {
  const attestation = await buildRecordApprovalMarker(CALL_NOTES_APPROVAL_RECORD, "Approved");
  const log = mockFetch(t, {
    callNotesAttestation: attestation,
    sourcesUrls: [ENTITY_SOURCE_URL, MATTER_SOURCE_URL, SOURCES_PAGE_URL],
    callNotesId: "CN-007",
  });
  const env = fakeEnv();
  const prompts: string[] = [];
  env.AI = recordAi(fakeAi(SUFFICIENT_DIAGNOSIS), prompts);

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(
    result.strategy?.approvalState,
    "AWAITING_INTERVENTION_APPROVAL",
    "pickup must reach the approval preview on the identity its Sources establish -- no token property exists anywhere on the record",
  );
  assert.ok(log.sentTexts.some((m) => /Strategy Proposal Ready for Review/i.test(m)), "the proposal is presented -- identity never required a token property");
  const prompt = prompts.find((p) => p.includes("E-47"));
  assert.ok(prompt, "the prompt carries the operational Entity token the Sources declared");
  assert.ok(prompt!.includes("M-12"), "the prompt carries the operational Matter token the Sources declared");
  assert.strictEqual(
    log.requests.filter((r) => r.includes("matters-ds/query")).length,
    1,
    "the token pair resolves through exactly ONE authorized operational-store lookup, and nothing is searched twice",
  );
  assert.ok(
    log.requests.includes(`GET https://api.notion.com/v1/pages/${ENTITY_PAGE_ID}`),
    "the canonical Entity artifact is fetched by its exact page id, and cross-checked against that binding",
  );
  assert.ok(
    log.requests.includes(`GET https://api.notion.com/v1/pages/${MATTER_PAGE_ID}`),
    "the canonical Matter artifact is fetched by its exact page id, and cross-checked against that binding",
  );
});

test("Sources-based pickup: a canonical Matter source whose Matter_ID disagrees with the Handoff's Matter token is refused -- a page can only ever refuse the binding, never substitute for the token", async (t) => {
  const log = mockFetch(t, { sourcesUrls: [SOURCE_BINDING_ENTITY_URL, SOURCE_BINDING_MATTER_URL] });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.diagnosis, undefined, "no diagnosis is produced");
  const message = log.sentTexts.join("\n");
  assert.match(
    message,
    /carries Matter_ID "M-99" but this Handoff's Matter token is "M-12" -- the source is not this Handoff's Matter/,
    "the refusal names the exact page and the exact contradiction",
  );
  assert.ok(!log.sentTexts.some((m) => /Strategy Proposal Ready for Review/i.test(m)), "never presented to Martin");
});

test("Sources-based pickup: a source-boundary marker bound to OTHER identity tokens than this pickup resolved is unbound evidence -- the pickup fails closed before any AI call", async (t) => {
  const log = mockFetch(t, {
    sourcesUrls: [ENTITY_SOURCE_URL, MATTER_SOURCE_URL],
    // The write claims a source-boundary check over an operational identity
    // this pickup's own token resolution never produced.
    sourceBoundaryMarker: buildSourceBoundaryMarker({ entityToken: "E-999", matterToken: "M-999" }, "Passed", ["entityName", "matterName"]),
  });
  const env = fakeEnv();
  env.AI = forbiddenAi();

  const result = (await handlePickup(env, fakeState(), STRATEGY_SKILLS)).state;
  assert.strictEqual(result.stage, "strategy_blocked");
  assert.strictEqual(result.strategy?.sourceBoundaryAttestation, undefined, "unbound evidence is never accepted as a recorded check");
  const message = log.sentTexts.join("\n");
  assert.match(message, /source-boundary attestation is not usable/, "the defect stops the pickup through the existing handleBlocked path");
  assert.ok(!log.sentTexts.some((m) => /Strategy Proposal Ready for Review/i.test(m)), "never presented to Martin");
});
