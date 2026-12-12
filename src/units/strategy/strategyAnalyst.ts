import type { Env, Unit, WorkState } from "../../types";
import type { ResolvedActionSkillSet } from "../../platform/skillRegistry";
import type { PickupResult } from "../unitManifest";
import { getPage, plainText, richText, richTextLong, select, title, updatePage } from "../../notion";
import { generate, generateWithOutcome, type GeneratePromptParts } from "../../ai";
import { logActivity } from "../../log";
import { getWorkspaceTarget, sendOperationsMessage, sendWorkspaceHatMessage, withWorkspaceTypingIndicator, type InlineButton } from "../../telegram";
import { clearActiveWorkIdIfMatches, setActiveWorkId } from "../../sessionRouting";
import { classifyOutboundText } from "../../ai/outboundGate";
import { getGovernance, UNIVERSAL_ROLE_CONTRACT_PAGE_ID } from "../../governance";
import { evaluateHandoffContext } from "../../dataBoundary/policy";
import type { HandoffContextEvaluationResult } from "../../dataBoundary/types";
import { claimPendingHandoff, closeHandoffIfOpen, closeHandoffOnResult } from "../../handoffLifecycle";
import { MAX_RESULT_EVIDENCE_CONTENT_CHARS, recordResultEvidence } from "../../resultReview";
import { createHandoff, updateHandoff, textContainsIdentityValue, parseSourceBoundaryMarker, type KnownIdentityField, type SourceBoundaryEvidence } from "../../handoffWriter";
import { resolveMatterFromText, resolveEntityMatterFromTokens } from "../../identityResolution";
import type { AccessContext } from "../../access";
import { mintApprovalProofForWork, workSessionContext } from "../../access";
import { recordWorkAction } from "../dispatch";
import { advanceWorkStatus, finishWorkStatus, noteWorkStatus, startWorkStatus, workStatusHeader } from "../../runtime/workStatus";
import type { ApprovalProof } from "../../types";
import { describeAiFailure, findingsText, runStrategySkillCycle, type StrategySkillFinding } from "./strategySkillCycle";
import { hasSubstantiveEvidence, readApprovedCallNotesEvidence, readCallNotesSourceEvidence, readGoogleDocSourceEvidence, strategyClarificationReason } from "./strategyEvidence";
import {
  extractHandoffSources,
  resolveHandoffContextBinding,
  resolveHandoffSources,
  sourcesRichText,
  type HandoffSourceBinding,
  type HandoffSourceWriteEntry,
  type HandoffSourcesResolution,
} from "../../handoffSources";
import { serializeStrategyBoundaryRepresentation, buildStrategyBoundaryRepresentation, type StrategyProposal } from "../../handoffContracts/strategyBoundary";
import { parseCommercialValueEvidenceBlock } from "../../handoffContracts/commercialValueEvidence";
import { kvPut } from "./../../kvStore";
import { approveAndSaveRow, captureApprovedOutput } from "../../outputDelivery";

import { strategyOf } from "./strategyState";
/**
 * Strategy Analyst execution -- one dedicated runtime for the Strategy
 * Unit's single active Hat (governance retrieval -> Handoff context reconstruction ->
 * structured AI judgment -> deterministic post-check -> delivery ->
 * optional Martin-approved downstream Handoff). No parallel architecture
 * introduced -- this reuses the same WorkSession/Handoff/closed-context/
 * logging/Telegram mechanisms every other Unit already uses.
 */

// Canonical Notion governance source for this Hat, verified live before
// implementation. Explicit page ID, not title search, per the Universal
// Role Contract's evidence rule.
const STRATEGY_ANALYST_HAT_DEFINITION_PAGE_ID = "3e2cb004-e583-8115-8b1c-e479690a1264";

const HAT_NAME = "Strategy Analyst";

/**
 * The Access context for a write performed on behalf of this Work item's
 * own recorded Action, optionally carrying an ApprovalProof that a
 * verified approval callback has just minted by consuming the staged
 * approval it corresponds to.
 *
 * The Action is NOT named here -- it is read off the Work by
 * `workSessionContext(state)`, so this helper cannot choose which Action its
 * write is judged by.
 *
 * `commit_diagnosis` is the only approval-gated Action Strategy declares (see
 * strategyManifest.ts), so `proof` is supplied only at the two createHandoff
 * sites reached from an approval callback. The Matter operational-status
 * advance and the inbound Handoff this work item was picked up from are
 * execution bookkeeping on records it already owns, and correctly need no
 * proof.
 */
function strategyAnalystAccess(state: WorkState, proof?: ApprovalProof) {
  return workSessionContext(state, proof);
}

/**
 * The Action a Strategy Work is performing while it is diagnosing, and the one
 * it is performing while it commits an approved diagnosis as an outbound Work
 * Handoff. Declared here and mirrored by name in strategyManifest.ts, the same
 * way tokenSafeProposal.ts owns the Proposal action names for salesManifest.ts
 * -- the manifest declares the registry, this module owns the constant its own
 * code records, and the dependency only ever points manifest -> module.
 */
export const DIAGNOSE_ACTION = "diagnose" as const;
export const COMMIT_DIAGNOSIS_ACTION = "commit_diagnosis" as const;

export interface StrategySituation {
  symptoms?: string;
  businessConditions?: string;
  constraints?: string;
  consequences?: string;
  stakeholders?: string;
  objectives?: string;
}

export interface StrategyDiagnosisSteps {
  symptom?: string;
  problem?: string;
  cause?: string;
  /**
   * Whether the stated cause is actually supported by the supplied
   * evidence ("do not assert causation without sufficient support"). This
   * answers ONE of three separate questions a diagnosis must keep apart:
   * (1) is the problem supported by evidence -- `StrategyDiagnosisResult.sufficient`;
   * (2) is the causal explanation supported -- this field;
   * (3) is the recommended direction supported -- `directionSupport`.
   * Never taken on trust -- see evaluateCausationDiscipline. An unsupported
   * cause is never presented as established: it is kept as an explicit,
   * labelled hypothesis (see applyUnprovenCauseDiscipline).
   */
  causationSupported?: boolean;
  constraint?: string;
  consequence?: string;
}

/**
 * Whether the RECOMMENDED DIRECTION is itself supported by the evidence,
 * independently of whether the diagnosed cause is. `supported`: the
 * evidence actually backs this direction (not merely that it sounds
 * sensible). `dependsOnUnsupportedCause`: the direction only makes sense if
 * the diagnosed cause is true. A direction that does not rest on the cause
 * (for example, one that investigates or resolves the unproven cause
 * itself) may proceed while the cause stays unproven; one that materially
 * depends on an unsupported cause may not.
 */
export interface StrategyDirectionSupport {
  supported: boolean;
  dependsOnUnsupportedCause: boolean;
}

export interface StrategicProblemFraming {
  statement?: string;
  whyItMatters?: string;
  keyDrivers?: string;
  strategicTension?: string;
  materialUncertainty?: string;
}

export interface StrategicOption {
  name: string;
  intendedEffect?: string;
  rationale?: string;
  evidenceBasis?: string;
  assumptions?: string;
  constraintsRisks?: string;
  conditionsForSuccess?: string;
}

/**
 * The full structured output of a Strategy diagnosis. `sufficient: false`
 * means Strategy stopped per one of the Hat Definition's own stop
 * conditions -- everything below `blockedReason` is then absent, never
 * partially filled with a guess.
 */
export interface StrategyDiagnosisResult {
  sufficient: boolean;
  blockedCategory?: string;
  blockedReason?: string;
  situation?: StrategySituation;
  diagnosis?: StrategyDiagnosisSteps;
  strategicProblem?: StrategicProblemFraming;
  options?: StrategicOption[];
  recommendedDirection?: string;
  /** Required whenever a recommendedDirection is given and the cause is not marked supported -- see evaluateCausationDiscipline. */
  directionSupport?: StrategyDirectionSupport;
  recommendationRationale?: string;
  /** Required whenever sufficient=true but no recommendedDirection is given -- states what must be resolved first, per step 6 of the operating procedure. */
  noRecommendationReason?: string;
  evidenceSources?: string;
  assumptions?: string;
  unresolvedQuestions?: string;
}

/** Everything in StrategyProposal except the two identifiers this module assigns itself (proposalId, proposalVersion). */
type RawStrategyProposal = Omit<StrategyProposal, "proposalId" | "proposalVersion">;

/**
 * Reconstructs the strategic question and supplied context directly from
 * the Handoff's own canonical Notion record, evaluated through the same
 * closed-context contract Finance uses -- following the governed evidence
 * order (Handoff evidence, then approved Call Notes read-only, then
 * Clarification Needed for a fact still unresolved; see
 * strategyEvidence.ts). Identity is read as the opaque Entity/Matter token
 * the sending Unit embedded on the Handoff, never a real Name -- this Hat
 * never resolves those tokens by traversing or discovering unrelated
 * records.
 */
/**
 * Reads the Handoff this Work item was picked up from, and evaluates whether
 * its recorded evidence is sufficient to diagnose the situation at all.
 *
 * Takes the caller's AccessContext rather than building one: this helper is
 * a read performed on behalf of the Work, not a registered operation of its
 * own, and the Work's recorded Action is what permits (or refuses) it.
 */
/**
 * What resolveStrategyHandoffContext returns: the shared context-evaluation
 * result plus -- for a Sources-enabled Handoff only -- the binding its own
 * canonical sources proved (page ids, operational tokens, Matter Status) and
 * the exact source ids that proof validated. handlePickup consumes those two
 * fields so the pickup never performs a SECOND identity lookup to learn the
 * Matter's page id/Status, nor reads the Handoff's token properties to bind
 * the source-boundary attestation marker: this resolution is the only
 * identity resolution the pickup makes. Legacy Handoffs carry neither field
 * and behave exactly as before.
 */
export type StrategyHandoffContextResult = HandoffContextEvaluationResult & {
  sourceBinding?: HandoffSourceBinding;
  sourceRefIds?: string[];
};

export async function resolveStrategyHandoffContext(
  env: Env,
  handoffId: string,
  access: AccessContext,
  progress?: { advance(step: string): Promise<void>; note(step: string): void },
): Promise<StrategyHandoffContextResult> {
  try {
    const handoff = await getPage(env, handoffId, access);
    const handoffEvidence = plainText(handoff.properties["Verified Facts & Sources"]) || plainText(handoff.properties.Reason);
    // Required Next Action is where a human naturally writes refinement
    // guidance when returning a Held Handoff to Pending directly in Notion
    // (rather than through the bot's own Telegram reply flow, which
    // appends to Verified Facts & Sources instead -- see
    // handleStrategyClarification) -- confirmed live: a detailed
    // evidence-bounded reframing written there was silently never read,
    // so re-diagnosis saw only the unchanged original evidence and
    // reproduced the identical Held outcome. Always folded in here so
    // guidance reaches the diagnosis regardless of which path supplied it.
    const requiredNextAction = plainText(handoff.properties["Required Next Action"]);

    // ---- Step 0: the Handoff's identity binding + direct-page Sources -----
    // The Handoff's operational identity comes from ONE resolution -- never
    // from this Unit reading the retired `Entity_Token`/`Matter_Token`
    // properties (deleted from the live schema; written and read nowhere).
    // That resolution takes the opaque token entries from the Handoff's own
    // `Sources` payload and resolves them through the authorized operational
    // stores, so a pair that cannot be established is refused rather than
    // inferred. A Handoff with no `Sources` property establishes nothing: it
    // resolves `legacy` only if its route contract declares the route
    // generic, in which case it carries no Entity/Matter binding at all and
    // nothing is invented to fill that gap -- while the evidence order below
    // runs exactly as it always has for the free-text reference it still
    // declares. A
    // SOURCES-ENABLED Handoff has every reference resolved and validated
    // here FIRST -- the exact page fetched by id (never a database search),
    // its real parent database, the route contract, the Entity/Matter
    // relationship proof for its binding, its Status, its registry fields
    // and its recorded Approval Attestation -- and when that resolution
    // names a canonical Call Notes page, THAT page is this Handoff's
    // authoritative evidence (step 1a below; the producer declares its
    // evidence lives on the canonical record and deliberately does not
    // duplicate it into the Handoff). A defective, unverifiable or
    // uncontracted declaration stops the pickup with the exact reason
    // through the existing Clarification path -- never a fallback to
    // narrative, and the free-text Call_Notes_ID reference is never
    // consulted as a fallback for a canonical page.
    const sourcesExtraction = extractHandoffSources(handoff.properties);
    if (!sourcesExtraction.ok) {
      return {
        success: false,
        insufficientContext: {
          isInsufficient: true,
          category: "unresolved material fact",
          reason: strategyClarificationReason(handoffEvidence, sourcesExtraction.reason),
        },
      };
    }
    if (sourcesExtraction.mode === "sources") {
      await progress?.advance("The Handoff declares direct-page sources -- resolving the canonical pages it names");
    }
    const binding = await resolveHandoffContextBinding(env, {
      properties: handoff.properties,
      route: {
        fromUnit: plainText(handoff.properties["From Unit"]),
        toUnit: plainText(handoff.properties["To Unit"]),
      },
      access,
    });
    if (!binding.ok) {
      return {
        success: false,
        insufficientContext: {
          isInsufficient: true,
          category: "unresolved material fact",
          reason: strategyClarificationReason(handoffEvidence, binding.reason),
        },
      };
    }
    // The binding is what everything downstream acts on: for a Sources-
    // enabled Handoff these are the values the canonical records THEMSELVES
    // carry (proved, not read off this record), and -- carried out of this
    // resolution into the Work -- what handlePickup binds the source-boundary
    // attestation marker to, so no second identity lookup path exists.
    const entityToken = binding.entityToken;
    const matterToken = binding.matterToken;
    const resolvedSources: HandoffSourcesResolution | null = binding.mode === "sources" ? binding.sources : null;
    const sourceBinding = binding.mode === "sources" ? binding.binding : null;
    const sourceRefIds = binding.mode === "sources" ? binding.sources.sources.map((s) => s.id) : null;

    // ---- Evidence order 0 -> 1a -> 1a' -> 1 -> 2 -> 3 -> 4 ----------------
    // 1a. A canonical Call Notes page named in the Handoff's Sources
    //     property (Sources-enabled Handoffs only) is the authoritative
    //     evidence -- read read-only and idempotently through the shared
    //     gate 6, after the resolver proved everything gates 1-5 prove.
    // 1a'. Otherwise a canonical Google Doc source (Sources-enabled
    //     Handoffs only, on a route whose contract permits google_doc) --
    //     its registration binding to this Handoff's Matter and its actual
    //     file type already verified by the resolver -- read read-only
    //     through the Docs API as the evidence base.
    // 1. The Handoff's own approved evidence, whenever it is substantive
    //    (legacy Handoffs unchanged; also a Sources-enabled Handoff that
    //    declares no canonical Call Notes page and no Google Doc source).
    // 2. Otherwise the approved Call Notes record via the legacy free-text
    //    reference, read read-only and
    //    idempotently by Strategy itself -- strategyEvidence.ts owns the
    //    order, the six gates (the last of which reads the record's own
    //    `Note` property as the substantive evidence), and why this path never
    //    consumes.
    // 3. There is no other explicitly governed approved source today, so
    //    nothing else is looked up here BY DESIGN -- see strategyEvidence.ts.
    // 4. Still unresolved -> Clarification Needed naming the exact fact and
    //    why it materially affects the decision. Never a generic request.
    let evidenceBase: string;
    if (resolvedSources?.mode === "sources" && resolvedSources.callNotes) {
      await progress?.advance("The Handoff declares a canonical Call Notes source -- reading that approved record's own Note");
      const callNotes = readCallNotesSourceEvidence(resolvedSources.callNotes);
      if (!callNotes.ok) {
        return {
          success: false,
          insufficientContext: {
            isInsufficient: true,
            category: "unresolved material fact",
            reason: strategyClarificationReason(handoffEvidence, callNotes.reason),
          },
        };
      }
      console.log(
        `Strategy evidence: Sources-enabled handoff ${handoffId} -- read approved Call Notes ${callNotes.callNotesId} (Status ${callNotes.status}, via ${callNotes.via}, read-only, attestation re-verified) and its Note as the evidence base.`,
      );
      progress?.note(`Read approved Call Notes ${callNotes.callNotesId} (direct-page Sources, read-only, attestation re-verified)`);
      evidenceBase = [
        `=== Evidence source: approved Call Notes record ${callNotes.callNotesId} (canonical page named in the Handoff's Sources property; read-only, attestation re-verified against this record's registry fields) ===`,
        callNotes.evidenceText,
      ].join("\n");
    } else if (resolvedSources?.mode === "sources" && resolvedSources.googleDoc) {
      // A declared Google Doc source outranks the Handoff's own narrative
      // exactly like a declared canonical Call Notes page does: the
      // producer says its evidence lives on the canonical artifact and
      // deliberately does not duplicate it into the Handoff.
      await progress?.advance("The Handoff declares a canonical Google Doc source -- reading that document's content");
      const doc = await readGoogleDocSourceEvidence(env, resolvedSources.googleDoc);
      if (!doc.ok) {
        return {
          success: false,
          insufficientContext: {
            isInsufficient: true,
            category: "unresolved material fact",
            reason: strategyClarificationReason(handoffEvidence, doc.reason),
          },
        };
      }
      console.log(
        `Strategy evidence: Sources-enabled handoff ${handoffId} -- read Google Doc source ${doc.fileId} (Proposal ${doc.proposalId} v${doc.version}, read-only, registration binding verified to this Handoff's Matter) as the evidence base.`,
      );
      progress?.note(`Read Google Doc source ${doc.fileId} (direct-page Sources, read-only, binding verified)`);
      evidenceBase = [
        `=== Evidence source: canonical Google Doc ${doc.fileId} (Proposal ${doc.proposalId} v${doc.version}; named in the Handoff's Sources property; read-only, registration binding verified to this Handoff's Matter) ===`,
        doc.evidenceText,
      ].join("\n");
    } else if (hasSubstantiveEvidence(handoffEvidence)) {
      evidenceBase = handoffEvidence;
    } else if (!entityToken) {
      // Nothing of the Handoff's own, and no token to bind a governed record
      // to: fall through so the closed-context contract reports its own
      // reason for the missing Entity rather than a Call Notes reason for a
      // check that could not even have been attempted.
      evidenceBase = handoffEvidence;
    } else if (resolvedSources?.mode === "sources") {
      // The Sources path is enabled but names no canonical Call Notes page
      // and no Google Doc source, and the Handoff's own evidence is not
      // substantive. The free-text reference convention is never consulted
      // as a fallback here (the resolver already refused any free-text
      // Call_Notes_ID reference not backed by the canonical page), so
      // there is nothing else governed to read -- Clarification names the
      // exact gap.
      return {
        success: false,
        insufficientContext: {
          isInsufficient: true,
          category: "unresolved material fact",
          reason: strategyClarificationReason(
            handoffEvidence,
            `the Handoff's Sources property declares its sources but carries neither a canonical Call Notes page nor a validated Google Doc source, and the Handoff holds no substantive evidence of its own -- with the Sources path enabled the free-text Call_Notes_ID reference is never consulted as a fallback for it.`,
          ),
        },
      };
    } else {
      await progress?.advance("The Handoff holds no substantive evidence of its own -- reading the approved Call Notes record it references");
      const callNotes = await readApprovedCallNotesEvidence(
        env,
        handoff.properties,
        { entityToken, matterToken },
        access,
      );
      if (!callNotes.ok) {
        return {
          success: false,
          insufficientContext: {
            isInsufficient: true,
            category: "unresolved material fact",
            reason: strategyClarificationReason(handoffEvidence, callNotes.reason),
          },
        };
      }
      console.log(
        `Strategy evidence: order-1 Handoff evidence non-substantive for ${handoffId} -- read approved Call Notes ${callNotes.callNotesId} (Status ${callNotes.status}, via ${callNotes.via}, read-only, attestation re-verified) and its Note as the evidence base.`,
      );
      progress?.note(`Read approved Call Notes ${callNotes.callNotesId} (read-only, attestation re-verified)`);
      evidenceBase = [
        `=== Evidence source: approved Call Notes record ${callNotes.callNotesId} (order 2 -- the Handoff held no substantive evidence of its own; read-only, attestation re-verified against this record's registry fields) ===`,
        callNotes.evidenceText,
      ].join("\n");
    }

    const sanitizedContext = requiredNextAction ? `${evidenceBase}\n\n=== Required Next Action (from the Handoff record) ===\n${requiredNextAction}` : evidenceBase;

    const result: StrategyHandoffContextResult = evaluateHandoffContext(
      {
        handoffId,
        entityToken,
        matterToken,
        sanitizedContext,
        provenance: `notion:handoff:${handoffId}`,
        requiredCategory: "strategic question and supplied business-situation context",
      },
      "strategy.diagnosis",
    );
    if (sourceBinding) {
      // Source-based Handoff: carry the proved binding out of this single
      // resolution (see StrategyHandoffContextResult) so handlePickup binds
      // its Matter/Status facts and the source-boundary marker to the very
      // records this resolution validated -- no second lookup.
      result.sourceBinding = sourceBinding;
      result.sourceRefIds = sourceRefIds ?? undefined;
    }
    return result;
  } catch (err) {
    console.error(`Strategy Handoff context reconstruction failed for ${handoffId}`, err);
    return {
      success: false,
      insufficientContext: {
        isInsufficient: true,
        category: "handoff record access",
        reason: `Insufficient execution context: unable to access Handoff record ${handoffId}.`,
      },
    };
  }
}

/**
 * Reads the durable source-boundary attestation the SENDING execution
 * recorded on the Handoff itself at creation (handoffWriter's marker
 * channel) and validates that it is an explicitly recorded Passed result
 * BOUND to this Handoff's own operational identity: the entityToken/
 * matterToken this execution resolved for it (from its canonical Sources
 * when it is a source-based Handoff, from the legacy fields otherwise) and,
 * for a source-based Handoff, the exact source ids this execution's own
 * resolution validated (the marker's sources form). A marker bound to
 * anything else -- other tokens, other sources, none of this execution's --
 * is unbound evidence and fails closed.
 *
 * This is consumption of recorded evidence, not a re-performance of the
 * Sales boundary check: Strategy never re-runs the checks, never
 * scans content for identity, and never queries the Identity Resolution
 * Registry. Missing, malformed, Failed, or unbound evidence returns
 * { ok: false } so the pickup fails closed -- absence of identity-bearing
 * content is never treated as proof that Sales performed the check.
 */
async function readSourceBoundaryEvidence(
  env: Env,
  handoffId: string,
  tokens: { entityToken: string; matterToken: string; sourceRefIds?: string[] },
  access: AccessContext,
): Promise<SourceBoundaryEvidence> {
  try {
    const handoff = await getPage(env, handoffId, access);
    return parseSourceBoundaryMarker(plainText(handoff.properties.Reason), {
      handoffId,
      entityToken: tokens.entityToken,
      matterToken: tokens.matterToken,
      ...(tokens.sourceRefIds ? { sourceIds: tokens.sourceRefIds } : {}),
    });
  } catch (err) {
    console.error(`Strategy: source-boundary evidence read failed for handoff ${handoffId}`, err);
    return { ok: false, reason: "the Handoff record could not be read to retrieve the recorded source-boundary attestation" };
  }
}

/**
 * Reads the upstream Commercial Value Evidence block the sending Sales
 * execution wrote into this Handoff's "Verified Facts & Sources" at creation,
 * and structurally parses it (handoffContracts/commercialValueEvidence.ts).
 *
 * This is consumption of recorded provenance, never a re-performance of the
 * commercial-value evaluation: Strategy does not run the evaluator, does not
 * recompute a determination, and does not repair a malformed block -- an
 * absent or unparseable one returns { ok: false, reason } so the proposal
 * approval gate can fail closed and name the exact provenance gap. The
 * determination INSIDE a present block is deliberately not inspected here:
 * `Insufficient Evidence` is a valid, provenance-complete result to carry
 * forward, and Strategy's gate checks provenance rather than sufficiency.
 */
async function readCommercialValueEvidence(
  env: Env,
  handoffId: string,
  access: AccessContext,
): Promise<{ ok: true; block: string } | { ok: false; reason: string }> {
  try {
    const handoff = await getPage(env, handoffId, access);
    const parsed = parseCommercialValueEvidenceBlock(plainText(handoff.properties["Verified Facts & Sources"]));
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    return { ok: true, block: parsed.block };
  } catch (err) {
    console.error(`Strategy: Commercial Value Evidence read failed for handoff ${handoffId}`, err);
    return { ok: false, reason: "the Handoff record could not be read to retrieve the Commercial Value Evidence block" };
  }
}

// ---- Live status ------------------------------------------------------------
// Strategy reports its runs through the shared Runtime work-status service
// (src/runtime/workStatus.ts): one Workspace message per run, steps recorded
// only as the code actually starts them, never evidence text.

function strategyProgressHeader(state: WorkState, fallback: string): string {
  return workStatusHeader(HAT_NAME, state, fallback);
}

async function sendStrategyInProgressAck(env: Env, state: WorkState): Promise<void> {
  await startWorkStatus(env, state, HAT_NAME, strategyProgressHeader(state, "diagnosis"), "Preparing the diagnosis from the evidence on record");
}

/** Same mechanism, accurate wording for a revision -- a refinement never re-runs diagnosis, so it shouldn't say it is. */
async function sendStrategyRefinementInProgressAck(env: Env, state: WorkState, version: number): Promise<void> {
  await startWorkStatus(env, state, HAT_NAME, `${strategyProgressHeader(state, "proposal")} · revising v${version}`, "Loading the Strategy Analyst's governance from Notion");
}

interface StrategyGovernance {
  hatDefinition: string;
  universalRoleContract: string;
}

async function getStrategyGovernance(env: Env): Promise<StrategyGovernance | null> {
  const [hatDefinition, universalRoleContract] = await Promise.all([
    getGovernance(env, STRATEGY_ANALYST_HAT_DEFINITION_PAGE_ID, "Strategy Analyst Hat Definition"),
    getGovernance(env, UNIVERSAL_ROLE_CONTRACT_PAGE_ID, "Universal Role Contract"),
  ]);
  if (!hatDefinition || !universalRoleContract) return null;
  return { hatDefinition, universalRoleContract };
}

/**
 * Shared persona+behavior pair every Strategy Analyst prompt builder below
 * uses identically -- the same governance framing text, byte-for-byte,
 * that used to be the first five items of each function's own join array.
 * Factored out once three builders needed the identical pair, not before.
 */
function strategyGovernancePersonaBehavior(hatDefinition: string, universalRoleContract: string): Pick<GeneratePromptParts, "persona" | "behavior"> {
  return {
    persona:
      "You are executing the Strategy Analyst Hat, retrieved from ENIG's canonical Notion governance. The Universal Role Contract and Hat Definition are authoritative for role, authority limits, boundaries, and stop conditions -- follow them exactly as written.",
    behavior: ["=== UNIVERSAL ROLE CONTRACT (inherited by every Hat) ===", universalRoleContract, "=== HAT DEFINITION ===", hatDefinition].join("\n\n"),
  };
}

function buildDiagnosisPromptParts(hatDefinition: string, universalRoleContract: string): Pick<GeneratePromptParts, "persona" | "behavior" | "skillContent" | "context"> {
  return {
    ...strategyGovernancePersonaBehavior(hatDefinition, universalRoleContract),
    skillContent: [
      "=== TASK (execution mechanics -- not part of the governance above) ===",
      "Work through the canonical operating procedure: (1) establish the strategic question -- stop if materially ambiguous; (2) establish the situation (symptoms, business conditions, constraints, consequences, stakeholders, objectives); (3) diagnose using Symptom -> Problem -> Cause -> Constraint -> Consequence, never asserting causation without sufficient support; (4) frame the strategic problem (what it is, why it matters, key drivers, the strategic tension/decision, material uncertainty); (5) develop strategic options only where genuinely warranted -- if only one direction is strategically reasonable, say so rather than manufacturing alternatives; (6) recommend a direction only when the evidence supports that direction, otherwise state explicitly what must be resolved first.",
      "Information supplied in the context below is NOT automatically established fact merely because it came from another Hat or Unit -- distinguish evidence from interpretation, inference, implication, and recommendation throughout.",
      "You do not own commercial progression, pricing, or creative production -- those belong to Sales, Finance, and Creative respectively. If the work genuinely requires one of those first, or requires evidence that has not been supplied, say so as the blocked/insufficient reason rather than inventing the missing material yourself.",
      "Keep three questions separate and answer each honestly: (a) is the problem itself supported by the supplied evidence (sufficient); (b) is the diagnosed CAUSE supported -- set causationSupported true only if the supplied context actually supports that causal claim, never merely because it sounds plausible; (c) is the recommended DIRECTION supported by the evidence -- set directionSupport.supported true only if the evidence itself backs that direction. Evidence that a problem exists is not evidence of its cause, and evidence of a cause is not by itself evidence for a direction.",
      "If the cause is NOT supported, state it as an unproven hypothesis, never as established fact. You may still recommend a direction when that direction is itself supported by the evidence and does not rest on the unproven cause (set directionSupport.supported true and dependsOnUnsupportedCause false) -- for example a direction that investigates or resolves the unproven cause. If the direction materially depends on the unproven cause being true, or is itself not supported, do not recommend it: omit recommendedDirection and state in noRecommendationReason what must be established first.",
    ].join("\n\n"),
    context: [
      "=== RESPONSE FORMAT (execution mechanics -- not part of the governance above) ===",
      `Return JSON exactly matching this shape:
{
  "sufficient": true | false,
  "blockedCategory": "ambiguous_question | insufficient_evidence | evidence_interpretation_conflated | unresolved_assumption | wrong_unit | missing_approval | unresolved_interpretations | requires_invention" (only if sufficient=false),
  "blockedReason": "..." (only if sufficient=false -- state exactly what is missing/ambiguous and what would resolve it),
  "situation": {"symptoms":"...","businessConditions":"...","constraints":"...","consequences":"...","stakeholders":"...","objectives":"..."},
  "diagnosis": {"symptom":"...","problem":"...","cause":"...","causationSupported": true|false,"constraint":"...","consequence":"..."},
  "strategicProblem": {"statement":"...","whyItMatters":"...","keyDrivers":"...","strategicTension":"...","materialUncertainty":"..."},
  "options": [{"name":"...","intendedEffect":"...","rationale":"...","evidenceBasis":"...","assumptions":"...","constraintsRisks":"...","conditionsForSuccess":"..."}],
  "recommendedDirection": "..." (omit entirely if the evidence doesn't support that direction, or it materially depends on an unsupported cause),
  "directionSupport": {"supported": true|false, "dependsOnUnsupportedCause": true|false} (required whenever recommendedDirection is given while causationSupported is not true),
  "recommendationRationale": "...",
  "noRecommendationReason": "..." (required if sufficient=true and recommendedDirection is omitted),
  "evidenceSources": "...",
  "assumptions": "...",
  "unresolvedQuestions": "..."
}
Only include situation/diagnosis/strategicProblem/options/recommendation fields if sufficient=true.`,
    ].join("\n\n"),
  };
}

/**
 * True only when `directionSupport` is exactly the two booleans the contract
 * declares. Direction evidence is read fail-closed: a field that is present
 * but the wrong shape (missing half, wrong type, not an object at all) is
 * never coerced, never partially read, and never silently ignored -- see
 * evaluateCausationDiscipline.
 */
function isStrategyDirectionSupport(value: unknown): value is StrategyDirectionSupport {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<StrategyDirectionSupport>;
  return typeof candidate.supported === "boolean" && typeof candidate.dependsOnUnsupportedCause === "boolean";
}

/**
 * Deterministic post-check on the AI's own structured output -- per the
 * "Do not assert causation without sufficient support," this is never taken
 * on the AI's own say-so. It keeps three questions apart: the problem
 * (`sufficient`), the cause (`causationSupported`) and the direction
 * (`directionSupport`). A recommendation proceeds when its cause is supported,
 * or when the cause is unproven but the direction is itself supported and
 * explicitly does not depend on that cause. It is blocked when the direction
 * is unsupported, materially depends on an unsupported cause, or its evidence
 * is ambiguous or malformed. Mirrors validateFinanceJudgement's role in
 * valueBasedPricingAssessor.ts -- the AI cannot override this.
 */
export function evaluateCausationDiscipline(result: StrategyDiagnosisResult | null): { valid: true } | { valid: false; reason: string } {
  if (!result) return { valid: false, reason: "No structured diagnosis was returned." };
  if (result.sufficient !== true) return { valid: true }; // already its own blocked result -- nothing to override
  if (!result.diagnosis?.problem || !result.diagnosis?.cause) {
    return { valid: false, reason: "Diagnosis is incomplete -- problem and cause must both be established before a strategic problem can be framed." };
  }
  if (result.recommendedDirection) {
    // Three separate questions: the problem (`sufficient`, above), the cause
    // (causationSupported) and the direction (directionSupport).
    const direction = result.directionSupport;
    // Fail closed FIRST on malformed direction evidence: if the field was
    // supplied at all it must be exactly {supported, dependsOnUnsupportedCause}
    // as booleans. It is checked before the supported===false branch so a
    // malformed value is reported as malformed rather than misread as an
    // unsupported (or supported) direction. Omission stays legal where the
    // contract allows it -- only a present-but-wrong value is refused.
    if (direction !== undefined && !isStrategyDirectionSupport(direction)) {
      return {
        valid: false,
        reason: "A recommended direction was produced, but its directionSupport evidence is malformed (expected {supported: boolean, dependsOnUnsupportedCause: boolean}) -- ambiguous or malformed evidence must not proceed.",
      };
    }
    if (direction?.supported === false) {
      return { valid: false, reason: "A recommended direction was produced, but the direction itself is not sufficiently supported by the evidence -- a direction that is not supported must not proceed." };
    }
    if (result.diagnosis.causationSupported !== true) {
      // The cause is unproven. The direction may proceed ONLY if it is
      // independently supported and explicitly does not rest on that cause.
      if (direction?.supported !== true) {
        return {
          valid: false,
          reason: "A recommended direction was produced, but the diagnosed cause is not marked as sufficiently supported by evidence and the direction is not shown to be independently supported -- a recommendation must not rest on unsupported causation.",
        };
      }
      if (direction.dependsOnUnsupportedCause !== false) {
        return {
          valid: false,
          reason: "A recommended direction was produced, but it materially depends on a diagnosed cause that is not sufficiently supported by evidence -- a recommendation must not rest on unsupported causation.",
        };
      }
    }
  }
  if (!result.recommendedDirection && !result.noRecommendationReason) {
    return { valid: false, reason: "No recommended direction was given, and no reason was stated for why one isn't yet supported." };
  }
  return { valid: true };
}

/** Marker that keeps an unsupported cause visibly an unproven hypothesis wherever the diagnosis is later read. */
export const UNPROVEN_CAUSE_MARKER = "[UNPROVEN HYPOTHESIS -- not established by the supplied evidence]";

/**
 * Applied to a diagnosis that has PASSED evaluateCausationDiscipline. When the
 * cause is not supported but an independently supported direction proceeds,
 * the cause is never allowed to read as established fact: it is labelled as an
 * unproven hypothesis in the diagnosis itself, and recorded as an unresolved
 * question. Deterministic -- not left to the model's wording. A supported
 * cause, or a result with no recommendation, is returned unchanged.
 */
export function applyUnprovenCauseDiscipline(result: StrategyDiagnosisResult): StrategyDiagnosisResult {
  if (!result.recommendedDirection || result.diagnosis?.causationSupported === true || !result.diagnosis?.cause) return result;
  const rawCause = result.diagnosis.cause.startsWith(UNPROVEN_CAUSE_MARKER) ? result.diagnosis.cause.slice(UNPROVEN_CAUSE_MARKER.length).trim() : result.diagnosis.cause;
  const note = `The diagnosed cause ("${rawCause}") is unproven; the recommended direction does not depend on it.`;
  return {
    ...result,
    diagnosis: { ...result.diagnosis, cause: `${UNPROVEN_CAUSE_MARKER} ${rawCause}` },
    unresolvedQuestions: result.unresolvedQuestions?.includes(note) ? result.unresolvedQuestions : [result.unresolvedQuestions, note].filter(Boolean).join("\n"),
  };
}

/**
 * Entry point for a fresh Strategy diagnosis Martin originates directly in
 * Cowork chat, with no upstream Handoff -- the direct_request origination
 * path (ENIG Operating Model design doc, Migration path Step 4). Per that
 * design, this constructs a Martin-originated context equivalent to a
 * Handoff's own contract (opaque tokens, sanitized text, explicit
 * category) and runs through evaluateHandoffContext exactly as
 * resolveStrategyHandoffContext does, then joins the identical shared
 * runDiagnosis every Handoff pickup already uses -- no parallel diagnosis
 * implementation.
 *
 * Martin must always name an existing Matter explicitly (its ENIG token,
 * e.g. "MAT-20") -- there is no upstream Unit here to have already
 * established one, so this never proceeds on an unidentified or
 * ambiguous Matter. Fails closed with a clarifying chat message if no
 * token is present or it doesn't resolve to a real Matter.
 */
export async function handleDirectRequest(env: Env, state: WorkState, text: string, skills: ResolvedActionSkillSet): Promise<WorkState> {
  const resolved = await resolveMatterFromText(env, text);
  if (!resolved) {
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      "Which Matter is this about? Include its token (e.g. MAT-20) and I'll pick up the diagnosis from there.",
    );
    state.stage = "strategy_blocked";
    state.awaiting = "strategy_direct_request_matter";
    return state;
  }

  const evalResult = evaluateHandoffContext(
    {
      entityToken: resolved.entityToken,
      matterToken: resolved.matterToken,
      sanitizedContext: text,
      provenance: "martin:direct_request",
      requiredCategory: "strategic question and supplied business-situation context",
    },
    "strategy.diagnosis",
  );
  if (!evalResult.success) {
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      `Couldn't start this diagnosis.\n\n${evalResult.insufficientContext.reason}`,
    );
    state.stage = "strategy_blocked";
    state.awaiting = "strategy_direct_request_matter";
    return state;
  }

  state.entryType = "direct_request";
  state.entityToken = evalResult.contract.entityToken;
  state.matterToken = evalResult.contract.matterToken ?? "";
  // Per the identity architecture decision recorded in Notion (Sept 2026),
  // entityName/matterName are never a real name -- they're set to the
  // tokens themselves. NOTHING in Strategy's proposal gates reads them: the
  // gates require the operational entityToken/matterToken set immediately
  // above, and a direct_request is exempt from the source-boundary
  // attestation on its own entryType (see presentStrategyProposalForApproval).
  // These two remain as token mirrors for audit and compatibility only --
  // Strategy must never populate them by resolving real-world identity.
  state.entityName = evalResult.contract.entityToken;
  state.matterName = state.matterToken;
  strategyOf(state).question = evalResult.contract.sanitizedContext;
  strategyOf(state).context = evalResult.contract.sanitizedContext;

  await logActivity(env, {
    entry: `Strategy direct request received: ${state.matterToken}`,
    type: "Activity",
    area: "Strategy",
    activity: "Strategy Analyst started a diagnosis directly from chat (no upstream Handoff).",
    outcome: "Active",
  });

  await sendStrategyInProgressAck(env, state);
  return runDiagnosis(env, state, skills);
}

/**
 * Continuation once a direct request was held for a missing/unresolved
 * Matter token -- re-attempts resolution against Martin's follow-up text
 * exactly as handleDirectRequest does on first entry, rather than a
 * separate, drifting implementation.
 */
export async function handleDirectRequestClarification(env: Env, state: WorkState, text: string, skills: ResolvedActionSkillSet): Promise<WorkState> {
  return handleDirectRequest(env, state, text, skills);
}

export async function handlePickup(env: Env, state: WorkState, skills: ResolvedActionSkillSet): Promise<PickupResult> {
  // Lifecycle guard: a WorkSession whose proposal is already in Martin's
  // approval/refinement lifecycle must never re-enter pickup and diagnosis.
  // The Handoff claim below only checks the Notion Status, so a Handoff
  // returned to Pending by an external/manual edit would otherwise rerun
  // the diagnosis and overwrite the pending proposal (HO-86, 2026-10-06).
  // The next proposal version comes only through the governed Refine path.
  // Refused before the claim and any AI call, with the WorkSession and the
  // Handoff Status left exactly as they are.
  if (state.strategy?.approvalState === "AWAITING_INTERVENTION_APPROVAL" || state.strategy?.approvalState === "REFINEMENT_REQUESTED") {
    const version = state.strategy?.proposal?.proposalVersion;
    console.error(`Strategy handlePickup: refused for work ${state.workId} -- proposal${version ? ` v${version}` : ""} is ${state.strategy?.approvalState}`);
    await logActivity(env, {
      entry: `Strategy pickup refused — proposal already awaiting Martin's decision: ${state.matterToken || state.entityToken || state.workId}`,
      type: "Blocker",
      area: "Strategy",
      decisionRationale: `This WorkSession's Strategy Proposal${version ? ` v${version}` : ""} is already in the approval/refinement lifecycle (${state.strategy?.approvalState}). Picking the Handoff up again would rerun the diagnosis and replace the pending proposal, so the pickup was refused: no claim, no diagnosis, no proposal change. A new proposal version must come through the governed Refine path.`,
      nextActions: "Resolve the pending proposal with Approve, Refine or Reject. The Handoff's Status was not changed.",
      outcome: "Blocked",
      workId: state.workId,
    });
    return { outcome: "refused", state };
  }

  // Idempotency guard: re-verifies the Handoff's live Status and claims it
  // (Pending -> Picked-up) at the actual processing boundary, not just
  // trusting the discovery query's Pending filter from moments earlier. A
  // duplicate discovery trigger, a retried invocation, or a Handoff that
  // was Held/Closed out from under this call all fail closed here rather
  // than being reprocessed.
  const claim = await claimPendingHandoff(env, state.handoffId!, workSessionContext(state));
  if (!claim.claimed) {
    console.error(`Strategy handlePickup: refused -- ${claim.reason}`);
    await logActivity(env, {
      entry: `Strategy pickup refused — invalid Handoff state`,
      type: "Blocker",
      area: "Strategy",
      decisionRationale: claim.reason,
      outcome: "Blocked",
    });
    return { outcome: "refused", state };
  }

  await startWorkStatus(env, state, HAT_NAME, strategyProgressHeader(state, "picking up a Handoff"), "Reading the Sales -> Strategy Handoff");
  const evalResult = await resolveStrategyHandoffContext(env, state.handoffId!, strategyAnalystAccess(state), {
    advance: (step) => advanceWorkStatus(env, state, step),
    note: (step) => noteWorkStatus(state, step),
  });
  if (!evalResult.success) {
    console.error(`Strategy handlePickup: context evaluation failed for handoff ${state.handoffId}: ${evalResult.insufficientContext.reason}`);
    await finishWorkStatus(env, state, "⛔ Couldn't pick this up -- the reason is below.", "failed");
    await logActivity(env, {
      entry: `Strategy pickup blocked [Insufficient Context] — ${evalResult.insufficientContext.category}`,
      type: "Blocker",
      area: "Strategy",
      decisionRationale: evalResult.insufficientContext.reason,
      outcome: "Blocked",
    });
    // Already claimed (Picked-up) above -- move to Held rather than leaving
    // it stuck at Picked-up, so the same Held->Pending retry path (see
    // handleStrategyClarification) can bring it back for exactly one more
    // pickup once the missing context is supplied.
    await updateHandoff(env, state.handoffId!, {
      Status: select("Held"),
      "Open Questions": richText(evalResult.insufficientContext.reason.slice(0, 1900)),
    }, workSessionContext(state)).catch((err) => console.error(`Strategy: failed to mark Handoff ${state.handoffId} Held`, err));
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      `Couldn't pick up a strategy request (Handoff ${state.handoffId}).\n\n${evalResult.insufficientContext.reason}\n\nNot proceeding without required sanitized context — send the missing detail and I'll retry.`,
    );
    state.stage = "strategy_blocked";
    state.awaiting = "strategy_clarification";
    return { outcome: "claimed", state };
  }

  state.entityToken = evalResult.contract.entityToken;
  state.matterToken = evalResult.contract.matterToken ?? "";
  strategyOf(state).question = evalResult.contract.sanitizedContext;
  strategyOf(state).context = evalResult.contract.sanitizedContext;
  if (state.workStatus) state.workStatus.header = strategyProgressHeader(state, "picking up a Handoff");
  await advanceWorkStatus(env, state, "Checking the Sales boundary record, the Commercial Value Evidence block and the Matter");

  // Durable source-boundary evidence: seeded FROM THE HANDOFF RECORD the
  // sender wrote it to at creation, so a fresh session (no shared WorkState
  // with Sales) has the same evidence a same-session pickup has. The
  // attestation recorded on any prior session copy is replaced by what the
  // record actually says -- missing/malformed/Failed/unbound evidence
  // leaves this undefined so the fail-fast check right below stops the
  // pickup before any AI call; the proposal gate keeps failing closed on
  // the same evidence as defence in depth. Strategy consumes this evidence; it never
  // re-runs Sales's boundary check and never queries the Identity
  // Resolution Registry.
  const sourceBoundaryEvidence = await readSourceBoundaryEvidence(
    env,
    state.handoffId!,
    {
      entityToken: state.entityToken,
      matterToken: state.matterToken,
      // Source-based Handoffs: bind the marker to this execution's own
      // resolution (the exact ids it validated), never to a re-read of the
      // record's properties.
      ...(evalResult.sourceRefIds ? { sourceRefIds: evalResult.sourceRefIds } : {}),
    },
    strategyAnalystAccess(state),
  );
  strategyOf(state).sourceBoundaryAttestation = sourceBoundaryEvidence.ok ? sourceBoundaryEvidence.attestation : undefined;
  if (!sourceBoundaryEvidence.ok) {
    console.error(
      `Strategy handlePickup: no usable source-boundary attestation for handoff ${state.handoffId} (${sourceBoundaryEvidence.reason}) -- the proposal gate will fail closed.`,
    );
  }

  // Upstream Commercial Value Evidence provenance, seeded FROM THE HANDOFF
  // RECORD the same way the source-boundary attestation above is: the block
  // Sales wrote at creation is re-read (and structurally re-parsed) on every
  // pickup, so a fresh session holds the same bytes a same-session flow
  // would, and a stale copy can never mask a malformed/missing block. An
  // absent or unparseable block leaves this field unset, with the exact
  // reason in commercialValueEvidenceError, so the fail-fast check right
  // below stops the pickup before any AI call (direct_request exempt,
  // exactly like both proposal-gate checks -- a direct request carries no
  // Sales -> Strategy Handoff to read a block from), while
  // presentStrategyProposalForApproval keeps failing closed on the same
  // evidence as defence in depth. Nothing
  // here judges the determination itself -- see readCommercialValueEvidence.
  const commercialValueEvidence = await readCommercialValueEvidence(
    env,
    state.handoffId!,
    strategyAnalystAccess(state),
  );
  strategyOf(state).commercialValueEvidenceBlock = commercialValueEvidence.ok ? commercialValueEvidence.block : undefined;
  strategyOf(state).commercialValueEvidenceError = commercialValueEvidence.ok ? undefined : commercialValueEvidence.reason;
  if (!commercialValueEvidence.ok) {
    console.error(
      `Strategy handlePickup: no usable Commercial Value Evidence block for handoff ${state.handoffId} (${commercialValueEvidence.reason}) -- the proposal gate will fail closed.`,
    );
  }

  // Fail fast on KNOWN Handoff defects before spending any AI work: the
  // proposal gate (presentStrategyProposalForApproval) refuses these same
  // defects today, but only after up to five AI calls plus the core
  // diagnosis, and the caller was told nothing about what the Handoff
  // actually lacks. Every defect is collected first -- all of them, each
  // on its own line, in plain words -- and nothing on this path makes an
  // AI call. handleBlocked is the EXISTING stop (Handoff -> Held with the
  // reason in Open Questions, stage strategy_blocked); no new hold
  // mechanism. The claim and the context evaluation above stay in front of
  // these reads, and both proposal-gate checks stay unchanged as defence
  // in depth. Commercial Value Evidence is exempt for direct_request,
  // mirroring the gate checks exactly (a direct request carries no Sales
  // -> Strategy Handoff to read a block from).
  const pickupDefects: string[] = [];
  if (!sourceBoundaryEvidence.ok) {
    pickupDefects.push(`source-boundary attestation is not usable: ${sourceBoundaryEvidence.reason}`);
  }
  if (!commercialValueEvidence.ok && state.entryType !== "direct_request") {
    pickupDefects.push(`Commercial Value Evidence is not usable: ${commercialValueEvidence.reason}`);
  }
  // Resolved ONCE here so the fail-fast check and the guarded Matter
  // status advance below see the same result (and the same Status read).
  // A Sources-enabled Handoff's binding already IS that resolution --
  // resolveStrategyHandoffContext derived it from the Handoff's own
  // canonical sources (exact pages, relationship proof, Status read), so it
  // is taken as given here and NO second lookup is made. A legacy Handoff
  // keeps the exact token resolution below, unchanged.
  let resolvedMatterId: string | null = null;
  let matterStatus: string | null = null;
  if (evalResult.sourceBinding) {
    const binding = evalResult.sourceBinding;
    resolvedMatterId = binding.matterId || null;
    matterStatus = binding.matterStatus;
    if (!binding.matterId || !binding.matterToken) {
      pickupDefects.push("the Handoff's canonical sources establish no canonical Matter -- no pickup continues without one");
    }
  } else if (state.entityToken && state.matterToken) {
    const resolved = await resolveEntityMatterFromTokens(env, state.entityToken, state.matterToken);
    if (resolved) {
      resolvedMatterId = resolved.matterId;
      matterStatus = resolved.matterStatus;
    } else {
      pickupDefects.push(`the Matter token '${state.matterToken}' does not resolve to a related Matter`);
    }
  }
  if (pickupDefects.length > 0) {
    return { outcome: "claimed", state: await handleBlocked(env, state, pickupDefects.join("\n")) };
  }

  // Now authorized (identity architecture decision recorded in Notion,
  // Sept 2026): advance the Matter's own operational Status to Commercial
  // Development at Handoff pickup, the point substantive commercial
  // development actually begins -- but only along the canonical
  // Qualified -> Commercial_Development transition (LOG-987: Isolated
  // Sales performs Open -> Qualified). "Qualified" advances, as always; a
  // Matter already at or beyond the transition (Commercial Development,
  // Proposal, Converted) writes nothing, so a re-pickup stays idempotent;
  // any OTHER status writes nothing and is reported to Operations. The
  // notice deliberately does not block the diagnosis -- whether to refuse
  // Handoffs whose Matter is not Qualified is an open governance
  // question, recorded rather than decided here. Resolution already
  // succeeded above (an unresolvable token is one of the pickup defects
  // that stop before this point), so only a write failure is tolerated
  // here -- best-effort, logged.
  if (resolvedMatterId) {
    if (matterStatus === "Qualified") {
      await updatePage(env, resolvedMatterId, { Status: select("Commercial Development") }, workSessionContext(state)).catch((err) =>
        console.error(`Strategy handlePickup: failed to advance Matter ${state.matterToken} to Commercial Development`, err),
      );
    } else if (matterStatus !== "Commercial Development" && matterStatus !== "Proposal" && matterStatus !== "Converted") {
      await sendOperationsMessage(
        env,
        `Matter ${state.matterToken} is '${matterStatus ?? "(unset)"}', expected 'Qualified' -- not advanced.`,
      ).catch((err) => console.error("Failed to send Matter-status-not-advanced Operations notice", err));
    }
  }

  await logActivity(env, {
    entry: `Strategy picked up request: ${state.matterToken || state.entityToken || state.workId}`,
    type: "Activity",
    area: "Strategy",
    activity: "Strategy Analyst picked up the Handoff.",
    outcome: "Active",
  });

  // The status message was started at the claim above, so the reads already
  // show; the diagnosis continues it rather than sending a second one.
  return { outcome: "claimed", state: await runDiagnosis(env, state, skills) };
}

/**
 * Strategy's composable-Skills diagnosis (ENIG Core Structure v3.0),
 * which runs BEFORE the unchanged runCoreDiagnosis (the existing Symptom
 * -> Problem -> Cause -> Constraint -> Consequence diagnosis) and never
 * replaces it -- this function's only effect on success is to enrich
 * state.strategyContext in place with the reconciled Skill findings, exactly
 * matching the existing accumulating-context pattern already used by
 * handleStrategyClarification/handleStrategyFeedback, before delegating to
 * runCoreDiagnosis unchanged.
 *
 * Strategy remains ONE organizational Hat. The composition is Strategy
 * Analyst planning once which declared Strategy Skills (if any) the open
 * questions need, running them in parallel, and synthesizing their findings
 * once -- see strategySkillCycle.ts for the model itself and for why no
 * specialist Hat exists in it any more. Skills are resolved by the Registry
 * from this Work's recorded Action and handed in; this file never looks one
 * up.
 *
 * Failure handling is NOT uniform across the outcomes, and this is deliberate:
 *
 * - The composition returning `unavailable` (no usable plan could be
 *   obtained -- a genuine AI/infrastructure failure or malformed output)
 *   degrades to the SAME continuation as a genuine "no Skill needed"
 *   determination -- proceed directly to the unchanged runCoreDiagnosis --
 *   but NOT to the same recorded state:
 *   state.strategySkillCycleUnavailable is set to `true` specifically for this
 *   case and to `false` for a genuine no-Skill-needed determination, so the
 *   two are never conflated in persisted WorkState, only in their downstream
 *   continuation. This is a deliberate exception to this Unit's usual
 *   fail-closed discipline: the composition layer is NEW work sitting in
 *   front of Strategy's existing, already-approved, already-working
 *   diagnosis pipeline, and an inability to run the new layer must never
 *   silently disable that pre-existing capability -- even a transient
 *   provider failure must not block an otherwise-resolvable diagnosis. It is
 *   both logged (console.warn) and persisted on WorkState (never silently
 *   swallowed).
 * - Once a plan exists, every stop condition the composition reports
 *   (a plan naming an undeclared or unknown Skill, every planned Skill
 *   failed, synthesis judged insufficient) fails closed via the existing handleBlocked, exactly like every
 *   other Strategy stop condition -- no new failure-handling mechanism is
 *   introduced for those.
 * - `skills.get("strategy_analysis")` failing closed (SkillResolutionError)
 *   is NOT caught here: an Action that requires Skills and cannot be handed
 *   them must not run.
 */
async function runDiagnosis(env: Env, state: WorkState, skills: ResolvedActionSkillSet): Promise<WorkState> {
  // "Strategy Analyst is typing..." for the whole AI-backed run (Skill plan,
  // Skills, synthesis, diagnosis, proposal) -- cosmetic, never affects it.
  return withWorkspaceTypingIndicator(env, () => runDiagnosisSteps(env, state, skills));
}

async function runDiagnosisSteps(env: Env, state: WorkState, skills: ResolvedActionSkillSet): Promise<WorkState> {
  const strategyQuestion = state.strategy?.question ?? "";
  const strategyContext = state.strategy?.context ?? "";

  const cycle = await runStrategySkillCycle({
    env,
    strategyQuestion,
    strategyContext,
    skills,
    onProgress: (message) => advanceWorkStatus(env, state, message),
  });

  if (cycle.status === "unavailable") {
    console.warn(
      `Strategy runDiagnosis: Skill cycle unavailable for work ${state.workId} (${cycle.reason}${cycle.cause ? `; cause: ${cycle.cause}` : ""}) -- proceeding directly to core diagnosis without Skill composition.`,
    );
    strategyOf(state).skillCycleUnavailable = true;
    strategyOf(state).skillCycleUnavailableCause = cycle.cause;
    strategyOf(state).skillFindings = cycle.findings;
    await advanceWorkStatus(env, state, `Skill planning was unavailable (${cycle.cause ?? "no usable plan"}) -- continuing with the core diagnosis alone`);
    return runCoreDiagnosis(env, state);
  }

  // A plan ran (or Strategy Analysis genuinely determined no Skill was
  // needed) -- explicitly clear any stale value a prior
  // attempt on this same WorkState may have left (e.g.
  // handleStrategyFeedback's direct-continuation retry path reuses the same
  // state object), so this attempt's real outcome is never shadowed by a
  // leftover true/false from an earlier, differently-resolved attempt.
  strategyOf(state).skillCycleUnavailable = undefined;
  strategyOf(state).skillCycleUnavailableCause = undefined;
  strategyOf(state).skillFindings = cycle.findings;

  if (cycle.status === "hold") {
    console.error(`Strategy runDiagnosis: Skill cycle held for work ${state.workId} -- ${cycle.reason}`);
    return handleBlocked(env, state, cycle.reason);
  }

  if (cycle.findings.length === 0) {
    console.log(
      `Strategy runDiagnosis: Strategy Analysis ran for work ${state.workId} and determined no Strategy Skill was required -- proceeding directly to core diagnosis.`,
    );
    strategyOf(state).skillCycleUnavailable = false;
    await advanceWorkStatus(env, state, "Strategy Analysis judged that no Strategy Skill is needed");
    return runCoreDiagnosis(env, state);
  }

  // Metadata-only observability (Skill ids/counts/status labels, never
  // situation content) -- without this, whether the cycle actually ran for a
  // given work item is unreconstructable after the fact from anything
  // persisted (Notion never receives Skill findings or synthesis; only the
  // ephemeral in-progress Telegram message, which can be overwritten before
  // anyone reads it, ever named the Skills).
  console.log(
    `Strategy runDiagnosis: Skill cycle for work ${state.workId} invoked ${cycle.findings.length} Strategy Skill(s): ${cycle.findings.map((f) => `${f.skillId}:${f.status}`).join(", ")}.`,
  );

  strategyOf(state).context = `${strategyContext}\n\nStrategy Analysis synthesis:\n${cycle.synthesizedContext ?? ""}`;
  console.log(`Strategy runDiagnosis: Skill cycle synthesis for work ${state.workId} sufficient -- folding into strategyContext before core diagnosis.`);
  return runCoreDiagnosis(env, state);
}

async function runCoreDiagnosis(env: Env, state: WorkState): Promise<WorkState> {
  const governance = await getStrategyGovernance(env);
  if (!governance) {
    console.error(`Strategy runCoreDiagnosis: governance retrieval failed for work ${state.workId}`);
    await logActivity(env, {
      entry: `Strategy diagnosis blocked — governance retrieval failed`,
      type: "Blocker",
      area: "Strategy",
      decisionRationale: "Could not retrieve canonical Strategy Analyst Hat Definition and/or Universal Role Contract from Notion. Refusing to execute without it.",
      outcome: "Blocked",
    });
    if (state.handoffId && state.stage !== "strategy_refining") {
      await updateHandoff(env, state.handoffId, {
        Status: select("Held"),
        "Open Questions": richText("Could not retrieve canonical Strategy Analyst Hat Definition and/or Universal Role Contract from Notion."),
      }, strategyAnalystAccess(state)).catch((err) => console.error(`Strategy: failed to mark Handoff ${state.handoffId} Held`, err));
    }
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `Couldn't run this diagnosis — couldn't retrieve canonical governance from Notion. Send a message once resolved and I'll retry.`);
    state.stage = "strategy_blocked";
    state.awaiting = "strategy_clarification";
    return state;
  }

  await advanceWorkStatus(env, state, "Establishing the situation and running the diagnosis...");

  const outcome = await generateWithOutcome<StrategyDiagnosisResult>(env, {
    taskId: "strategy.diagnosis",
    parts: { ...buildDiagnosisPromptParts(governance.hatDefinition, governance.universalRoleContract), situation: state.strategy?.context ?? "" },
    maxTokens: 3000,
  });
  if (!outcome.ok) {
    // A failed AI call is never reported as an evidence judgement: the
    // hold reason states the actual cause (gate refusal with its codes,
    // or infrastructure/unparseable output) via describeAiFailure. A real
    // sufficient=false result below keeps its own blockedReason path.
    return handleBlocked(env, state, describeAiFailure(outcome.cause, outcome.gateReasons));
  }
  const result = outcome.json;

  const causationCheck = evaluateCausationDiscipline(result);
  if (result.sufficient !== true || !causationCheck.valid) {
    const reason = result.sufficient !== true ? (result.blockedReason ?? "Insufficient evidence to complete a defensible diagnosis.") : (causationCheck as { valid: false; reason: string }).reason;
    return handleBlocked(env, state, reason);
  }

  // The gate passed. An unproven cause stays an explicitly labelled hypothesis
  // in everything downstream; a supported cause or no-recommendation result is unchanged.
  const disciplined = applyUnprovenCauseDiscipline(result);
  strategyOf(state).diagnosis = disciplined;
  return deliverDiagnosis(env, state, disciplined);
}

/**
 * Metadata-only summary of the Strategy Skill invocations this cycle recorded
 * (`state.strategySkillFindings`), appended to a blocker's existing reason.
 *
 * **Data boundary: three closed fields, selected explicitly.** Each entry is
 * the invocation number, the `skillId`, and the `status` -- the whole of what
 * `StrategySkillFinding` already carries as closed metadata. `finding`,
 * `evidenceLimitation`, `implication`, `failureReason`, and
 * `unresolvedQuestion` are never read here, and there is no generic
 * serializer over finding objects that could pick them up later: the three
 * fields are named one by one. Focus, rationale, accumulated context and raw
 * `strategyContext` are not reachable from this function at all -- it takes
 * the findings array and nothing else, so it needs no AI call, no Notion
 * read, and no external source access.
 *
 * Returns "" when there is nothing to report, which is what keeps every
 * blocker raised without findings byte-identical to what it was before this
 * observability existed. A plan's at most three entries stay well under a
 * few hundred characters, comfortably inside the Activity Log's and the
 * Handoff `Open Questions` field's own limits.
 */
function skillInvocationSummary(findings: readonly StrategySkillFinding[] | undefined): string {
  if (!findings || findings.length === 0) return "";
  const entries = findings.map((finding, index) => `${index + 1}. ${finding.skillId}:${finding.status}`);
  return `\n\nStrategy Skill invocations (number. skillId:status): ${entries.join(", ")}.`;
}

async function handleBlocked(env: Env, state: WorkState, reason: string): Promise<WorkState> {
  // The original termination reason stays first and untouched -- the
  // invocation metadata is appended, never mixed in front of or in place of
  // it. When the cycle recorded no findings this is byte-for-byte the same
  // `reason` as before, so non-cycle blockers are unchanged.
  const blockerReason = reason + skillInvocationSummary(state.strategy?.skillFindings);
  await finishWorkStatus(env, state, "⛔ Held -- the reason is below.", "failed");
  await logActivity(env, {
    entry: `Strategy diagnosis blocked`,
    type: "Blocker",
    area: "Strategy",
    decisionRationale: blockerReason,
    outcome: "Blocked",
  });
  if (state.handoffId) {
    await updateHandoff(env, state.handoffId, {
      Status: select("Held"),
      "Open Questions": richText(blockerReason.slice(0, 1900)),
    }, strategyAnalystAccess(state)).catch((err) => console.error(`Strategy: failed to mark Handoff ${state.handoffId} Held`, err));
  }
  await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `*Strategy diagnosis held.*\n\n${blockerReason}\n\nSend the missing information/clarification and I'll re-run the diagnosis.`);
  state.stage = "strategy_blocked";
  state.awaiting = "strategy_clarification";
  return state;
}

function formatDiagnosisForTelegram(result: StrategyDiagnosisResult): string {
  const lines: string[] = [];
  if (result.strategicProblem?.statement) lines.push(`*Strategic problem:* ${result.strategicProblem.statement}`);
  if (result.diagnosis) {
    const causeLine = result.diagnosis.causationSupported
      ? result.diagnosis.cause
      : `${result.diagnosis.cause} ⚠️ _causation not fully established by supplied evidence_`;
    lines.push(`\n*Diagnosis:*\nSymptom: ${result.diagnosis.symptom ?? ""}\nProblem: ${result.diagnosis.problem ?? ""}\nCause: ${causeLine ?? ""}\nConstraint: ${result.diagnosis.constraint ?? ""}\nConsequence: ${result.diagnosis.consequence ?? ""}`);
  }
  if (result.options && result.options.length > 0) {
    lines.push(`\n*Options:*\n${result.options.map((o) => `• *${o.name}* — ${o.intendedEffect ?? ""}`).join("\n")}`);
  }
  if (result.recommendedDirection) {
    lines.push(`\n*Recommended direction (Martin's decision, not yet approved):* ${result.recommendedDirection}\n${result.recommendationRationale ?? ""}`);
  } else if (result.noRecommendationReason) {
    lines.push(`\n*No recommendation yet:* ${result.noRecommendationReason}`);
  }
  if (result.assumptions) lines.push(`\n*Assumptions:* ${result.assumptions}`);
  if (result.unresolvedQuestions) lines.push(`\n*Unresolved questions:* ${result.unresolvedQuestions}`);
  return lines.join("\n").slice(0, 3900);
}

/** Plain-text serialization for a Handoff record -- structure preserved, no Telegram markdown. */
export function formatDiagnosisForHandoff(result: StrategyDiagnosisResult): string {
  const lines: string[] = [];
  if (result.strategicProblem?.statement) lines.push(`Strategic problem: ${result.strategicProblem.statement}\nWhy it matters: ${result.strategicProblem.whyItMatters ?? ""}`);
  if (result.diagnosis) {
    lines.push(
      `Diagnosis (Symptom -> Problem -> Cause -> Constraint -> Consequence):\nSymptom: ${result.diagnosis.symptom ?? ""}\nProblem: ${result.diagnosis.problem ?? ""}\nCause: ${result.diagnosis.cause ?? ""} (causation ${result.diagnosis.causationSupported ? "supported" : "NOT fully supported"} by evidence)\nConstraint: ${result.diagnosis.constraint ?? ""}\nConsequence: ${result.diagnosis.consequence ?? ""}`,
    );
  }
  if (result.recommendedDirection) lines.push(`Recommended direction: ${result.recommendedDirection}\nRationale: ${result.recommendationRationale ?? ""}`);
  else if (result.noRecommendationReason) lines.push(`No recommendation given -- unresolved: ${result.noRecommendationReason}`);
  if (result.evidenceSources) lines.push(`Evidence/sources: ${result.evidenceSources}`);
  if (result.assumptions) lines.push(`Assumptions: ${result.assumptions}`);
  if (result.unresolvedQuestions) lines.push(`Unresolved questions: ${result.unresolvedQuestions}`);
  return lines.join("\n\n");
}

/**
 * Delivers the diagnosis. A diagnosis WITH a recommended direction (a
 * proposed intervention) never auto-closes the incoming Handoff or
 * auto-routes anywhere -- per the canonical commercial flow, it enters the
 * explicit awaiting_intervention_approval state (see
 * presentInterventionForApproval) and the incoming Handoff stays Picked-up
 * until Martin approves and the Strategy -> Finance Handoff is actually
 * created. A diagnosis with NO recommendation (informational, or evidence
 * doesn't yet support one) closes the incoming Handoff immediately and may
 * still propose a non-commercial downstream handoff (marketing/sales) via
 * routeToUnit.
 */
async function deliverDiagnosis(env: Env, state: WorkState, result: StrategyDiagnosisResult): Promise<WorkState> {
  if (result.recommendedDirection) {
    await logActivity(env, {
      entry: `Strategy intervention proposed: ${state.matterToken || state.entityToken || state.workId}`,
      type: "Decision",
      area: "Strategy",
      decisions: `Proposed: ${result.recommendedDirection}`,
      decisionRationale: result.recommendationRationale ?? "",
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, formatDiagnosisForTelegram(result));
    return developStrategyProposal(env, state, result);
  }

  if (state.handoffId) {
    // BD-13: record the Result evidence before the closure -- the
    // independent Machinery Worker verification judges the declared
    // criteria against exactly this set (captured before any transient
    // result copy is discarded).
    await recordResultEvidence(state, [
      {
        kind: "strategy_diagnosis",
        ref: `${state.workId}-diagnosis`,
        note: "the completed Strategy diagnosis this Result delivers",
        content: formatDiagnosisForHandoff(result).slice(0, MAX_RESULT_EVIDENCE_CONTENT_CHARS),
      },
    ]).then((rec) => {
      if (!rec.ok) console.error(`Strategy: Result evidence NOT recorded for ${state.workId} -- ${rec.reason}`);
    });
    // BD-8: this Work's successful closure of its own inbound Handoff routes
    // through the one generic Result review gate. A refusal leaves the
    // Handoff exactly as it is and is surfaced below.
    const closure = await closeHandoffOnResult(
      env,
      state,
      state.handoffId,
      formatDiagnosisForHandoff(result).slice(0, 1900),
      strategyAnalystAccess(state),
    );
    if (!closure.closed) {
      console.error(`Strategy: diagnosis Handoff ${state.handoffId} NOT closed -- Result review gate refused: ${closure.reason}`);
    }
  }
  await logActivity(env, {
    entry: `Strategy diagnosis completed: ${state.matterToken || state.entityToken || state.workId}`,
    type: "Decision",
    area: "Strategy",
    decisions: "No recommendation -- evidence insufficient for one.",
    decisionRationale: result.noRecommendationReason ?? "",
    outcome: "Complete",
  });
  await finishWorkStatus(env, state, "✅ Diagnosis ready below (no recommendation -- evidence insufficient for one).", "succeeded");
  await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, formatDiagnosisForTelegram(result));

  await routeToUnit(env, state, result);

  state.stage = "delivered";
  state.awaiting = "strategy_feedback";
  return state;
}

/**
 * Where a diagnosis's next responsibility belongs to another Unit, per the
 * Hat Definition's own handoff_rules -- proposes (never auto-creates) a
 * downstream Handoff. "none" (no clear destination, or the diagnosis is
 * self-contained/informational) is a valid, expected outcome -- never guesses
 * when unclear. Finance is
 * deliberately NOT a routable destination here -- per the canonical
 * commercial flow, Finance is reached exclusively through the
 * Approve/Refine intervention-approval gate (presentInterventionForApproval/
 * handleInterventionApproval), never through this general classifier, so
 * there is exactly one path to Finance, not two.
 */
const HANDOFF_ROUTES: Partial<Record<string, { unit: Unit; hat: string }>> = {
  marketing: { unit: "Marketing", hat: "Marketing Strategist" },
  sales: { unit: "Sales", hat: "Sales Executive" },
};

interface HandoffRoutingResult {
  target?: string;
  reason?: string;
}

async function classifyHandoffTarget(env: Env, result: StrategyDiagnosisResult): Promise<HandoffRoutingResult> {
  const summary = `Strategic problem: ${result.strategicProblem?.statement ?? ""}\nNo recommendation yet: ${result.noRecommendationReason ?? ""}\nUnresolved questions: ${result.unresolvedQuestions ?? ""}`;
  const classification = await generate<HandoffRoutingResult>(env, {
    taskId: "strategy.handoff_routing",
    mode: "json",
    parts: {
      persona: `You decide whether a completed Strategy diagnosis's next responsibility belongs to another Unit, per the Strategy Analyst Hat Definition's own handoff_rules:
- "marketing": the work is specifically marketing strategy/execution (positioning, campaign, content, channel decisions).
- "sales": the next step is commercial progression of an opportunity (owned by Sales, not Strategy).
- "none": the diagnosis is self-contained/informational, blocked or weakened by missing evidence (no Unit currently owns gathering it -- it stays blocked rather than being routed), or the destination is not clearly one of the above -- never guess.

Never return "finance" -- pricing is reached only through Martin's explicit approval of a recommended intervention, never through this classifier.

Return JSON: {"target": "marketing" | "sales" | "none", "reason": "..."}`,
      situation: summary,
    },
    light: true,
  });
  return classification ?? { target: "none" };
}

async function routeToUnit(env: Env, state: WorkState, result: StrategyDiagnosisResult): Promise<void> {
  const routing = await classifyHandoffTarget(env, result);
  const route = routing.target ? HANDOFF_ROUTES[routing.target] : undefined;
  if (!route) return;

  const reason = (routing.reason ?? `Strategy diagnosis completed and judged directly relevant to ${route.hat}'s work.`).slice(0, 1900);
  const verifiedFactsAndSources = formatDiagnosisForHandoff(result).slice(0, 1900);

  const requiredNextAction =
    route.unit === "Marketing"
      ? "Take the strategic direction above as input to marketing-specific strategy/execution decisions."
      : "Take the strategic direction above as input to commercial progression.";

  strategyOf(state).pendingHandoff = {
    unit: route.unit,
    hat: route.hat,
    handoffTitle: `Strategy diagnosis for ${route.hat}: ${(state.strategy?.question ?? state.workId).slice(0, 60)}`,
    reason,
    requiredNextAction,
    expectedOutput: `${route.hat} to use this diagnosis as direct input to its own work.`,
    acceptanceCriteria: "Work proceeds using the strategic context preserved above without needing to reconstruct it.",
    verifiedFactsAndSources,
    assumptions: result.assumptions ?? "",
    openQuestions: result.unresolvedQuestions ?? "",
  };

  await logActivity(env, {
    entry: `Strategy proposed handoff to ${route.hat} -- pending approval`,
    type: "Decision",
    area: "Strategy",
    decisionRationale: reason,
    outcome: "Blocked",
  });

  const handoffMessage = `This diagnosis looks directly relevant to *${route.hat}*'s work: ${reason}\n\n*Preview of what would be sent:*\n${verifiedFactsAndSources.slice(0, 1200)}\n\nThis is a recommendation, not yet an approved decision. Send this to ${route.hat}?`;
  const handoffButtons = [
    [
      { text: "✅ Send handoff", callback_data: `strategyhandoff:${state.workId}:approve` },
      { text: "🚫 Don't send", callback_data: `strategyhandoff:${state.workId}:reject` },
    ],
  ];
  await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, handoffMessage, handoffButtons);
  state.pendingActionSummary = {
    label: `Strategy handoff to ${route.hat}`,
    message: handoffMessage,
    buttons: handoffButtons,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Creates the actual Handoff record only once Martin approves the preview
 * sent by routeToUnit -- Disclosure of the proposed handoff is not permission to send it; only
 * this explicit approval is.
 */
export async function handleStrategyHandoffApproval(env: Env, state: WorkState, approved: boolean): Promise<WorkState> {
  const pending = state.strategy?.pendingHandoff;

  if (!pending) {
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "There's no pending handoff to act on.");
    return state;
  }

  if (!approved) {
    strategyOf(state).pendingHandoff = undefined;
    state.pendingActionSummary = undefined;
    await logActivity(env, {
      entry: `Strategy handoff to ${pending.hat} declined by Martin`,
      type: "Decision",
      area: "Strategy",
      decisionRationale: "Martin chose not to send this diagnosis to the proposed Hat.",
      outcome: "Complete",
    });
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `Okay -- this diagnosis wasn't sent to *${pending.hat}*.`);
    return state;
  }

  try {
    // Advancing the Work to the gated Action is what makes the proof below
    // authorize THIS create. mintApprovalProofForWork binds to the Work's own
    // recorded Action, so without this the proof would name `diagnose` --
    // un-gated -- and Access would refuse the write. Recording the transition
    // and minting the proof adjacently is deliberate: the two can never be
    // two different names for the same write.
    recordWorkAction(state, COMMIT_DIAGNOSIS_ACTION);
    const { page: handoff } = await createHandoff(
      env,
      {
        Handoff: title(pending.handoffTitle),
        "From Unit": select("Strategy"),
        "From Hat": richText(HAT_NAME),
        "To Unit": select(pending.unit),
        "To Hat": richText(pending.hat),
        Type: select("Work"),
        Status: select("Pending"),
        Reason: richText(pending.reason),
        "Required Next Action": richText(pending.requiredNextAction),
        "Expected Output": richText(pending.expectedOutput),
        "Acceptance Criteria": richText(pending.acceptanceCriteria),
        "Sources": sourcesRichText([
          ...(state.entityToken ? [{ kind: "token" as const, tokenKind: "entity" as const, token: state.entityToken }] : []),
          ...(state.matterToken ? [{ kind: "token" as const, tokenKind: "matter" as const, token: state.matterToken }] : []),
        ]),
        Assumptions: richText(pending.assumptions.slice(0, 1900)),
        "Open Questions": richText(pending.openQuestions.slice(0, 1900)),
        "Verified Facts & Sources": richText(pending.verifiedFactsAndSources),
      },
      { entityToken: state.entityToken ?? "", matterToken: state.matterToken ?? "" },
      strategyAnalystAccess(
        state,
        // The staged pending Handoff is consumed here and nowhere else, so
        // a replayed Telegram callback finds state.pendingStrategyHandoff
        // already undefined and returns before this line is ever reached.
        // The proof it mints is what authorizes the governed create below.
        mintApprovalProofForWork(state, env.HANDOFFS_DATA_SOURCE_ID),
      ),
    );
    strategyOf(state).pendingHandoff = undefined;
    state.pendingActionSummary = undefined;
    await kvPut(env, `handoff_workitem:${handoff.id}`, state.workId);
    await logActivity(env, {
      entry: `Strategy diagnosis handed off to ${pending.hat}`,
      type: "Activity",
      area: "Strategy",
      activity: `Handoff ${handoff.id} created for ${pending.unit}/${pending.hat}.`,
      nextActions: `${pending.hat} to pick up and act on this diagnosis.`,
      outcome: "Complete",
    });
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `Sent -- this diagnosis has been handed off to *${pending.hat}*.`);
    // See WorkState.pendingHandoffAutoCheck's doc comment.
    state.pendingHandoffAutoCheck = true;
  } catch (err) {
    console.error(`Strategy: failed to create approved handoff to ${pending.unit}/${pending.hat} for work ${state.workId}`, err);
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `Couldn't create the handoff to *${pending.hat}* -- please try approving again.`);
  } finally {
    // Return the Work to the un-gated Action. The commit is over, so the Work
    // is diagnosing again, and every subsequent write it performs is
    // bookkeeping that must not be judged against a gated Action just because
    // it happens to share a Work item with a committed diagnosis. Restoring
    // here rather than after the try means a FAILED commit also leaves the Work
    // where it belongs.
    recordWorkAction(state, DIAGNOSE_ACTION);
  }

  return state;
}

function buildProposalDraftingPromptParts(hatDefinition: string, universalRoleContract: string, diagnosis: StrategyDiagnosisResult): Pick<GeneratePromptParts, "persona" | "behavior" | "skillContent" | "context"> {
  return {
    ...strategyGovernancePersonaBehavior(hatDefinition, universalRoleContract),
    skillContent: [
      "=== TASK (execution mechanics -- not part of the governance above) ===",
      "A causation-disciplined diagnosis (below, already validated) has concluded a recommended direction is defensible. Expand it into the COMPLETE Strategic Intervention Proposal Martin will review to decide whether ENIG should do this work -- not a generic diagnosis report. It must be detailed enough for Martin to evaluate exactly what is being proposed, and specified enough for Finance to price the approved intervention later WITHOUT having to redesign it.",
      "=== VALIDATED DIAGNOSIS (already produced -- expand this, do not re-diagnose or contradict it) ===",
      JSON.stringify(diagnosis),
      "=== DISCIPLINE (do not weaken) ===",
      "Distinguish verified facts from interpretation; distinguish evidence from assumptions; never assert a causal claim beyond what the diagnosis already supports; never invent a numerical outcome; identify evidence limitations; surface conflicting evidence if any exists. If an exact timeline duration cannot be reliably supported by the evidence, set timeline.status to \"Indicative\" (never \"Confirmed\" merely to look complete) and let totalDuration/phase durations reflect that (e.g. \"approximately 6-8 weeks, indicative\").",
      "You MAY design the strategic intervention itself (positioning, strategic messaging, audience considerations, communication strategy, customer journey strategy, strategic workstreams, required downstream outputs, implementation principles, strategic measurement, timelines, dependencies). You must NOT perform another Unit's execution responsibility -- e.g. if a marketing strategy is required, specify the strategic marketing intervention, but do not treat this as authorization to route the case to Marketing Strategist (that remains a separate, Martin-gated decision, never automatic).",
    ].join("\n\n"),
    context: [
      "=== RESPONSE FORMAT (execution mechanics -- not part of the governance above) ===",
      `Return JSON exactly matching this shape (all string fields are prose, all array fields are lists of strings unless the array holds objects as shown; use "" or [] only where the diagnosis genuinely gives nothing to say, never as a placeholder for something you didn't bother filling in):
{
  "executiveSummary": {"businessSituation":"...","strategicProblem":"...","recommendedDirection":"...","proposedIntervention":"...","expectedBusinessEffect":"...","decisionRequired":"..."},
  "businessContext": {"entityContext":"...","businessObjectives":"...","relevantMarketContext":"...","relevantAudienceOrCustomerContext":"...","currentState":"...","engagementTrigger":"...","relevantCommercialContext":"...","evidence":["..."]},
  "strategicChallenge": {"businessObjective":"...","observedSituation":"...","strategicQuestion":"...","whyItMatters":"..."},
  "diagnosis": {"symptom":"...","problem":"...","causes":["..."],"constraints":["..."],"consequences":["..."],"evidence":["..."],"diagnosticConclusion":"..."},
  "strategicOpportunity": {"opportunity":"...","basis":"...","relevanceToBusinessObjective":"...","opportunityConditions":["..."]},
  "strategicObjective": {"objective":"...","intendedChange":"...","businessAlignment":"...","measurementDirection":"..."},
  "recommendedDirection": {"direction":"...","rationale":"...","strategicLogic":"...","alternativesConsidered":["..."],"selectionBasis":"..."},
  "proposedIntervention": {"interventionName":"...","interventionSummary":"...","workstreams":[{"name":"...","objective":"...","activities":["..."],"output":"...","dependencies":["..."],"acceptanceCriteria":["..."]}]},
  "deliverables": [{"name":"...","description":"...","format":"...","acceptanceCriteria":["..."]}],
  "timeline": {"status":"Indicative"|"Confirmed","totalDuration":"...","phases":[{"name":"...","duration":"...","activities":["..."],"outputs":["..."],"dependencies":["..."],"reviewPoint":"..."}]},
  "entityInputs": {"requiredInformation":["..."],"requiredDocuments":["..."],"requiredAccess":["..."],"requiredStakeholderParticipation":["..."],"requiredDecisions":["..."]},
  "assumptions": [{"assumption":"...","basis":"...","materiality":"..."}],
  "dependencies": [{"dependency":"...","owner":"...","impactIfUnavailable":"..."}],
  "risksAndConstraints": {"risks":[{"risk":"...","potentialEffect":"...","mitigationOrResponse":"..."}],"constraints":[{"constraint":"...","implication":"..."}]},
  "expectedBusinessEffect": {"intendedEffects":["..."],"measurableEffects":["..."],"effectsRequiringBaseline":["..."],"limitations":["..."]},
  "successCriteria": [{"criterion":"...","measurement":"...","evidenceRequired":"..."}],
  "commercialScope": {"included":["..."],"excluded":["..."],"expectedResources":["..."],"expectedDuration":"...","clientResponsibilities":["..."],"downstreamUnitResponsibilities":["..."]},
  "strategicRecommendation": {"recommendation":"...","rationale":"...","evidenceBasis":["..."],"conditionsOfApproval":["..."]}
}`,
    ].join("\n\n"),
  };
}

/**
 * The revision counterpart to buildProposalDraftingPromptParts -- grounds
 * the model in the CURRENT, already-produced proposal and asks it to apply
 * Martin's requested change to that artifact, never to re-diagnose or
 * invent new business facts. Deliberately distinct from the drafting
 * prompt (no diagnosis is supplied, no re-diagnosis is invited) per the
 * target semantic model: existing Strategy Proposal + Martin's revision
 * instruction -> revised Strategy Proposal, not raw context -> diagnose
 * again -> draft another proposal.
 *
 * The identity-discipline paragraph exists because Martin's own `user`
 * message (the requested change itself, passed separately -- see
 * reviseStrategyProposal) may contain a real company/person name he typed;
 * this instructs the model not to let that copy into the token-safe
 * proposal it returns. This is a prompt-level instruction only -- it does
 * not replace, weaken, or duplicate the Outbound Data Gate's own structural
 * detectors, which independently inspect the actual outbound messages
 * (including Martin's instruction) under this same strategy.proposal_drafting
 * task's existing TOKEN_SAFE_RUNTIME policy, unchanged by this function.
 */
function buildProposalRevisionPromptParts(hatDefinition: string, universalRoleContract: string, currentProposal: StrategyProposal): Pick<GeneratePromptParts, "persona" | "behavior" | "skillContent" | "context"> {
  return {
    ...strategyGovernancePersonaBehavior(hatDefinition, universalRoleContract),
    skillContent: [
      "=== TASK (execution mechanics -- not part of the governance above) ===",
      "Below is the CURRENT, already-produced Strategic Intervention Proposal. The user message that follows this system prompt is Martin's requested change to it. Apply ONLY that requested change, as minimally as the change allows -- do not re-diagnose the underlying situation, do not invent a new business fact not already present in the current proposal below, and preserve every section the requested change does not touch exactly as it already reads.",
      "=== CURRENT PROPOSAL (revise this artifact -- do not replace it wholesale, do not start over) ===",
      JSON.stringify(currentProposal),
      "=== IDENTITY DISCIPLINE (do not weaken) ===",
      "Martin's requested change is an edit instruction, never new verified business evidence -- treat it exactly as you would treat a note in the margin of the proposal above, not as a new fact about the Entity/Matter. The current proposal above already refers to the Entity/Matter only by the context and tokens already present in it, never by a real company or person name. If Martin's requested change names a real company, person, email, phone number, or address, apply only the SUBSTANCE of what he's asking for (what should be different about the proposal) and do not copy that name or contact detail into any field of your output -- describe the change using only the terms, tokens, and context already used in the current proposal above.",
    ].join("\n\n"),
    context: [
      "=== RESPONSE FORMAT (execution mechanics -- not part of the governance above) ===",
      `Return the COMPLETE revised proposal as JSON, in exactly the same shape as the current proposal above: {"executiveSummary": {...}, "businessContext": {...}, "strategicChallenge": {...}, "diagnosis": {...}, "strategicOpportunity": {...}, "strategicObjective": {...}, "recommendedDirection": {...}, "proposedIntervention": {...}, "deliverables": [...], "timeline": {...}, "entityInputs": {...}, "assumptions": [...], "dependencies": [...], "risksAndConstraints": {...}, "expectedBusinessEffect": {...}, "successCriteria": [...], "commercialScope": {...}, "strategicRecommendation": {...}}. Every field must be present -- use the current proposal's own existing value for anything the requested change doesn't affect, never an empty placeholder.`,
    ].join("\n\n"),
  };
}

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" && v.length > 0 ? v : fallback;
}
function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Normalizes the AI's raw proposal JSON into a fully-shaped StrategyProposal
 * -- every field is guaranteed present (empty string/array where the model
 * gave nothing usable) so downstream formatting/preview code never has to
 * guard against undefined. timeline.status is forced to "Indicative" unless
 * the model explicitly and validly returned "Confirmed" -- never manufactures
 * false precision by defaulting the other way.
 */
function normalizeStrategyProposal(raw: Partial<RawStrategyProposal> | null, proposalId: string, proposalVersion: number): StrategyProposal {
  const r = raw ?? ({} as Partial<RawStrategyProposal>);
  return {
    proposalId,
    proposalVersion,
    executiveSummary: {
      businessSituation: str(r.executiveSummary?.businessSituation),
      strategicProblem: str(r.executiveSummary?.strategicProblem),
      recommendedDirection: str(r.executiveSummary?.recommendedDirection),
      proposedIntervention: str(r.executiveSummary?.proposedIntervention),
      expectedBusinessEffect: str(r.executiveSummary?.expectedBusinessEffect),
      decisionRequired: str(r.executiveSummary?.decisionRequired, "Approve, refine, or reject this proposed intervention."),
    },
    businessContext: {
      entityContext: str(r.businessContext?.entityContext),
      businessObjectives: str(r.businessContext?.businessObjectives),
      relevantMarketContext: str(r.businessContext?.relevantMarketContext),
      relevantAudienceOrCustomerContext: str(r.businessContext?.relevantAudienceOrCustomerContext),
      currentState: str(r.businessContext?.currentState),
      engagementTrigger: str(r.businessContext?.engagementTrigger),
      relevantCommercialContext: str(r.businessContext?.relevantCommercialContext),
      evidence: arr(r.businessContext?.evidence),
    },
    strategicChallenge: {
      businessObjective: str(r.strategicChallenge?.businessObjective),
      observedSituation: str(r.strategicChallenge?.observedSituation),
      strategicQuestion: str(r.strategicChallenge?.strategicQuestion),
      whyItMatters: str(r.strategicChallenge?.whyItMatters),
    },
    diagnosis: {
      symptom: str(r.diagnosis?.symptom),
      problem: str(r.diagnosis?.problem),
      causes: arr(r.diagnosis?.causes),
      constraints: arr(r.diagnosis?.constraints),
      consequences: arr(r.diagnosis?.consequences),
      evidence: arr(r.diagnosis?.evidence),
      diagnosticConclusion: str(r.diagnosis?.diagnosticConclusion),
    },
    strategicOpportunity: {
      opportunity: str(r.strategicOpportunity?.opportunity),
      basis: str(r.strategicOpportunity?.basis),
      relevanceToBusinessObjective: str(r.strategicOpportunity?.relevanceToBusinessObjective),
      opportunityConditions: arr(r.strategicOpportunity?.opportunityConditions),
    },
    strategicObjective: {
      objective: str(r.strategicObjective?.objective),
      intendedChange: str(r.strategicObjective?.intendedChange),
      businessAlignment: str(r.strategicObjective?.businessAlignment),
      measurementDirection: str(r.strategicObjective?.measurementDirection),
    },
    recommendedDirection: {
      direction: str(r.recommendedDirection?.direction),
      rationale: str(r.recommendedDirection?.rationale),
      strategicLogic: str(r.recommendedDirection?.strategicLogic),
      alternativesConsidered: arr(r.recommendedDirection?.alternativesConsidered),
      selectionBasis: str(r.recommendedDirection?.selectionBasis),
    },
    proposedIntervention: {
      interventionName: str(r.proposedIntervention?.interventionName),
      interventionSummary: str(r.proposedIntervention?.interventionSummary),
      workstreams: Array.isArray(r.proposedIntervention?.workstreams)
        ? r.proposedIntervention!.workstreams.map((w) => ({
            name: str(w?.name),
            objective: str(w?.objective),
            activities: arr(w?.activities),
            output: str(w?.output),
            dependencies: arr(w?.dependencies),
            acceptanceCriteria: arr(w?.acceptanceCriteria),
          }))
        : [],
    },
    deliverables: Array.isArray(r.deliverables)
      ? r.deliverables.map((d) => ({ name: str(d?.name), description: str(d?.description), format: str(d?.format), acceptanceCriteria: arr(d?.acceptanceCriteria) }))
      : [],
    timeline: {
      status: r.timeline?.status === "Confirmed" ? "Confirmed" : "Indicative",
      totalDuration: str(r.timeline?.totalDuration, "Not yet reliably established."),
      phases: Array.isArray(r.timeline?.phases)
        ? r.timeline!.phases.map((p) => ({
            name: str(p?.name),
            duration: str(p?.duration),
            activities: arr(p?.activities),
            outputs: arr(p?.outputs),
            dependencies: arr(p?.dependencies),
            reviewPoint: str(p?.reviewPoint),
          }))
        : [],
    },
    entityInputs: {
      requiredInformation: arr(r.entityInputs?.requiredInformation),
      requiredDocuments: arr(r.entityInputs?.requiredDocuments),
      requiredAccess: arr(r.entityInputs?.requiredAccess),
      requiredStakeholderParticipation: arr(r.entityInputs?.requiredStakeholderParticipation),
      requiredDecisions: arr(r.entityInputs?.requiredDecisions),
    },
    assumptions: Array.isArray(r.assumptions) ? r.assumptions.map((a) => ({ assumption: str(a?.assumption), basis: str(a?.basis), materiality: str(a?.materiality) })) : [],
    dependencies: Array.isArray(r.dependencies)
      ? r.dependencies.map((d) => ({ dependency: str(d?.dependency), owner: str(d?.owner), impactIfUnavailable: str(d?.impactIfUnavailable) }))
      : [],
    risksAndConstraints: {
      risks: Array.isArray(r.risksAndConstraints?.risks)
        ? r.risksAndConstraints!.risks.map((x) => ({ risk: str(x?.risk), potentialEffect: str(x?.potentialEffect), mitigationOrResponse: str(x?.mitigationOrResponse) }))
        : [],
      constraints: Array.isArray(r.risksAndConstraints?.constraints)
        ? r.risksAndConstraints!.constraints.map((x) => ({ constraint: str(x?.constraint), implication: str(x?.implication) }))
        : [],
    },
    expectedBusinessEffect: {
      intendedEffects: arr(r.expectedBusinessEffect?.intendedEffects),
      measurableEffects: arr(r.expectedBusinessEffect?.measurableEffects),
      effectsRequiringBaseline: arr(r.expectedBusinessEffect?.effectsRequiringBaseline),
      limitations: arr(r.expectedBusinessEffect?.limitations),
    },
    successCriteria: Array.isArray(r.successCriteria)
      ? r.successCriteria.map((s) => ({ criterion: str(s?.criterion), measurement: str(s?.measurement), evidenceRequired: str(s?.evidenceRequired) }))
      : [],
    commercialScope: {
      included: arr(r.commercialScope?.included),
      excluded: arr(r.commercialScope?.excluded),
      expectedResources: arr(r.commercialScope?.expectedResources),
      expectedDuration: str(r.commercialScope?.expectedDuration),
      clientResponsibilities: arr(r.commercialScope?.clientResponsibilities),
      downstreamUnitResponsibilities: arr(r.commercialScope?.downstreamUnitResponsibilities),
    },
    strategicRecommendation: {
      recommendation: str(r.strategicRecommendation?.recommendation, str(r.executiveSummary?.recommendedDirection)),
      rationale: str(r.strategicRecommendation?.rationale),
      evidenceBasis: arr(r.strategicRecommendation?.evidenceBasis),
      conditionsOfApproval: arr(r.strategicRecommendation?.conditionsOfApproval),
    },
  };
}

/** Concise proposal preview per the canonical commercial flow's "Strategy Proposal Ready for Review" gate -- the full structured proposal remains available to the approval flow via state.strategyProposal itself, this is only the Telegram-facing summary. */
function formatProposalPreview(state: WorkState, proposal: StrategyProposal): string {
  const lines = [
    `*Strategy Proposal Ready for Review* (v${proposal.proposalVersion})`,
    `Entity: ${state.matterToken || state.entityToken || state.workId}`,
    `\n*Strategic problem:* ${proposal.executiveSummary.strategicProblem}`,
    `\n*Recommended direction:* ${proposal.recommendedDirection.direction || proposal.executiveSummary.recommendedDirection}`,
    `\n*Proposed intervention:* ${proposal.proposedIntervention.interventionName} -- ${proposal.proposedIntervention.interventionSummary}`,
    proposal.commercialScope.included.length ? `\n*Scope (included):* ${proposal.commercialScope.included.join("; ")}` : null,
    proposal.deliverables.length ? `\n*Deliverables:* ${proposal.deliverables.map((d) => d.name).join("; ")}` : null,
    `\n*Timeline (${proposal.timeline.status}):* ${proposal.timeline.totalDuration}`,
    `\n*Expected business effect:* ${proposal.executiveSummary.expectedBusinessEffect}`,
    proposal.assumptions.length ? `\n*Key assumptions:* ${proposal.assumptions.map((a) => a.assumption).join("; ")}` : null,
    proposal.risksAndConstraints.risks.length || proposal.risksAndConstraints.constraints.length
      ? `\n*Key risks/constraints:* ${[...proposal.risksAndConstraints.risks.map((r) => r.risk), ...proposal.risksAndConstraints.constraints.map((c) => c.constraint)].join("; ")}`
      : null,
    `\n*Decision required:* ${proposal.executiveSummary.decisionRequired}\n\nThis is a recommendation, not yet an approved decision.`,
  ].filter(Boolean);
  return lines.join("\n").slice(0, 3900);
}

/**
 * Plain-text rendering of the APPROVED Strategy proposal, used only for the
 * shared output-delivery feature (src/outputDelivery.ts) -- the artifact the
 * user may save as a Google Doc after approving. No markdown emphasis (a Doc
 * is plain text); same facts as the preview, minus the "not yet approved"
 * trailer. Token-safety is checked downstream before storage.
 */
export function formatApprovedProposalOutput(state: WorkState, proposal: StrategyProposal): string {
  const lines = [
    `Strategy Proposal (v${proposal.proposalVersion}) -- APPROVED`,
    `Entity: ${state.matterToken || state.entityToken || state.workId}`,
    `Strategic problem: ${proposal.executiveSummary.strategicProblem}`,
    `Recommended direction: ${proposal.recommendedDirection.direction || proposal.executiveSummary.recommendedDirection}`,
    `Proposed intervention: ${proposal.proposedIntervention.interventionName} -- ${proposal.proposedIntervention.interventionSummary}`,
    proposal.commercialScope.included.length ? `Scope (included): ${proposal.commercialScope.included.join("; ")}` : null,
    proposal.deliverables.length ? `Deliverables: ${proposal.deliverables.map((d) => d.name).join("; ")}` : null,
    `Timeline (${proposal.timeline.status}): ${proposal.timeline.totalDuration}`,
    `Expected business effect: ${proposal.executiveSummary.expectedBusinessEffect}`,
    proposal.assumptions.length ? `Key assumptions: ${proposal.assumptions.map((a) => a.assumption).join("; ")}` : null,
    proposal.risksAndConstraints.risks.length || proposal.risksAndConstraints.constraints.length
      ? `Key risks/constraints: ${[...proposal.risksAndConstraints.risks.map((r) => r.risk), ...proposal.risksAndConstraints.constraints.map((c) => c.constraint)].join("; ")}`
      : null,
  ].filter(Boolean);
  return lines.join("\n").slice(0, 3900);
}

/**
 * Deterministic post-check on the AI-drafted proposal -- mirrors
 * evaluateCausationDiscipline's role for the diagnosis step: the AI's own
 * output is never taken on trust merely because it parsed as valid JSON. A
 * proposal missing any section Martin needs to actually evaluate what's
 * being proposed (or Finance needs to price it without redesigning it) is
 * never presented for approval as-is -- developStrategyProposal instead
 * treats this the same as any other blocked/insufficient outcome (Held,
 * with the specific missing sections named, recoverable via the existing
 * Held -> Pending retry path).
 */
export function evaluateProposalCompleteness(proposal: StrategyProposal): { valid: true } | { valid: false; reason: string } {
  const missing: string[] = [];
  if (!proposal.executiveSummary.businessSituation) missing.push("executive summary: business situation");
  if (!proposal.executiveSummary.strategicProblem) missing.push("executive summary: strategic problem");
  if (!proposal.executiveSummary.recommendedDirection) missing.push("executive summary: recommended direction");
  if (!proposal.executiveSummary.proposedIntervention) missing.push("executive summary: proposed intervention");
  if (!proposal.executiveSummary.expectedBusinessEffect) missing.push("executive summary: expected business effect");
  if (!proposal.strategicObjective.objective) missing.push("strategic objective");
  if (!proposal.recommendedDirection.direction) missing.push("recommended direction");
  if (!proposal.proposedIntervention.interventionName) missing.push("proposed intervention name");
  if (proposal.proposedIntervention.workstreams.length === 0) missing.push("intervention workstreams");
  if (proposal.deliverables.length === 0) missing.push("deliverables");
  if (proposal.timeline.phases.length === 0) missing.push("timeline phases");
  if (proposal.commercialScope.included.length === 0) missing.push("commercial scope (included)");
  if (proposal.assumptions.length === 0) missing.push("assumptions");
  if (proposal.risksAndConstraints.risks.length === 0 && proposal.risksAndConstraints.constraints.length === 0) missing.push("risks/constraints");
  if (proposal.expectedBusinessEffect.intendedEffects.length === 0) missing.push("expected business effect (intended effects)");
  if (proposal.successCriteria.length === 0) missing.push("success criteria");

  if (missing.length > 0) {
    return { valid: false, reason: `The drafted proposal is missing required section(s): ${missing.join("; ")}.` };
  }
  return { valid: true };
}

/**
 * Develops the complete Strategic Intervention Proposal from a validated
 * diagnosis and presents it for Martin's explicit Approve/Refine/Reject
 * decision -- the canonical commercial flow's gate before any Strategy ->
 * Finance Handoff may be created. A fresh proposalId + incremented
 * proposalVersion is minted every time this runs (initial proposal, or a
 * revised one after Refine); the prior version (if any) is preserved in
 * strategyProposalHistory, never discarded. The exact identity (workId +
 * proposalId + proposalVersion) is embedded in both pendingStrategyApproval
 * and the callback_data (as "<proposalId>.<version>.<decision>", joined with
 * "." rather than ":" so it survives the router's plain data.split(":")
 * unchanged) -- handleInterventionApproval checks all three against
 * pendingStrategyApproval exactly, so a stale button from an earlier or
 * superseded proposal can never approve a different/later one.
 */
async function developStrategyProposal(env: Env, state: WorkState, diagnosis: StrategyDiagnosisResult): Promise<WorkState> {
  const governance = await getStrategyGovernance(env);
  if (!governance) {
    return handleBlocked(env, state, "Could not retrieve canonical Strategy Analyst Hat Definition and/or Universal Role Contract from Notion while developing the proposal. Refusing to proceed without it.");
  }

  await advanceWorkStatus(env, state, "Developing the full Strategic Intervention Proposal...");

  const raw = await generate<RawStrategyProposal>(env, {
    taskId: "strategy.proposal_drafting",
    mode: "json",
    parts: { ...buildProposalDraftingPromptParts(governance.hatDefinition, governance.universalRoleContract, diagnosis), situation: state.strategy?.context ?? "" },
    maxTokens: 4000,
  });
  if (!raw) {
    return handleBlocked(env, state, "Could not generate a complete Strategic Intervention Proposal from the validated diagnosis -- the drafting call returned no usable output.");
  }

  const nextVersion = (state.strategy?.proposal?.proposalVersion ?? 0) + 1;
  const proposalId = crypto.randomUUID();
  const proposal = normalizeStrategyProposal(raw, proposalId, nextVersion);
  await advanceWorkStatus(env, state, "Checking the drafted proposal is complete");

  const completeness = evaluateProposalCompleteness(proposal);
  if (!completeness.valid) {
    console.error(`Strategy developStrategyProposal: proposal failed completeness check for work ${state.workId}: ${completeness.reason}`);
    // Nothing is mutated on this path -- the prior proposal (if any) and
    // its approval state are left exactly as they were, so a retry (via
    // the existing Held -> Pending path) re-drafts cleanly rather than
    // leaving a half-adopted revision in place.
    return handleBlocked(env, state, `${completeness.reason} Not presenting this as-is for approval.`);
  }

  return presentStrategyProposalForApproval(env, state, proposal, "created");
}

/**
 * The known-identity values checkStrategyProposalForKnownIdentity compares
 * a Proposal's serialized content against -- never persisted or forwarded,
 * only ever held locally for the duration of one comparison. entityName/
 * matterName are deliberately NOT checkable fields here: per the identity
 * architecture decision recorded in Notion (Sept 2026), those are always
 * the Entity/Matter's own token (e.g. "MAT-20"), never a real name, and a
 * Strategy Proposal legitimately references its own token throughout --
 * scanning for it would false-positive-block ordinary content, not catch
 * a leak. Only contactName/email/phone (from entityDraft, real only if
 * direct-entry intake is ever reactivated) are still real identity that
 * could leak.
 */
export interface KnownIdentityCheckInput {
  contactName?: string;
  email?: string;
  phone?: string;
}

/**
 * The bounded, deterministic known-identity check for a complete assembled
 * StrategyProposal -- the Strategy-side half of the two-part
 * strategyProposalTokenSafety guarantee (see its own doc comment in
 * types.ts). Deliberately NOT arbitrary-name/PII detection: it only tests
 * whether the Proposal's serialized content contains one of the SPECIFIC
 * known identity values supplied, using the exact same comparison
 * primitive (textContainsIdentityValue, handoffWriter.ts) findViolation
 * already uses for Handoff fields -- one matching implementation, not a
 * second one that could drift. `JSON.stringify(proposal)` is used as the
 * haystack specifically so every nested field/array in the Proposal is
 * covered, not just a hand-picked subset that could accidentally omit one.
 *
 * This function itself never persists, logs, or forwards the identity
 * values it's given -- it returns only which known-identity FIELDS were
 * checked (never their values) and, on a match, which field matched
 * (never the matched value itself) -- consistent with isTokenSafe's own
 * "the violation detail is never echoed" discipline in tokenSafeProposal.ts.
 */
export function checkStrategyProposalForKnownIdentity(
  proposal: StrategyProposal,
  identity: KnownIdentityCheckInput,
): { violation: string | null; identityFieldsChecked: KnownIdentityField[] } {
  const haystack = JSON.stringify(proposal);
  const identityFieldsChecked: KnownIdentityField[] = [];
  const checks: Array<[KnownIdentityField, string | undefined, "name" | "email" | "phone"]> = [
    ["contactName", identity.contactName, "name"],
    ["email", identity.email, "email"],
    ["phone", identity.phone, "phone"],
  ];
  for (const [field, value, kind] of checks) {
    if (!value?.trim()) continue;
    identityFieldsChecked.push(field);
    if (textContainsIdentityValue(haystack, value, kind)) {
      return {
        violation: `the drafted Strategy Proposal contains a known identity value (matched field: ${field}) -- refusing to present it for approval or route it downstream.`,
        identityFieldsChecked,
      };
    }
  }
  return { violation: null, identityFieldsChecked };
}

/**
 * Shared tail for both a freshly-drafted proposal (developStrategyProposal)
 * and a revised one (reviseStrategyProposal): pushes the prior version (if
 * any) onto history, presents the new version for Martin's Approve/Refine/
 * Reject decision, and resets approval state. `logVerb` only changes the
 * Activity Log's own wording ("created" vs "revised") -- everything else is
 * identical for both callers, including the approval gate itself: a
 * revised proposal never becomes approved merely because it was generated.
 *
 * This is also the shared seam for the bounded known-identity safety gate
 * (see checkStrategyProposalForKnownIdentity) -- because both callers
 * converge here, v1, v2, and every later refinement version are each
 * independently checked, never inheriting a prior version's result. The
 * check runs FIRST, before any state is mutated, so a failure here leaves
 * state.strategyProposal/strategyProposalHistory untouched -- the same
 * discipline the completeness check already applies one level up in both
 * callers.
 *
 * Reading state.entityDraft here (contact/email/phone) is a deliberate,
 * narrow exception to Strategy's own closed-context rule (Strategy's
 * diagnosis/drafting code never reads real identity, and still doesn't --
 * see resolveStrategyHandoffContext) -- this one local comparison exists
 * only because the same WorkSession/Durable Object happens to retain what
 * Sales already legitimately resolved, per the boundary-routing
 * inspection this implements. state.entityName/matterName are deliberately
 * NOT read here anymore: they are stale dependencies whenever they carry
 * real-world identity, and the gate below requires only the operational
 * Entity_ID/Matter_ID references instead. Nothing read here is written to
 * state.strategyProposal, the Handoff, logs, or any Telegram message --
 * only which fields were checked, never the values.
 */
async function presentStrategyProposalForApproval(
  env: Env,
  state: WorkState,
  proposal: StrategyProposal,
  logVerb: "created" | "revised",
): Promise<WorkState> {
  await advanceWorkStatus(env, state, "Checking the proposal against the approval gates (Entity/Matter reference, Sales boundary record, Commercial Value Evidence, known identity)");
  // A direct_request diagnosis (Martin addressing Strategy directly, or
  // BD routed in via resolveUnitRequest) has no Sales -> Strategy
  // Handoff at all -- there is nothing for a source-boundary attestation
  // to attest to, so this check only applies to a Handoff-originated
  // diagnosis, whose durable evidence handlePickup seeds from the Handoff
  // record (see readSourceBoundaryEvidence). For direct_request, result
  // "Passed" with checks: [] records honestly that no Sales boundary check
  // exists to run, rather than fabricating a five-check attestation.
  //
  // Gate 1 -- operational references: Entity_ID/Matter_ID are the
  // authoritative identity a Strategy work item operates on (seeded from
  // the Handoff at pickup, or resolved from Martin's explicit token for a
  // direct request). The prior requirement on state.entityName/matterName
  // is removed as a stale dependency: fresh sessions never have those, and
  // Strategy must never populate them by resolving real-world identity.
  if (!state.entityToken?.trim() || !state.matterToken?.trim()) {
    return handleBlocked(
      env,
      state,
      "no operational Entity/Matter reference (Entity_ID/Matter_ID) is on record for this work item -- refusing to treat this Strategy Proposal as safe to present or route downstream.",
    );
  }
  // Gate 2 -- source-boundary evidence: accept ONLY an explicitly recorded
  // Passed result bound to this Handoff. Missing, malformed, Failed, or
  // unbound evidence (left undefined at pickup) fails closed here. This
  // gate CONSUMES evidence recorded by the sender; Strategy never re-runs
  // the Sales boundary check, and the absence of identity-bearing content
  // is never inferred as proof the check happened.
  let sourceBoundary = state.strategy?.sourceBoundaryAttestation;
  if (state.entryType === "direct_request") {
    sourceBoundary = { handoffId: state.handoffId ?? state.workId, checked: true, result: "Passed", checks: [], identityFieldsChecked: [] };
  } else if (
    !sourceBoundary ||
    sourceBoundary.checked !== true ||
    sourceBoundary.result !== "Passed" ||
    !state.handoffId ||
    sourceBoundary.handoffId !== state.handoffId
  ) {
    return handleBlocked(
      env,
      state,
      "no Sales source-boundary identity check is on record for this work item's Sales -> Strategy Handoff -- refusing to treat this Strategy Proposal as safe to present or route downstream.",
    );
  }
  // Gate 3 -- upstream Commercial Value Evidence provenance. Finance is the
  // sole authority for whether commercial value evidence is sufficient to
  // price, so this gate proves exactly one thing: that the determination
  // Strategy would carry downstream EXISTS in the sending Handoff and parses
  // deterministically. It deliberately never inspects what the determination
  // says -- a block reading `Insufficient Evidence` is complete, valid
  // provenance and this gate passes it, because Strategy may be approved
  // either way and pricing sufficiency belongs to Finance
  // (validateFinanceJudgement, unchanged). What is refused is a proposal
  // routed downstream with no attributable determination at all, or one whose
  // block could only be read by interpreting it. Strategy never authorises,
  // estimates, or infers a number here; it only checks that the sender's
  // determination is on record.
  //
  // direct_request has no Sales -> Strategy Handoff to carry a block from,
  // handled the same honest way Gate 2 handles it: recorded as having no
  // upstream determination, never fabricated. Only a Handoff-originated work
  // item requires the block.
  if (state.entryType !== "direct_request" && !state.strategy?.commercialValueEvidenceBlock) {
    return handleBlocked(
      env,
      state,
      `no upstream Commercial Value Evidence block could be read from this work item's Sales -> Strategy Handoff (${state.strategy?.commercialValueEvidenceError ?? "the block is absent"}), so the proposal would be routed downstream with no attributable commercial-value determination -- refusing to present it for approval. Strategy never authors, estimates, or infers that determination itself.`,
    );
  }
  const identityCheck = checkStrategyProposalForKnownIdentity(proposal, {
    contactName: state.entityDraft?.name,
    email: state.entityDraft?.email,
    phone: state.entityDraft?.phone,
  });
  if (identityCheck.violation) {
    return handleBlocked(env, state, identityCheck.violation);
  }
  strategyOf(state).proposalTokenSafety = {
    proposalId: proposal.proposalId,
    proposalVersion: proposal.proposalVersion,
    sourceBoundary: { checked: true, identityFieldsChecked: sourceBoundary.identityFieldsChecked },
    proposalContent: { checked: true, identityFieldsChecked: identityCheck.identityFieldsChecked },
  };

  const previousVersion = state.strategy?.proposal;
  if (previousVersion) {
    strategyOf(state).proposalHistory = [...(state.strategy?.proposalHistory ?? []), previousVersion];
  }
  const proposalVersion = proposal.proposalVersion;
  strategyOf(state).proposal = proposal;

  await logActivity(env, {
    entry: `Strategy Proposal ${logVerb === "revised" ? "revised (v" + proposalVersion + ")" : "created"}: ${state.matterToken || state.entityToken || state.workId}`,
    type: "Decision",
    area: "Strategy",
    decisions: proposal.recommendedDirection.direction,
    decisionRationale: proposal.recommendedDirection.rationale,
    outcome: "Blocked",
  });

  await finishWorkStatus(env, state, `✅ Proposal v${proposalVersion} ready below -- awaiting your decision.`, "succeeded");
  const message = formatProposalPreview(state, proposal);
  // Telegram's callback_data has a hard 64-byte limit. workId alone is a
  // 36-char UUID (required so index.ts's data.split(":") can resolve the
  // right WorkSession), so the value portion here must be tiny -- a single
  // decision letter plus the integer proposalVersion is enough: version is
  // already a strictly-incrementing per-work-item counter, so it alone
  // (checked against pendingStrategyApproval.proposalVersion) gives the
  // same stale/superseded-proposal protection a full proposalId would,
  // without needing the UUID to round-trip through Telegram at all -- the
  // UUID itself is still kept in state.strategyProposal.proposalId for
  // internal bookkeeping/logging.
  const buttons = strategyProposalButtons(state.workId, proposalVersion);
  await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, message, buttons);

  strategyOf(state).pendingApproval = {
    kind: "strategy_intervention",
    strategyWorkSessionId: state.workId,
    proposalId: proposal.proposalId,
    proposalVersion,
    decisionOptions: ["approve", "refine", "reject"],
  };
  state.pendingActionSummary = {
    label: `Strategy Proposal v${proposalVersion}: ${state.matterToken || state.entityToken || state.workId}`,
    message,
    buttons,
    createdAt: new Date().toISOString(),
  };
  await logActivity(env, {
    entry: `Strategy approval request sent to Martin: ${state.matterToken || state.entityToken || state.workId}`,
    type: "Activity",
    area: "Strategy",
    activity: `Proposal v${proposalVersion} (${proposal.proposalId}) awaiting Approve/Refine/Reject.`,
    outcome: "Active",
  });

  strategyOf(state).approvalState = "AWAITING_INTERVENTION_APPROVAL";
  state.stage = "awaiting_intervention_approval";
  state.awaiting = undefined;
  return state;
}

/**
 * Applies Martin's scoped revision instruction to the EXISTING Strategy
 * Proposal -- the target semantic model this implements: existing Strategy
 * Proposal + Martin's revision instruction -> revised Strategy Proposal.
 * Never re-diagnoses, never touches state.strategyContext or the Handoff's
 * business-evidence fields -- `instruction` is Martin's control input
 * against an already-produced artifact, not verified business evidence
 * (see handleStrategyRefinement's own doc comment), so it is sent to the AI
 * ONLY as this call's `user` message, never merged into or persisted as
 * business context.
 *
 * This still runs as the exact same "strategy.proposal_drafting" semantic
 * task as the original drafting call -- no new task ID, no Outbound Data
 * Gate policy change. The gate (already sitting immediately before
 * provider.execute() in ai/policy.ts, unmodified by this function) inspects
 * `instruction` as part of the actual outbound message like any other
 * TOKEN_SAFE_RUNTIME content; if it contains a structurally-detectable
 * identity (email, phone, address, a titled or contact-marked name, a
 * company legal suffix), the gate blocks every provider attempt and this
 * call returns null -- handled below as "no usable output," the same
 * fail-closed path governance-retrieval or completeness failures already
 * use, never a silent redaction of Martin's instruction.
 */
async function reviseStrategyProposal(
  env: Env,
  state: WorkState,
  currentProposal: StrategyProposal,
  instruction: string,
): Promise<WorkState> {
  const governance = await getStrategyGovernance(env);
  if (!governance) {
    return handleBlocked(env, state, "Could not retrieve canonical Strategy Analyst Hat Definition and/or Universal Role Contract from Notion while revising the proposal. Refusing to proceed without it.");
  }

  await advanceWorkStatus(env, state, `Applying your requested change to v${currentProposal.proposalVersion}`);
  const raw = await generate<RawStrategyProposal>(env, {
    taskId: "strategy.proposal_drafting",
    mode: "json",
    parts: { ...buildProposalRevisionPromptParts(governance.hatDefinition, governance.universalRoleContract, currentProposal), situation: instruction },
    maxTokens: 4000,
  });
  if (!raw) {
    return handleBlocked(
      env,
      state,
      "Could not produce a revised Strategic Intervention Proposal from the requested change -- the revision call returned no usable output. (This is also what happens if the requested change could not be sent to the AI provider at all, e.g. because it named a real client/contact identity rather than describing the change in terms of the existing proposal -- rephrase without naming the company or a contact and try again.)",
    );
  }

  // Same proposal lineage, next version -- a revision of the existing
  // artifact, not a fresh proposal with a new identity.
  const proposalId = currentProposal.proposalId;
  const proposalVersion = currentProposal.proposalVersion + 1;
  const proposal = normalizeStrategyProposal(raw, proposalId, proposalVersion);
  await advanceWorkStatus(env, state, "Checking the revised proposal is complete");

  const completeness = evaluateProposalCompleteness(proposal);
  if (!completeness.valid) {
    console.error(`Strategy reviseStrategyProposal: revised proposal failed completeness check for work ${state.workId}: ${completeness.reason}`);
    // Nothing is mutated on this path -- state.strategyProposal is left
    // exactly as it was (still currentProposal), so a retry re-revises
    // cleanly rather than leaving a half-adopted revision in place.
    return handleBlocked(env, state, `${completeness.reason} Not presenting this as-is for approval.`);
  }

  return presentStrategyProposalForApproval(env, state, proposal, "revised");
}


/**
 * Locates a `${startMarker} ... ${endMarker}` block within `text` and
 * returns its inner content (trimmed), or null if the markers aren't both
 * present in order.
 *
 * The implementation itself now lives in src/labeledBlock.ts (a Unit-neutral
 * pure string primitive, so Sales's Commercial Value Evidence block and
 * Strategy's boundary block can share it without an import cycle). This
 * re-export keeps the established import path -- every existing consumer
 * (`../strategy/strategyAnalyst`) still resolves to the SAME single
 * implementation; there is still exactly one, not one per caller.
 */

/**
 * The canonical `Sources` payload for the Strategy -> Finance Handoff that
 * Martin's approval commits: the two OPAQUE operational Entity/Matter tokens
 * this Work operates under -- the Handoff's identity transport -- plus, when
 * the originating Sales -> Strategy Handoff declares one, the SAME canonical
 * Call Notes reference, forwarded.
 *
 * The tokens travel verbatim and are never resolved to canonical
 * Entity/Matter pages here: nothing derives a token from a page link, and no
 * Entity/Matter page is required merely to transport one. Resolution (through
 * ENIG's authorized operational stores) is the receiving side's job, at
 * pickup, in `resolveHandoffSources` -- a pair that does not resolve to real,
 * correctly-related records is refused there, fail-closed, with no consumer
 * ever acting on it. A token pair this Work does not have throws HERE instead
 * of writing a Handoff with no identity at all.
 *
 * The forwarded Call Notes URL is an exact direct-page link built from the
 * validated page id, never a title, a slug, or any other identifying detail
 * (the identity-write boundary: real identity may be read while preparing a
 * Handoff, but only opaque tokens or canonical page references may be written
 * to one). It is the upstream Handoff's own declared page, re-validated
 * through `resolveHandoffSources` on its own route before it travels.
 * Nothing is copied from the Call Notes record's CONTENT, and no reference is
 * fabricated, inferred, or resolved by title.
 *
 * Fails closed deliberately: an upstream `Sources` declaration that cannot be
 * extracted or re-validated THROWS -- the approval's existing catch turns
 * that into the established safe failure ("Couldn't create the Handoff to
 * Finance -- please try approving again.") with no Handoff written, so a
 * downstream Handoff is never created when a required upstream reference is
 * invalid or unverifiable. A legacy upstream Handoff (no `Sources` property)
 * simply carries no Call Notes reference: its free-text convention remains
 * its own transport and is never upgraded into a canonical link here.
 *
 * Exported for its own tests only; no other module calls it.
 */
export async function buildStrategyFinanceHandoffSources(env: Env, state: WorkState): Promise<HandoffSourceWriteEntry[]> {
  const entityToken = state.entityToken ?? "";
  const matterToken = state.matterToken ?? "";
  if (!entityToken || !matterToken) {
    throw new Error(
      `this Work carries ${entityToken ? "an Entity" : "no Entity"} token and ${matterToken ? "a Matter" : "no Matter"} token -- a Finance Handoff is never written without an established operational identity`,
    );
  }
  const sources: HandoffSourceWriteEntry[] = [
    { kind: "token", tokenKind: "entity", token: entityToken },
    { kind: "token", tokenKind: "matter", token: matterToken },
  ];
  if (state.handoffId) {
    const callNotesUrl = await resolveUpstreamCallNotesSourceUrl(env, state, { entityToken, matterToken });
    if (callNotesUrl) sources.push({ kind: "artifact", url: callNotesUrl });
  }
  return sources;
}

/**
 * The canonical URL text for one exact Notion page id: a bare-id link, the
 * form `parseNotionPageLink` accepts deterministically. A page's own `url`
 * carries a title-derived slug, so it is NEVER used -- slug text is
 * identity-bearing content and `Sources` is a protected Handoff field.
 */
function canonicalPageUrl(pageId: string): string {
  return `https://www.notion.so/${pageId.replace(/-/g, "").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")}`;
}

/**
 * The originating Sales -> Strategy Handoff's canonical Call Notes
 * reference, forwarded only when it EXISTS and is VALID: the upstream
 * Handoff must itself be Sources-enabled, and its declared sources must
 * resolve and validate fail-closed on their own route (exact page, real
 * parent, type permitted, Entity/Matter binding, Status, registry fields,
 * re-validated Approval Attestation -- the same resolution the pickup
 * performed). The forwarded URL names exactly that validated page. A legacy
 * upstream Handoff returns undefined: nothing declared, nothing forwarded,
 * and a free-text reference is never promoted into a canonical one.
 */
async function resolveUpstreamCallNotesSourceUrl(
  env: Env,
  state: WorkState,
  tokens: { entityToken: string; matterToken: string },
): Promise<string | undefined> {
  const access = strategyAnalystAccess(state);
  const upstream = await getPage(env, state.handoffId!, access);
  const extraction = extractHandoffSources(upstream.properties);
  if (!extraction.ok || extraction.mode !== "sources") return undefined;
  const resolution = await resolveHandoffSources(env, {
    properties: upstream.properties,
    tokens,
    route: { fromUnit: "Sales", toUnit: "Strategy" },
    access,
  });
  if (!resolution.ok) {
    throw new Error(
      `the originating Sales -> Strategy Handoff's Sources could not be validated (${resolution.reason}) -- refusing to forward an unverifiable Call Notes reference to Finance`,
    );
  }
  if (resolution.mode !== "sources" || !resolution.callNotes) return undefined;
  return canonicalPageUrl(resolution.callNotes.pageId);
}

/**
 * Martin's Approve/Refine/Reject decision on the current Strategy Proposal.
 * Verifies, before mutating anything: strategyApprovalState is exactly
 * AWAITING_INTERVENTION_APPROVAL, pendingStrategyApproval exists, and its
 * strategyWorkSessionId/proposalId/proposalVersion all match the callback
 * exactly -- a callback for a stale/superseded proposal version, or for a
 * different/completed WorkSession, is a logged no-op, never a mutation, per
 * the existing fail-closed stage-guard pattern used by every other approval
 * gate in this Worker (e.g. Finance's handleQuoteApproval). Reuses the
 * existing generic Telegram-callback/approval infrastructure -- no new
 * callback/approval mechanism was introduced.
 */
export async function handleInterventionApproval(
  env: Env,
  state: WorkState,
  proposalVersion: number,
  decision: "approve" | "refine" | "reject" | "discuss" | "end_discussion",
): Promise<WorkState> {
  // Note: only proposalVersion travels through the Telegram callback (see
  // developStrategyProposal's button construction -- callback_data has a
  // hard 64-byte limit, too small to also carry the full-UUID proposalId
  // alongside the required workId). proposalVersion is a strictly-
  // incrementing per-work-item counter, so matching it against
  // pendingStrategyApproval/state.strategyProposal gives the same
  // stale/superseded-proposal protection a proposalId match would.
  const pending = state.strategy?.pendingApproval;
  const proposal = state.strategy?.proposal;
  const identityMatches =
    state.strategy?.approvalState === "AWAITING_INTERVENTION_APPROVAL" &&
    !!pending &&
    pending.strategyWorkSessionId === state.workId &&
    pending.proposalVersion === proposalVersion &&
    !!proposal &&
    proposal.proposalVersion === proposalVersion &&
    proposal.proposalId === pending.proposalId;

  if (!identityMatches) {
    console.error(`Strategy handleInterventionApproval: stale/mismatched callback for work ${state.workId} (version ${proposalVersion})`);
    if (decision === "discuss" || decision === "end_discussion") {
      // Discuss writes nothing to Notion, not even for a stale button: the
      // console line above is its record. A discussion that is itself no
      // longer current is closed; a current one (opened on the newer
      // version this old button predates) is left exactly as it is.
      if (state.strategy?.discussion && !strategyDiscussionIsCurrent(state)) await closeStrategyDiscussion(env, state);
      await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "This button belongs to a proposal version that has already been resolved or superseded -- nothing to do.");
      return state;
    }
    await logActivity(env, {
      entry: `Strategy proposal approval callback ignored — stale or superseded`,
      type: "Blocker",
      area: "Strategy",
      decisionRationale: `Callback v${proposalVersion} did not match the current pending approval (state: ${state.strategy?.approvalState ?? "none"}). Treated as a no-op.`,
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "This proposal has already been resolved or superseded -- nothing to do.");
    return state;
  }

  if (decision === "discuss") return openStrategyDiscussion(env, state, proposal!);
  if (decision === "end_discussion") return endStrategyDiscussion(env, state, proposal!);

  // Approve, Refine and Reject are decisions: an open discussion ends first
  // (its pointer released), then the decision runs exactly as before.
  if (state.strategy?.discussion) await closeStrategyDiscussion(env, state);

  if (decision === "refine") {
    // Binds the refinement text Martin is about to type to the EXACT
    // proposal identity he was looking at when he tapped Refine (already
    // confirmed above, via identityMatches, to equal state.strategyProposal
    // at this exact moment) -- handleStrategyRefinement re-verifies this
    // against state.strategyProposal before applying anything, so a stale
    // or superseded refinement reply is a fail-closed no-op.
    strategyOf(state).pendingRefinement = { proposalId: proposal!.proposalId, proposalVersion };
    strategyOf(state).pendingApproval = undefined;
    state.pendingActionSummary = undefined;
    strategyOf(state).approvalState = "REFINEMENT_REQUESTED";
    await logActivity(env, {
      entry: `Strategy proposal refinement requested: ${state.matterToken || state.entityToken || state.workId}`,
      type: "Decision",
      area: "Strategy",
      decisionRationale: "Martin requested changes to the proposal. A refinement is not an approval -- no Finance Handoff created; the prior version is retained as historical context.",
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "Got it -- what should change about this proposal? Tell me what's off or what to take into account, and I'll produce a revised version.");
    state.stage = "strategy_refining";
    state.awaiting = "strategy_refinement_reason";
    // Martin's instruction is typed as an ordinary Workspace message, so the
    // topic's reply pointer is claimed for this Work until the instruction
    // is consumed (handleStrategyRefinement releases it).
    await claimWorkspaceReplies(env, state);
    return state;
  }

  if (decision === "reject") {
    strategyOf(state).pendingApproval = undefined;
    state.pendingActionSummary = undefined;
    strategyOf(state).approvalState = "REJECTED";
    if (state.handoffId) {
      await closeHandoffIfOpen(
        env,
        state.handoffId,
        "Strategy Proposal rejected by Martin with no further direction -- a materially new strategic attempt requires a new Handoff.",
        strategyAnalystAccess(state),
      ).catch((err) => console.error(`Strategy: failed to close originating Handoff ${state.handoffId} on rejection`, err));
    }
    await logActivity(env, {
      entry: `Strategy proposal rejected by Martin: ${state.matterToken || state.entityToken || state.workId}`,
      type: "Decision",
      area: "Strategy",
      decisionRationale: "Martin rejected the proposal outright, with no further direction. No Finance Handoff created; the current strategic attempt is closed and will not be reopened automatically.",
      outcome: "Complete",
    });
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `Understood -- this proposal for *${state.matterToken || state.entityToken}* has been rejected and closed. A new attempt would need a new Handoff.`);
    state.stage = "strategy_rejected";
    state.awaiting = undefined;
    return state;
  }

  // decision === "approve"
  //
  // Provenance re-check BEFORE the gated Action is recorded: Gate 3 proved
  // the upstream Commercial Value Evidence block present and parseable when
  // this proposal was presented, and the same proof is required again here,
  // so a commit can never produce a Finance Handoff missing the upstream
  // determination. It still says nothing about what the determination IS --
  // `Insufficient Evidence` rides through untouched (see Gate 3 above).
  const upstreamCommercialValueEvidence = state.entryType === "direct_request" ? null : state.strategy?.commercialValueEvidenceBlock;
  if (state.entryType !== "direct_request" && !upstreamCommercialValueEvidence) {
    return handleBlocked(
      env,
      state,
      `the Commercial Value Evidence block this proposal was approved with is no longer on record (${state.strategy?.commercialValueEvidenceError ?? "the block is absent"}) -- refusing to commit a Handoff to Finance that carries no attributable commercial-value determination. Strategy never authors that determination itself.`,
    );
  }
  try {
    // Same reason as handleStrategyHandoffApproval: the gated Action is the
    // privileged effect, and the proof has to be bound to it.
    recordWorkAction(state, COMMIT_DIAGNOSIS_ACTION);
    // Finance must receive BOTH blocks, side by side: the approved Strategy
    // Boundary Representation (unchanged, above) and the upstream Commercial
    // Value Evidence determination (verbatim, below). The latter is copied
    // byte-for-byte from the Sales -> Strategy Handoff -- never paraphrased,
    // summarised, re-parsed into prose, or regenerated -- so Finance judges
    // against exactly the determination Strategy was handed.
    const strategyBoundaryBlock = serializeStrategyBoundaryRepresentation(buildStrategyBoundaryRepresentation(proposal!));
    const verifiedFactsForFinance = upstreamCommercialValueEvidence
      ? `${strategyBoundaryBlock}\n\n${upstreamCommercialValueEvidence}`
      : strategyBoundaryBlock;
    // Operational identity for the Finance Handoff (LOG-1149): the two
    // opaque Entity/Matter tokens travel as `Sources` token entries -- the
    // one identity transport now -- alongside the upstream Sales -> Strategy
    // Handoff's own canonical Call Notes reference when it carries a
    // validated one. The upstream declaration is re-validated BEFORE the
    // write and fails closed, so no Handoff is committed whose evidence
    // reference could not be established.
    const financeHandoffSources = await buildStrategyFinanceHandoffSources(env, state);
    const { page: handoff } = await createHandoff(
      env,
      {
        Handoff: title(`Value-based quote request — ${state.matterToken || state.entityToken || state.workId}`),
        "From Unit": select("Strategy"),
        "From Hat": richText(HAT_NAME),
        "To Unit": select("Finance"),
        "To Hat": richText("Value-Based Pricing Assessor"),
        Type: select("Work"),
        Status: select("Pending"),
        Reason: richText(`Martin-approved Strategic Intervention Proposal (v${proposal!.proposalVersion}) ready for value-based pricing: ${proposal!.proposedIntervention.interventionName}`.slice(0, 1900)),
        "Required Next Action": richText(
          "Conduct value-based pricing assessment of the approved Strategy intervention without redesigning, substituting, removing, or materially altering it. Do not treat any disclosed budget or willingness-to-pay as the pricing basis -- price the approved intervention's value, or hold and state what's missing.",
        ),
        "Expected Output": richText(
          "An authoritative quote, currency, priced scope, pricing rationale, timing considered, pricing assumptions, and quote validity for the approved intervention -- or an explicit Held status naming the specific missing evidence.",
        ),
        "Acceptance Criteria": richText(
          "Approved intervention preserved; approved scope preserved; approved timeline considered; value-based pricing applied; budget/WTP not used as pricing basis; no strategic redesign; no material substitution; pricing assumptions explicit; currency correct.",
        ),
        "Sources": sourcesRichText(financeHandoffSources),
        Assumptions: richText(proposal!.assumptions.map((a) => `${a.assumption} (${a.basis}; materiality: ${a.materiality})`).join("\n").slice(0, 1900)),
        "Open Questions": richText(proposal!.expectedBusinessEffect.limitations.join("\n").slice(0, 1900)),
        "Verified Facts & Sources": richTextLong(verifiedFactsForFinance),
      },
      { entityToken: state.entityToken ?? "", matterToken: state.matterToken ?? "" },
      // Same shape as handleStrategyHandoffApproval: consuming the staged
      // proposal approval here is what mints the proof that authorizes this
      // governed create. state.pendingStrategyApproval was cleared by the
      // callback's own guard above, so a replay cannot reach this.
      strategyAnalystAccess(
        state,
        mintApprovalProofForWork(state, env.HANDOFFS_DATA_SOURCE_ID),
      ),
    );

    // Close the Sales -> Strategy Handoff only now that the approved
    // proposal has been successfully transferred onward -- per the
    // canonical flow, this is deferred until here (not at proposal-
    // development time), and only after the Finance Handoff actually exists.
    if (state.handoffId) {
      // BD-13: record the Result evidence before the closure -- the
      // independent Machinery Worker verification judges the declared
      // criteria against exactly this set.
      await recordResultEvidence(state, [
        {
          kind: "strategy_proposal",
          ref: `${state.workId}-proposal-v${proposal!.proposalVersion}`,
          note: "the Martin-approved Strategic Intervention Proposal this Result delivers (handed to Finance)",
          content: `Proposal v${proposal!.proposalVersion}: ${proposal!.proposedIntervention.interventionName}\nFinance Handoff ${handoff.id}\n${proposal!.proposedIntervention.interventionSummary ?? ""}`.slice(0, MAX_RESULT_EVIDENCE_CONTENT_CHARS),
        },
      ]).then((rec) => {
        if (!rec.ok) console.error(`Strategy: Result evidence NOT recorded for ${state.workId} -- ${rec.reason}`);
      });
      // BD-8: the successful closure of the originating Handoff routes
      // through the one generic Result review gate, keeping the existing
      // .catch -- a refusal (or a Notion error) only ever leaves the
      // Handoff open, and the refusal reason is surfaced below.
      await closeHandoffOnResult(
        env,
        state,
        state.handoffId,
        `Proposal v${proposal!.proposalVersion} approved by Martin and handed off to Finance (Handoff ${handoff.id}): ${proposal!.proposedIntervention.interventionName}`.slice(0, 1900),
        strategyAnalystAccess(state),
      ).then((closure) => {
        if (!closure.closed) console.error(`Strategy: originating Handoff ${state.handoffId} NOT closed -- Result review gate refused: ${closure.reason}`);
      }).catch((err) => console.error(`Strategy: failed to close originating Handoff ${state.handoffId}`, err));
    }

    await kvPut(env, `handoff_workitem:${handoff.id}`, state.workId);
    state.handoffId = handoff.id;
    strategyOf(state).pendingApproval = undefined;
    state.pendingActionSummary = undefined;
    strategyOf(state).approvalState = "APPROVED";

    await logActivity(env, {
      entry: `Martin approved Strategy Proposal -- Strategy -> Finance Handoff created`,
      type: "Decision",
      area: "Strategy",
      decisions: `Approved: ${proposal!.proposedIntervention.interventionName}`,
      decisionRationale: `Handoff ${handoff.id} created for Finance to price the approved intervention (proposal v${proposal!.proposalVersion}).`,
      outcome: "Complete",
    });
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `Approved -- routed to Finance for pricing. I'll let you know once Finance responds.`);

    // Shared output delivery (src/outputDelivery.ts): capture this approved
    // output so the user may file it as a Google Doc. Token-safety is checked
    // inside captureApprovedOutput (fails closed -- nothing offered if the
    // text is not clean). One shared feature, no per-Action Tool declaration.
    state = await captureApprovedOutput(env, state, {
      title: `Strategy Proposal -- ${proposal!.proposedIntervention.interventionName}`,
      text: formatApprovedProposalOutput(state, proposal!),
    });
    // See WorkState.pendingHandoffAutoCheck's doc comment.
    state.pendingHandoffAutoCheck = true;

    // Strategy's execution on this Handoff ends here -- Finance discovers
    // and picks up the new Handoff independently (see
    // discoverPendingHandoffsForUnit), the same cross-Unit
    // execution-boundary pattern every other Handoff in this Worker uses.
    state.stage = "awaiting_finance";
    state.awaiting = undefined;
  } catch (err) {
    console.error(`Strategy: failed to create Strategy -> Finance Handoff for work ${state.workId}`, err);
    // Leave pendingStrategyApproval/strategyApprovalState intact so
    // approving again actually retries, rather than silently having
    // nothing left to act on.
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "Couldn't create the Handoff to Finance -- please try approving again.");
  } finally {
    // Same reason as handleStrategyHandoffApproval: the gated Action describes
    // the commit, not the Work. Leaving the Work on commit_diagnosis after this
    // point would judge the remaining bookkeeping in this Work (the inbound
    // Handoff close above already happened, but the Work outlives this call)
    // against a gate it does not belong behind.
    recordWorkAction(state, DIAGNOSE_ACTION);
  }

  return state;
}

/**
 * Revision loop after Refine. Martin's text here is a scoped revision
 * instruction against the CURRENT Strategy Proposal, never verified
 * business evidence -- it is NEVER appended to state.strategyContext (that
 * remains exactly the token-safe Handoff-derived context it already was),
 * never written to the Handoff's Verified Facts & Sources or any other
 * durable business-evidence field, and never triggers a re-diagnosis. It
 * is applied via reviseStrategyProposal, which sends it to the AI only as
 * that call's own `user` message, bound to and grounded in the existing
 * proposal object already held in state.strategyProposal.
 *
 * Fails closed before touching anything if this reply doesn't match the
 * exact Proposal ID + Version Martin was actually shown when he tapped
 * Refine (see pendingStrategyRefinement's own doc comment) -- a stale or
 * superseded refinement reply is a logged no-op, the same discipline
 * handleInterventionApproval already applies to the Approve/Refine/Reject
 * buttons themselves.
 */
export async function handleStrategyRefinement(env: Env, state: WorkState, text: string): Promise<WorkState> {
  const pending = state.strategy?.pendingRefinement;
  const currentProposal = state.strategy?.proposal;
  const identityMatches =
    !!pending &&
    !!currentProposal &&
    pending.proposalId === currentProposal.proposalId &&
    pending.proposalVersion === currentProposal.proposalVersion;

  if (!identityMatches) {
    strategyOf(state).pendingRefinement = undefined;
    await releaseWorkspaceReplies(env, state);
    console.error(`Strategy handleStrategyRefinement: stale/mismatched refinement request for work ${state.workId}`);
    await logActivity(env, {
      entry: `Strategy refinement request ignored — stale or superseded`,
      type: "Blocker",
      area: "Strategy",
      decisionRationale: `Refinement text arrived bound to ${pending ? `${pending.proposalId} v${pending.proposalVersion}` : "no pending refinement"}, but the current Strategy Proposal is ${currentProposal ? `${currentProposal.proposalId} v${currentProposal.proposalVersion}` : "absent"}. Treated as a no-op -- nothing was applied.`,
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      "This refinement request no longer matches the current Strategy Proposal -- nothing was applied. If you still want a change, tap Refine again on the current proposal.",
    );
    return state;
  }

  const instruction = text.trim();
  if (!instruction) {
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "That looked empty -- what should change about this proposal?");
    return state;
  }

  strategyOf(state).pendingRefinement = undefined;
  await releaseWorkspaceReplies(env, state);
  await sendStrategyRefinementInProgressAck(env, state, currentProposal!.proposalVersion);
  return withWorkspaceTypingIndicator(env, () => reviseStrategyProposal(env, state, currentProposal!, instruction));
}

// ---- Discuss ----------------------------------------------------------------
//
// A read-only conversation about the CURRENT Strategy Proposal, opened from
// the proposal's own Discuss button. It never changes the proposal, the
// diagnosis, strategyContext, the Handoff or anything in Notion, never
// creates a version, and never decides anything: Revise is the existing
// Refine path on Martin's own instruction (the discussion is deliberately
// NOT passed into it -- AI answers are not evidence or authority), and End
// returns the Work to the proposal awaiting Approve / Refine / Reject. The
// approval lifecycle is untouched throughout: strategyApprovalState stays
// AWAITING_INTERVENTION_APPROVAL and pendingStrategyApproval stays staged,
// so the re-pickup guard holds and the proposal's buttons keep working.

/** How many earlier exchanges each discussion call carries. */
const MAX_DISCUSSION_TURNS = 6;
/** Longest saved answer; the full answer is always shown to Martin. */
const MAX_SAVED_ANSWER_CHARS = 2000;
const WITHHELD_ANSWER =
  "(answer withheld from discussion memory -- it matched an Outbound Data Gate pattern, so it is not re-sent with later questions)";

/**
 * The proposal's decision buttons. Every value carries the proposal version
 * ("<version>.<letter>"), so handleInterventionApproval's identity check
 * refuses a stale button. Discuss is not a decision: it opens a read-only
 * conversation and leaves the pending approval exactly as it is.
 */
function strategyProposalButtons(workId: string, proposalVersion: number): InlineButton[][] {
  return [
    [
      { text: "✅ Approve", callback_data: `sprop:${workId}:${proposalVersion}.a` },
      { text: "💬 Discuss", callback_data: `sprop:${workId}:${proposalVersion}.d` },
    ],
    [
      { text: "🔁 Refine", callback_data: `sprop:${workId}:${proposalVersion}.r` },
      { text: "❌ Reject", callback_data: `sprop:${workId}:${proposalVersion}.j` },
    ],
    approveAndSaveRow(`sprop:${workId}:${proposalVersion}.a`),
  ];
}

/** Buttons on every discussion message: Revise is the existing Refine; End returns to the proposal. */
function strategyDiscussionButtons(workId: string, proposalVersion: number): InlineButton[][] {
  return [
    [
      { text: "🔁 Revise", callback_data: `sprop:${workId}:${proposalVersion}.r` },
      { text: "🏁 End discussion", callback_data: `sprop:${workId}:${proposalVersion}.e` },
    ],
  ];
}

/**
 * Routes ordinary typed Workspace messages to this Work while it waits for
 * Martin's text (a discussion question or a refinement instruction), by
 * claiming the Workspace topic's existing active-work pointer -- the one
 * routeIncomingText already consults before any other routing. Handoff-
 * picked Work is otherwise reachable only by a Telegram Reply, because its
 * own chatId/threadId are Martin's DM, not the Workspace topic its
 * messages are posted to.
 */
async function claimWorkspaceReplies(env: Env, state: WorkState): Promise<void> {
  const target = getWorkspaceTarget(env);
  if (!target) return;
  await setActiveWorkId(env, target.chatId, target.threadId, state.workId);
}

/** Releases that pointer -- only if it still names this Work, so another Work's claim is never wiped. */
async function releaseWorkspaceReplies(env: Env, state: WorkState): Promise<void> {
  const target = getWorkspaceTarget(env);
  if (!target) return;
  await clearActiveWorkIdIfMatches(env, target.chatId, target.threadId, state.workId);
}

/**
 * True only when the open discussion is bound to the exact proposal that is
 * current AND still the one awaiting Martin's decision -- re-checked on every
 * discussion interaction, so a question or button can never act on a
 * version it was not opened on.
 */
function strategyDiscussionIsCurrent(state: WorkState): boolean {
  const discussion = state.strategy?.discussion;
  const proposal = state.strategy?.proposal;
  const pending = state.strategy?.pendingApproval;
  return (
    !!discussion &&
    !!proposal &&
    !!pending &&
    state.strategy?.approvalState === "AWAITING_INTERVENTION_APPROVAL" &&
    discussion.proposalId === proposal.proposalId &&
    discussion.proposalVersion === proposal.proposalVersion &&
    pending.proposalId === proposal.proposalId &&
    pending.proposalVersion === proposal.proposalVersion
  );
}

/** Ends any open discussion and returns the Work to the plain proposal-awaiting-decision state. */
async function closeStrategyDiscussion(env: Env, state: WorkState): Promise<void> {
  strategyOf(state).discussion = undefined;
  if (state.awaiting === "strategy_discussion") state.awaiting = undefined;
  if (state.stage === "strategy_discussing") state.stage = "awaiting_intervention_approval";
  await releaseWorkspaceReplies(env, state);
}

async function openStrategyDiscussion(env: Env, state: WorkState, proposal: StrategyProposal): Promise<WorkState> {
  const version = proposal.proposalVersion;
  if (strategyDiscussionIsCurrent(state)) {
    await claimWorkspaceReplies(env, state);
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      `A discussion about proposal v${version} is already open -- just type your question here.`,
      strategyDiscussionButtons(state.workId, version),
    );
    return state;
  }
  strategyOf(state).discussion = { proposalId: proposal.proposalId, proposalVersion: version, turns: [] };
  state.awaiting = "strategy_discussion";
  state.stage = "strategy_discussing";
  await claimWorkspaceReplies(env, state);
  await sendWorkspaceHatMessage(
    env,
    { ...state, hat: HAT_NAME },
    `💬 *Discussing proposal v${version}.* Ask me anything about it or the reasoning behind it. I'll answer only from what this Work holds -- the evidence, the Skill findings, the diagnosis and the proposal -- and say plainly when the evidence doesn't cover something.\n\nWhile this is open, everything you type in this topic comes to me. Nothing here changes the proposal: tap *Revise* to change it (you'll state the change yourself), or *End discussion* to go back to Approve / Refine / Reject.`,
    strategyDiscussionButtons(state.workId, version),
  );
  return state;
}

async function endStrategyDiscussion(env: Env, state: WorkState, proposal: StrategyProposal): Promise<WorkState> {
  const version = proposal.proposalVersion;
  if (!state.strategy?.discussion) {
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, `No discussion is open -- proposal v${version} is awaiting your decision.`, strategyProposalButtons(state.workId, version));
    return state;
  }
  await closeStrategyDiscussion(env, state);
  await sendWorkspaceHatMessage(
    env,
    { ...state, hat: HAT_NAME },
    `Discussion closed. Proposal v${version} is unchanged and awaiting your decision.`,
    strategyProposalButtons(state.workId, version),
  );
  return state;
}

/**
 * Grounds the discussion call in everything this Strategy Work already
 * holds -- and nothing else: live governance, the sanitized evidence
 * captured at pickup (with the Strategy Analysis synthesis, when one ran),
 * the Skill findings, the diagnosis, the current proposal, the upstream
 * Commercial Value Evidence block, and the earlier exchanges labelled as
 * conversation rather than evidence. Martin's question is the call's own
 * user message. Read-only by construction: nothing here is written back.
 */
function buildProposalDiscussionPromptParts(
  hatDefinition: string,
  universalRoleContract: string,
  state: WorkState,
  proposal: StrategyProposal,
  turns: readonly { question: string; answer: string }[],
): Pick<GeneratePromptParts, "persona" | "behavior" | "skillContent" | "context"> {
  const findings = state.strategy?.skillFindings ?? [];
  return {
    ...strategyGovernancePersonaBehavior(hatDefinition, universalRoleContract),
    skillContent: [
      "=== TASK (execution mechanics -- not part of the governance above) ===",
      `Martin is discussing the CURRENT Strategic Intervention Proposal (v${proposal.proposalVersion}) with you before he decides whether to approve, revise or reject it. The user message that follows this system prompt is his question. Answer that question, using only the material below -- it is everything this Strategy Work holds.`,
      "=== DISCIPLINE (do not weaken) ===",
      "For each substantive point, say where it comes from: the client evidence, a Skill finding, the diagnosis, the proposal, or the governance. Keep what the client evidence actually says separate from inference, assumption and the proposal's own reasoning. When the material does not cover what he asked, say so plainly -- never fill a gap with a plausible guess.",
      "This conversation changes nothing. Never say or imply the proposal, diagnosis or evidence has been or will be changed, never draft a revised proposal, and never treat anything as decided -- Martin decides. If he wants a change, tell him to tap Revise and state it.",
      "Refer to the client only by its Entity/Matter tokens. Never write a real company or person name, email, phone number or address, even if his question contains one.",
    ].join("\n\n"),
    context: [
      "=== CLIENT EVIDENCE (sanitized, captured when the Handoff was picked up; includes the Strategy Analysis synthesis when one ran) ===",
      state.strategy?.context || state.strategy?.question || "(none on record)",
      "=== STRATEGY SKILL FINDINGS ===",
      findings.length > 0 ? findingsText(findings) : "(no Strategy Skill was invoked for this diagnosis)",
      "=== DIAGNOSIS ===",
      state.strategy?.diagnosis ? JSON.stringify(state.strategy?.diagnosis) : "(none on record)",
      `=== CURRENT PROPOSAL (v${proposal.proposalVersion}) ===`,
      JSON.stringify(proposal),
      "=== UPSTREAM COMMERCIAL VALUE EVIDENCE (carried from Sales; Strategy never authors it) ===",
      state.strategy?.commercialValueEvidenceBlock ?? "(none on record)",
      "=== THIS DISCUSSION SO FAR (conversation, not evidence) ===",
      turns.length > 0 ? turns.map((t, i) => `Q${i + 1}: ${t.question}\nA${i + 1}: ${t.answer}`).join("\n\n") : "(this is the first question)",
      "=== RESPONSE FORMAT (execution mechanics) ===",
      'Return JSON exactly: {"answer": "..."} -- plain prose for a Telegram message, under about 300 words.',
    ].join("\n\n"),
  };
}

/**
 * One discussion question (awaiting "strategy_discussion"). Re-verifies the
 * discussion's proposal binding before anything runs; answers from
 * buildProposalDiscussionPromptParts under the registered
 * strategy.proposal_discussion task; reports a failed call by its real
 * cause (describeAiFailure) instead of a generic "no AI provider"; and
 * saves the exchange only when the call succeeded. An answer the Outbound
 * Data Gate's own detector would refuse is shown in full but saved
 * withheld, so a saved turn can never block a later question. Never calls
 * handleBlocked: a failed question must not Hold the Handoff or touch the
 * approval state.
 */
export async function handleStrategyDiscussion(env: Env, state: WorkState, text: string): Promise<WorkState> {
  if (!strategyDiscussionIsCurrent(state)) {
    console.error(`Strategy handleStrategyDiscussion: stale discussion for work ${state.workId} -- refused, nothing run`);
    await closeStrategyDiscussion(env, state);
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      "This discussion no longer matches the current Strategy Proposal -- nothing was done. Tap Discuss on the current proposal to start a new one.",
    );
    return state;
  }
  const discussion = state.strategy?.discussion!;
  const proposal = state.strategy?.proposal!;
  const version = proposal.proposalVersion;
  const buttons = strategyDiscussionButtons(state.workId, version);

  const question = text.trim();
  if (!question) {
    await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "That looked empty -- what would you like to know about this proposal?", buttons);
    return state;
  }

  await startWorkStatus(env, state, HAT_NAME, `${strategyProgressHeader(state, "proposal")} · discussing v${version}`, `Checked this discussion is still on proposal v${version}`);
  await advanceWorkStatus(env, state, "Loading the Strategy Analyst's governance from Notion");
  const governance = await getStrategyGovernance(env);
  if (!governance) {
    await finishWorkStatus(env, state, "⛔ Couldn't load the governance -- nothing was sent to the AI and nothing was saved.", "failed");
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      "Couldn't answer that: the Strategy Analyst Hat Definition and/or Universal Role Contract couldn't be retrieved from Notion, and I don't answer without them. The discussion is still open -- ask again in a moment.",
      buttons,
    );
    return state;
  }

  const findingsCount = state.strategy?.skillFindings?.length ?? 0;
  await advanceWorkStatus(
    env,
    state,
    `Gathering what this Work holds: the evidence captured at pickup, ${findingsCount} Skill finding${findingsCount === 1 ? "" : "s"}, the diagnosis, proposal v${version}${discussion.turns.length > 0 ? `, ${discussion.turns.length} earlier exchange${discussion.turns.length === 1 ? "" : "s"}` : ""}`,
  );
  await advanceWorkStatus(env, state, "Asking the AI (Strategy discussion task)");
  const outcome = await withWorkspaceTypingIndicator(env, () =>
    generateWithOutcome<{ answer?: unknown }>(env, {
      taskId: "strategy.proposal_discussion",
      parts: { ...buildProposalDiscussionPromptParts(governance.hatDefinition, governance.universalRoleContract, state, proposal, discussion.turns), situation: question },
      maxTokens: 1200,
    }),
  );
  const answer = outcome.ok && typeof outcome.json.answer === "string" ? outcome.json.answer.trim() : "";
  if (!outcome.ok || !answer) {
    const reason = !outcome.ok
      ? describeAiFailure(outcome.cause, outcome.gateReasons, "Your question or the material sent with it")
      : "The AI replied without an answer in it (unparseable). This is an infrastructure failure, not an evidence judgement.";
    const statusLine = !outcome.ok && outcome.cause === "outbound_gate_blocked" ? "⛔ Refused by the Outbound Data Gate" : "⛔ No usable answer came back";
    await finishWorkStatus(env, state, `${statusLine} -- nothing was saved.`, "failed");
    await sendWorkspaceHatMessage(
      env,
      { ...state, hat: HAT_NAME },
      `Couldn't answer that.\n\n${reason}\n\nThe discussion is still open and nothing was saved -- ask again, or tap End discussion.`,
      buttons,
    );
    return state;
  }

  await finishWorkStatus(env, state, `✅ Answered below -- proposal v${version} is unchanged.`, "succeeded");
  await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, answer.slice(0, 3800), buttons);

  // Saved only now, after a successful call. Checked with the gate's own
  // detector first, so the saved memory is always content the gate would
  // let through on the next question.
  const trimmedAnswer = answer.slice(0, MAX_SAVED_ANSWER_CHARS);
  const savedAnswer = classifyOutboundText(trimmedAnswer, false).classification === "DEFINITELY_PERMITTED" ? trimmedAnswer : WITHHELD_ANSWER;
  discussion.turns = [...discussion.turns, { question, answer: savedAnswer }].slice(-MAX_DISCUSSION_TURNS);
  return state;
}

/**
 * Clarification/Held retry loop. Rather than continuing in-session (which
 * would bypass the pickup-idempotency boundary), this requeues the Handoff:
 * appends the added detail to Verified Facts & Sources and returns Status
 * to Pending, so discovery re-finds it and hands it back through
 * handlePickup's own claim-then-process guard, so it is picked up again
 * exactly once. (Contrast Finance's own evidence-clarification loop, which
 * re-runs in-session and never rewrites the record -- see
 * valueBasedPricingAssessor.ts's handleValueContextClarification.)
 */
export async function handleStrategyClarification(env: Env, state: WorkState, text: string, skills: ResolvedActionSkillSet): Promise<WorkState> {
  // The upstream Commercial Value Evidence block must survive this rewrite:
  // the proposal approval gate re-reads it from this very field on the next
  // pickup, and when the evidence base came from approved Call Notes (order
  // 2) it does NOT contain the block. Writing `strategyContext` back over
  // the record unchanged would delete the block and turn a recoverable
  // clarification into a permanent provenance failure. So the block is
  // re-appended verbatim when it is not already in the base being written.
  const baseContext = state.strategy?.context ?? "";
  const preservedValueEvidenceBlock =
    state.strategy?.commercialValueEvidenceBlock && !baseContext.includes(state.strategy?.commercialValueEvidenceBlock)
      ? `\n\n${state.strategy?.commercialValueEvidenceBlock}`
      : "";
  const augmentedContext = `${baseContext}${preservedValueEvidenceBlock}\n\nAdditional detail: ${text}`;
  strategyOf(state).context = augmentedContext;

  if (!state.handoffId) {
    // No Handoff context to requeue against (shouldn't normally occur) --
    // fall back to direct continuation rather than losing the message.
    await sendStrategyInProgressAck(env, state);
    return runDiagnosis(env, state, skills);
  }

  await updateHandoff(env, state.handoffId, {
    "Verified Facts & Sources": richTextLong(augmentedContext),
    Status: select("Pending"),
  }, strategyAnalystAccess(state));
  await logActivity(env, {
    entry: `Strategy Handoff retry — returned Held to Pending`,
    type: "Decision",
    area: "Strategy",
    decisionRationale: "Martin supplied additional detail resolving the prior blocker; requeued for re-pickup.",
    outcome: "Active",
  });
  await sendWorkspaceHatMessage(env, { ...state, hat: HAT_NAME }, "Got it -- queued for re-diagnosis with the added detail. I'll follow up here once it's done.");
  state.stage = "strategy_retry_queued";
  state.awaiting = undefined;
  return state;
}

/** Free-text follow-up after a delivered diagnosis -- re-runs with the added context. */
export async function handleStrategyFeedback(env: Env, state: WorkState, text: string, skills: ResolvedActionSkillSet): Promise<WorkState> {
  strategyOf(state).context = `${state.strategy?.context ?? ""}\n\nMartin's follow-up: ${text}`;
  await sendStrategyInProgressAck(env, state);
  return runDiagnosis(env, state, skills);
}
