import type { Env, WorkState } from "../../types";
import { resolveRecordedActionSkills } from "../../runtime/actionSkills";
import type { ActionDefinition } from "../../hats/actionRegistry";
import { workSessionContext } from "../../access";
import type { HatManifest, UnitManifest, ApprovalCallbackHandler } from "../unitManifest";
import type { MarketingHatDefinition, MarketingHatName } from "../../hats/types";
import { MARKETING_HAT_REGISTRY, isMarketingHat, marketingHatSummaryList } from "../../hats/registry";
import { classifyCandidateHats } from "../../hats/intakeClassification";
import {
  REGISTERED_MARKETING_RELATIONSHIPS,
  resolveMarketingCandidateRelationships,
  selectMarketingAmbiguityReasonCode,
} from "../../hats/relationships";
import { generate, type GeneratePromptParts } from "../../ai";
import { logActivity } from "../../log";
import { sendWorkspaceHatMessage, withWorkspaceTypingIndicator, type InlineButton } from "../../telegram";
import { approveAndSaveRow, captureApprovedOutput } from "../../outputDelivery";
import { advanceWorkStatus, finishWorkStatus, startWorkStatus, workStatusHeader } from "../../runtime/workStatus";
import { getGovernance, UNIVERSAL_ROLE_CONTRACT_PAGE_ID } from "../../governance";
import { closeHandoffOnResult } from "../../handoffLifecycle";
import { MAX_RESULT_EVIDENCE_CONTENT_CHARS, recordOutputApprovalAsResultApproval, recordResultEvidence } from "../../resultReview";
import { hashContent } from "../../contentHash";
import { researchHeldInRun } from "../../runtime/webLookupAllowance";
import type { ResultReviewEvidenceItem } from "../../types";
import { handleHandoffPickup } from "../../hats/executionEngine";
import { marketingOf, migrateLegacyMarketingState } from "./marketingState";

/**
 * Marketing's Unit Registry manifest (ENIG Operating Model design doc,
 * "The Unit Registry") -- deliberately partial, by design, not by
 * oversight. Unlike Business Development (built from scratch on this
 * pattern) or Sales's Lead Generation Specialist (a single existing
 * action wrapped as-is), Marketing already has real, live, actively-used
 * Stage 1/2 routing logic in handleMarketingIntake (below -- relocated
 * from src/hats/executionEngine.ts):
 * classifyCandidateHats (Stage 1: which Hat) + resolveMarketingCandidateRelationships
 * (Stage 2: deterministic relationship-based tie-breaking across multiple
 * valid candidates, backed by 5 registered relationship IDs -- see
 * relationships.ts/relationships.test.ts).
 *
 * That Stage 2 had no equivalent in the generic manifest dispatch when
 * this manifest was written (unitManifest.ts's Hat resolution only
 * supported "exactly one candidate, or ambiguous" -- it could not express
 * relationship-based tie-breaking across several valid candidates). Forcing
 * Marketing's real routing onto the generic resolver at that time would
 * have silently replaced deterministic relationship resolution with
 * weaker ambiguity-by-default behavior for an already-live, actively-used
 * Unit -- a real regression risk, not merely a cosmetic one. Per
 * Architect/Martin's explicit direction: "manifest-based
 * should standardize the contract, not require every Unit to have
 * identical routing semantics."
 *
 * The generic contract NOW CAN express these semantics: this manifest
 * declares hatRelationships (the same REGISTERED_MARKETING_RELATIONSHIPS
 * constant, by reference), and resolveOrganization evaluates it whenever
 * an intake interpretation validates to several of this Unit's Hats
 * (conformance-tested against this real manifest). What still keeps the
 * Cowork compatibility path below is behaviour equivalence, not capability:
 * running Marketing's Cowork intake generically first would change its
 * clarification semantics (Marketing's intake sets the Work onto
 * awaiting: marketing_clarification so Martin's next reply re-runs
 * classification; the generic ambiguity path replies and creates no Work),
 * so the path stays until that equivalence is deliberately built and
 * proven.
 *
 * So this manifest covers ONLY what happens once Marketing's own Stage
 * 1/2 (handleMarketingIntake below, relocated from executionEngine.ts)
 * has already resolved which Hat owns the work -- the per-Hat execution
 * step (decide to draft/route/name a prerequisite/clarify), not Hat resolution itself.
 * Every call site (executionEngine.ts's handleHandoffPickup, and this
 * file's handleMarketingIntake success path, handleMarketingFeedback,
 * handleMarketingClarification) is now routed through this manifest's
 * entryHandler -- dispatchMarketingHat (exported below) where those call
 * sites used to call the internal runMarketingHat function directly --
 * making it the genuine runtime execution point rather than
 * a decorative parallel structure. The actual decision logic below is
 * relocated from executionEngine.ts UNCHANGED, byte-for-byte -- this
 * migration makes zero behavioral changes to draft/route/clarify
 * decisions, the paid-media spend gate, or the routing allow-list checks.
 *
 * Each of the 5 Hats declares exactly one action, handle_request
 * ("write", requiresApproval: true) -- there is no existing declared
 * multi-verb action list to reuse (unlike BD/Sales), since Marketing's
 * real behavior is a single free-form AI decision (draft | route |
 * clarify) per invocation, not a Stage-2-classified choice among several
 * Unit-declared verbs. Declaring one action here is documentation of that
 * shape: on the compatibility path Stage 2 action classification never
 * decides anything -- dispatchMarketingHat calls straight into
 * entryHandler, bypassing dispatchAction/resolveUnitRequest, and
 * dispatchCowork's Marketing branch keeps Marketing's own Stage 1 out of
 * resolveUnitRequest entirely. On the generic paths that do reach this
 * manifest (Chat's tryResolveUnitAction), Stage 1 runs through
 * interpretHat and Stage 2 through classifyAction, while handle_request
 * still resolves structurally from the Work's origin in Cowork's
 * resolveUnitRequest.
 *
 * intakeClassificationTaskId/actionClassificationTaskId reuse the existing,
 * already-classified marketing.intake_classification/hat_action_decision
 * SemanticTaskIds (business_sensitive, TOKEN_SAFE_RUNTIME) -- required by
 * UnitManifest's shape. Marketing's own Stage 1/2 (handleMarketingIntake
 * above) calls classifyCandidateHats with these same taskIds directly on
 * the Cowork compatibility path; the generic path reads them from this
 * manifest too, when it runs Stage 1 itself (interpretHat) and, in Chat
 * mode, Stage 2 (classifyAction).
 */
type MarketingAction = "handle_request";

interface HatActionDecision {
  action: "draft" | "route" | "clarify" | "prerequisite";
  draft?: string;
  target_hat?: string;
  /** Set with `action: "prerequisite"`: the Hat that owns the missing prerequisite. */
  prerequisite_hat?: string;
  reason?: string;
  involves_spend?: boolean;
  suggestedAnswers?: string[];
  /**
   * Set with `action: "draft"`: the usual next step, chosen only from this
   * Hat's `handsOverTo` notes. Offered to Martin after he approves the draft;
   * never automatic.
   */
  next_step?: { to_hat?: string; for_what?: string };
}

/**
 * The shape of a problem brief (Martin's decision, 2026-11-13). When Martin
 * asks a Marketing Hat to find what businesses struggle with -- a problem to
 * build a strategy around -- and the step has web research attached, the
 * draft follows these seven parts instead of a free paragraph. Never names a
 * company: the subject is a TYPE of business, not a prospect (that is Lead
 * Generation's work).
 */
export const MARKETING_PROBLEM_BRIEF_FORMAT = [
  "=== PROBLEM BRIEF FORMAT (applies only when the task asks what businesses need, struggle with, or what problem to build a strategy around, AND a WEB RESEARCH block is present) ===",
  "Write the draft as a problem brief with exactly these parts, each on its own line headed in plain text exactly as below (no #, * or other markup):",
  "1. The problem -- one sentence naming a communication, positioning, brand or visual-identity problem that ENIG's services (see the Consultancy Profile) can solve. Not a general business problem such as finance, taxes or skills.",
  "2. Evidence -- two or three findings from the WEB RESEARCH block that support it, each followed by its source link exactly as given there. Never invent a finding or a source.",
  "3. Who has it most -- the TYPE of business where the problem hurts most (sector, size, stage). Never name a company.",
  "4. Why it matters to them -- what the problem costs them (lost deals, price pressure, low trust, looking unprofessional).",
  "5. Where ENIG fits -- the ENIG service from the Consultancy Profile that addresses it.",
  "6. What's still unknown -- what the research could not establish; never fill it in.",
  "7. Recommendation -- the one problem to build the strategy around, and why.",
  "Evidence must show the problem itself -- businesses having it -- not only facts about their customers or market. If no finding shows the problem, say plainly in part 2: \"The research did not directly show this problem\", and treat part 1 as a hypothesis to test.",
  "If the findings do not support a communication or brand problem, say so in part 1 and in part 6 instead of stretching them.",
  "Part 7 must give the reason for choosing this problem, not repeat part 1.",
  // 2026-11-13: with no research attached, the Hat asked Martin to "supply a
  // WEB RESEARCH block" -- internal mechanics he cannot act on.
  "If NO WEB RESEARCH block is present, ignore this format: never ask for research, a research block or data, and never mention this format. Write your normal draft from what you know, and say in one line that no current web research was available for it.",
].join("\n");

/**
 * How the Hat picks draft, route, prerequisite or clarify (execution
 * mechanics). It points at the Universal Role Contract's rules by name
 * rather than restating them -- the rules themselves are read live from
 * Notion. Before 2026-11-17 the order put "draft" first and allowed a
 * question only when the Hat "cannot proceed", so "Plan a campaign to get
 * more clients" drew a generic draft with no questions and no use of the
 * research (Martin's live test).
 *
 * Martin, 2026-11-18: a Hat must do its own part of what was asked, never
 * hand the whole job on because a later step belongs to another Hat, and
 * never treat a service named in the Consultancy Profile as work to deliver.
 * The usual next step is offered after approval, not taken by the Hat.
 */
export const MARKETING_DECISION_FORMAT = [
  "Decide in this order:",
  '1. If this request is WHOLLY another Hat\'s work -- not this Hat\'s own part plus a later step -- return {"action":"route","target_hat":"<name from the Hats this Hat usually hands over to>","reason":"..."}. Never do the other Hat\'s work yourself, and never hand on the whole request just because a later step belongs to another Hat: do this Hat\'s own part now and offer the later step after Martin approves.',
  '2. If the request needs something another Hat owns that does not exist yet, return {"action":"prerequisite","prerequisite_hat":"<that Hat>","reason":"<what is missing and why this Hat needs it>"}. The runtime then asks Martin whether to do that first, carry on with stated assumptions, or hand the whole request over -- never decide for him.',
  '3. Otherwise, before drafting, apply the Universal Role Contract\'s understand_before_producing rule above to this task. If it calls for a question whose answer is not already in the task text, or you cannot determine ownership, return {"action":"clarify","reason":"<one short, specific question>","suggestedAnswers":["<answer 1>","<answer 2>","<answer 3>"]} -- one question only, with two to four short, concrete likely answers Martin can tap (he may always type a different answer instead). Answers he has already given appear in the task text as "Q: ... A: ..." lines AND in the QUESTIONS MARTIN HAS ALREADY ANSWERED block: never ask again what they answer, and never ask a question whose answer they already cover. If the task text says Martin said that\'s enough questions, do not ask: draft, stating each remaining assumption plainly.',
  '4. Otherwise return {"action":"draft","draft":"...", "involves_spend": true|false, "next_step":{"to_hat":"<one of the Hats this Hat usually hands over to>","for_what":"<the next part>"}}, following the contract\'s decide_dont_list and evidence_over_generalities rules. Set next_step only when this Hat\'s output is what a later Hat usually needs; omit it when this Hat\'s output is the end of what Martin asked for. The next step is only suggested to Martin after he approves -- never do it yourself. When a WEB RESEARCH block is present, rest claims about markets, buyers or what works on its findings, each with its source link exactly as given; if none of the findings is relevant to the task, say so plainly in one line rather than presenting general advice as established. Set involves_spend true only if this Hat is Digital Marketer and the action involves paid advertising or committing spend -- spend always requires explicit human approval regardless of whether it is tactical or strategic.',
  "The Consultancy Profile describes what ENIG sells. A request to market ENIG promotes those services; it does not ask you to deliver them. Never treat a service named in the Consultancy Profile (for example brand strategy or visual identity) as work you must do now, and never confuse marketing those services with producing them.",
  "Never guess past missing information or invent authority you don't have.",
  // Martin, 2026-11-18: a draft claimed "We helped a Ghanaian fintech double
  // its inbound leads" -- a client result that exists nowhere. The rule is the
  // contract's evidence rule; this states how it applies to a draft.
  "Never invent evidence (the contract's evidence rule): no client results, case studies, testimonials, quotes, statistics, rates or market figures that are not in the task, the records, the Consultancy Profile or a cited WEB RESEARCH finding. Where an example would help, write a clearly marked placeholder such as [add a real client result] instead. A target Martin can change (e.g. a number of calls to aim for) may be proposed only when labelled as a proposed target.",
  // Martin, 2026-11-18: the draft must be BUILT FROM what Martin has actually
  // answered. Every line of the QUESTIONS MARTIN HAS ALREADY ANSWERED block is
  // a settled input to this draft -- use it, and say plainly what still has to
  // be assumed because he has not answered.
  "Build the draft from the QUESTIONS MARTIN HAS ALREADY ANSWERED block. Every answer there is a settled input: work it in, and never re-ask it or act as though it were still open.",
  "Never recommend anything that assumes what Martin does not have. That means no past clients, no testimonials, no case studies, no references to work ENIG has done for anyone, and no 'social proof' of any kind unless the task, the records or a cited WEB RESEARCH finding supplies it -- if he has no clients yet, the draft may not suggest leaning on testimonials from past clients. It also means no sum of money, no channel and no period of time he has ruled out or never given: if he said no paid ads, the draft does not recommend paid ads, and a channel he has not mentioned is proposed only as a labelled option, never as the plan.",
  "Where the draft needs a number, a channel or a period of time Martin has not supplied, propose it explicitly as a proposed target or option and say it is his to change -- never present an unmarked guess as settled.",
  "Refer to Martin by name, never as \"the operator\" or \"the user\".",
].join("\n");

/**
 * Added to the Hat's deciding pass only (Martin, 2026-11-18): that pass decides
 * whether to draft, route, name a prerequisite or ask, without web research;
 * the draft itself is written by the next pass, which has the research.
 */
export const MARKETING_DECIDE_ONLY_NOTE =
  'THIS PASS ONLY DECIDES. No web research has been run yet. If you would draft, reply {"action":"draft","draft":""} with an empty draft and nothing else -- the draft is written in the next pass, with research. Route, name a prerequisite or clarify exactly as described above.';

export function buildHatPromptParts(hat: MarketingHatDefinition, universalRoleContract: string): Pick<GeneratePromptParts, "persona" | "behavior" | "skillContent" | "context"> {
  return {
    persona: `You are executing the ${hat.name} Hat for ENIG's Marketing specialization (within the Sales, Marketing & Business Development Unit), retrieved from ENIG's canonical governance. The Universal Role Contract is authoritative for ambiguity handling, authority, and stop conditions — follow it exactly.`,
    behavior: ["=== UNIVERSAL ROLE CONTRACT (inherited by every Hat) ===", universalRoleContract].join("\n\n"),
    skillContent: [
      `=== HAT DEFINITION: ${hat.name} ===`,
      `Purpose: ${hat.purpose}`,
      `Owns:\n${hat.owns.map((o) => `- ${o}`).join("\n")}`,
      `Does NOT own (route/escalate instead of doing this work yourself):\n${hat.doesNotOwn.map((o) => `- ${o}`).join("\n")}`,
      `Usually hands over to (the usual next step, not a required process -- do your own part first, and offer the next step only after Martin approves):\n${hat.handsOverTo.length ? hat.handsOverTo.map((h) => `- ${h.toHat} -- to ${h.forWhat}`).join("\n") : "none -- if this isn't yours, ask for clarification instead."}`,
    ].join("\n\n"),
    context: [
      "=== RESPONSE FORMAT (execution mechanics — not part of the governance above) ===",
      MARKETING_PROBLEM_BRIEF_FORMAT,
      MARKETING_DECISION_FORMAT,
    ].join("\n\n"),
  };
}

/**
 * Validates a draft's proposed `next_step` against the Hat's own
 * `handsOverTo` notes. The target must be one of them; `for_what` falls back
 * to the note's own wording so the suggestion always reads as the Hat
 * definition describes it. Returns undefined when the model proposed nothing
 * usable — the draft is still delivered, with no next-step offer.
 */
function normalizeNextStep(
  hat: MarketingHatDefinition,
  raw: HatActionDecision["next_step"],
): { toHat: MarketingHatName; forWhat: string } | undefined {
  const toHat = raw?.to_hat as MarketingHatName | undefined;
  if (!toHat || !isMarketingHat(toHat)) return undefined;
  const note = hat.handsOverTo.find((h) => h.toHat === toHat);
  if (!note) return undefined;
  const forWhat = typeof raw?.for_what === "string" && raw.for_what.trim() ? raw.for_what.trim() : note.forWhat;
  return { toHat, forWhat };
}

/**
 * IA-6 empty-output guard: usable output is a non-empty string after
 * trimming. `HatActionDecision.draft` is typed as an optional string, but
 * the value actually arrives from the model's JSON -- missing, non-string,
 * empty and whitespace-only values all reach this code in production, and
 * an empty string used to be stored and presented for approval as if it
 * were content.
 */
function isUsableOutput(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** The one message Martin gets whenever usable content could not be produced -- generation safeguard and approval-callback revalidation alike. */
const EMPTY_OUTPUT_MESSAGE =
  "⛔ I couldn't produce usable content, so nothing can be approved. No approval was recorded. Please ask me to try again.";

/**
 * The single blocked path for unusable Marketing output (IA-6). Clears the
 * stale draft / pending-approval / next-step state that could expose an
 * older result, holds the Work on the `_blocked` stage convention with
 * `awaiting` and `pendingActionSummary` cleared, finishes the live status
 * with a failed outcome, records a metadata-only Activity Log Blocker
 * (never a Complete outcome), and tells Martin. No approval controls are
 * created and no automatic retry runs -- the existing second drafting call
 * is already the drafting attempt.
 */
async function blockOnEmptyOutput(env: Env, state: WorkState, rationale: string): Promise<void> {
  const marketing = marketingOf(state);
  marketing.draft = undefined;
  marketing.pendingPaidMediaAction = undefined;
  marketing.pendingNextStep = undefined;
  state.pendingActionSummary = undefined;
  state.awaiting = undefined;
  state.stage = "marketing_blocked";
  await finishWorkStatus(env, state, "⛔ I couldn't produce usable content -- nothing can be approved.", "failed");
  await logActivity(env, {
    entry: `Marketing (${state.hat}) blocked — unusable output`,
    type: "Blocker",
    area: "Marketing",
    decisionRationale: rationale,
    outcome: "Blocked",
  });
  await sendWorkspaceHatMessage(env, state, EMPTY_OUTPUT_MESSAGE);
}

/**
 * Shared per-Hat execution, used by every one of the five Marketing Hats
 * -- relocated unchanged from executionEngine.ts's former runMarketingHat.
 * Loads only the current Hat's own full definition (never the other
 * four's) plus the Universal Role Contract. Asks the model to decide:
 * draft an output within this Hat's own ownership, propose a transition
 * to another Hat, name a missing prerequisite, or stop and ask for
 * clarification. None of these is itself authorization — each branch still
 * requires Martin's explicit approval before anything is treated as done.
 */
async function runMarketingHat(env: Env, state: WorkState): Promise<WorkState> {
  const hatName = state.hat as MarketingHatName;
  const hat = MARKETING_HAT_REGISTRY[hatName];

  await startWorkStatus(env, state, hatName, workStatusHeader(hatName, state, "task"), "Loading the Universal Role Contract from Notion");
  const universalRoleContract = await getGovernance(env, UNIVERSAL_ROLE_CONTRACT_PAGE_ID, "Universal Role Contract");
  if (!universalRoleContract) {
    console.error(`Marketing (${hatName}) blocked — Universal Role Contract retrieval failed for work ${state.workId}`);
    await finishWorkStatus(env, state, "⛔ Couldn't load the governance -- see below.", "failed");
    await logActivity(env, {
      entry: `Marketing task blocked — governance retrieval failed: ${hatName}`,
      type: "Blocker",
      area: "Marketing",
      decisionRationale: "Could not retrieve the Universal Role Contract from Notion. Refusing to execute without it.",
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(env, state, `Couldn't process this task — couldn't retrieve canonical governance from Notion. Please try again once resolved.`);
    return state;
  }

  await advanceWorkStatus(env, state, `Deciding within ${hatName}'s ownership: draft, route to another Hat, or ask for clarification`);
  // Decide first, research after (Martin, 2026-11-18): while the Hat may still
  // ask Martin a question, no web search runs -- every answer used to re-run
  // this step with a fresh round of searches that the next question threw
  // away. This deciding pass runs without web research and only says draft,
  // route or clarify; only when it would draft does the drafting pass run,
  // with research (and any deep-research proposal). Same task, same data.
  const promptParts = buildHatPromptParts(hat, universalRoleContract);
  const situation = [state.marketing?.taskText ?? "", qaPairsBlock(state)].filter(Boolean).join("\n\n");
  let decision = await withWorkspaceTypingIndicator(env, () =>
    generate<HatActionDecision>(env, {
      taskId: "marketing.hat_action_decision",
      mode: "json",
      noWebResearch: true,
      parts: { ...promptParts, context: [promptParts.context, MARKETING_DECIDE_ONLY_NOTE].filter(Boolean).join("\n\n"), situation },
    }),
  );
  if (decision?.action === "draft") {
    decision = await withWorkspaceTypingIndicator(env, () =>
      generate<HatActionDecision>(env, {
        taskId: "marketing.hat_action_decision",
        mode: "json",
        parts: { ...promptParts, situation },
      }),
    );
  }

  if (!decision) {
    console.error(`Marketing (${hatName}) action decision failed for work ${state.workId}`);
    await finishWorkStatus(env, state, "⛔ No usable decision came back -- see below.", "failed");
    await logActivity(env, {
      entry: `Marketing task blocked — action decision failed: ${hatName}`,
      type: "Blocker",
      area: "Marketing",
      decisionRationale: "Could not determine how to proceed. Refusing to guess.",
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(env, state, `Couldn't determine how to handle this. Please try again or rephrase.`);
    return state;
  }

  // Option B (Martin, 15 Nov 2026): a draft is the finished result of the
  // analysis. If this step's web research paused because providers were
  // busy, hold the draft: the research resumes on the Work's alarm, and
  // "Continue to draft" re-runs this step with the completed findings.
  // Likewise (Martin, 16 Nov 2026) when this step proposed deep research:
  // the draft is held while Martin approves or skips the Hat's brief, and
  // continues with the findings once the approved research completes.
  const held = researchHeldInRun();
  if (held) {
    state.stage = "awaiting_research";
    state.awaiting = undefined;
    await finishWorkStatus(env, state, held === "paused" ? "⏸ Research paused -- the draft is held until it is complete." : "⏸ Deep research proposed -- the draft is held for your approval of the brief below.", "succeeded");
    return state;
  }

  if (decision.action === "clarify") {
    // Once Martin has said "that's enough", the Hat must not ask another
    // question. If it still does, stop and tell him it couldn't draft --
    // it can never loop forever asking the same kind of question.
    if (state.marketing?.enoughSaid) {
      marketingOf(state).pendingClarification = undefined;
      state.pendingActionSummary = undefined;
      // Close the live status (it would otherwise stay on ⏳) and wait for
      // Martin's note: a typed note is a redo (handleMarketingFeedback),
      // which resets the question count and enoughSaid.
      state.awaiting = "marketing_feedback";
      await finishWorkStatus(env, state, "⛔ Couldn't draft -- more information is still needed. See below.", "failed");
      await sendWorkspaceHatMessage(env, state, "I couldn't draft this — I still need more information, but you said that's enough questions, so I won't keep asking. Type a note with what's missing and I'll redo it.");
      return state;
    }

    const question = decision.reason ?? "I need more information before I can proceed.";
    const suggested = (decision.suggestedAnswers ?? [])
      .filter((answer): answer is string => typeof answer === "string" && answer.trim().length > 0)
      .slice(0, 4);
    const count = state.marketing?.clarificationCount ?? 0;

    // One question at a time, with suggested answers to tap, plus a typed
    // answer always accepted instead (write_in_allowed). From the sixth
    // question on there is also a "That's enough" button Martin can tap to
    // stop questioning and have the Hat draft with what it has.
    marketingOf(state).pendingClarification = { question, suggestedAnswers: suggested, questionCount: count + 1 };
    marketingOf(state).clarificationCount = count + 1;
    state.stage = "marketing_ambiguous";
    state.awaiting = "marketing_clarification";
    await finishWorkStatus(env, state, "⏸ Needs clarification -- the question is below.", "succeeded");
    await logActivity(env, {
      entry: `${hatName} needs clarification`,
      type: "Blocker",
      area: "Marketing",
      decisionRationale: decision.reason ?? "Insufficient information to proceed.",
      outcome: "Blocked",
    });
    // Every button carries its question's number, so a button left on an
    // earlier question can never answer a newer one.
    const clarifyData = (choice: string | number) => `${MARKET_CLARIFY_CALLBACK}:${state.workId}:${count + 1}.${choice}`;
    const answerButtons: InlineButton[][] = [];
    suggested.forEach((answer, i) => answerButtons.push([{ text: answer, callback_data: clarifyData(i) }]));
    answerButtons.push([{ text: "✏️ Type my own answer", callback_data: clarifyData("type") }]);
    if (count + 1 >= 6) {
      answerButtons.push([{ text: "✋ That's enough", callback_data: clarifyData("enough") }]);
    }
    const enoughLine = count + 1 >= 6 ? ' Tap "✋ That\'s enough" to stop questioning and have me draft with what I have.' : '';
    const firstMessage = `${question}\n\nThe buttons are below — tap a suggested answer, tap "✏️ Type my own answer" to type one, or type your answer directly below.${enoughLine}`;
    await sendWorkspaceHatMessage(env, state, firstMessage, answerButtons);
    state.pendingActionSummary = {
      label: `Clarification: ${state.hat}`,
      message: firstMessage,
      buttons: answerButtons,
      createdAt: new Date().toISOString(),
    };
    return state;
  }

  if (decision.action === "prerequisite") {
    const prerequisiteHat = decision.prerequisite_hat as MarketingHatName | undefined;
    if (!prerequisiteHat || !isMarketingHat(prerequisiteHat)) {
      // The model named a prerequisite Hat that does not exist -- never
      // invent one. Fail closed to a clarification rather than guessing.
      console.error(`Marketing (${hatName}) named an invalid prerequisite Hat: ${decision.prerequisite_hat}`);
      await finishWorkStatus(env, state, "⛔ The missing prerequisite isn't one of ENIG's Marketing Hats -- see below.", "failed");
      await logActivity(env, {
        entry: `${hatName} named an invalid prerequisite Hat`,
        type: "Blocker",
        area: "Marketing",
        decisionRationale: `Prerequisite Hat "${decision.prerequisite_hat}" is not a registered Marketing Hat. Refusing to guess.`,
        outcome: "Blocked",
      });
      await sendWorkspaceHatMessage(env, state, `Couldn't determine what's needed first — please clarify what's missing.`);
      state.stage = "marketing_ambiguous";
      state.awaiting = "marketing_clarification";
      return state;
    }

    const reason = decision.reason ?? "This needs something another Hat owns that doesn't exist yet.";
    marketingOf(state).pendingPrerequisite = { hat: prerequisiteHat, reason };
    state.stage = "marketing_ambiguous";
    state.awaiting = "marketing_clarification";
    await finishWorkStatus(env, state, `⏸ Needs ${prerequisiteHat} first -- choose below.`, "succeeded");
    await logActivity(env, {
      entry: `${hatName} needs a prerequisite from ${prerequisiteHat}`,
      type: "Blocker",
      area: "Marketing",
      decisionRationale: reason,
      outcome: "Blocked",
    });
    const message = `This needs *${prerequisiteHat}* first — ${reason}\n\nDo you want to do that first, carry on with stated assumptions, or hand the whole request over?`;
    const buttons: InlineButton[][] = [
      [{ text: `✅ Do ${prerequisiteHat} first`, callback_data: `${MARKET_PREREQUISITE_CALLBACK}:${state.workId}:first` }],
      [{ text: "➡️ Carry on with stated assumptions", callback_data: `${MARKET_PREREQUISITE_CALLBACK}:${state.workId}:assume` }],
      [{ text: "🔁 Hand it over", callback_data: `${MARKET_PREREQUISITE_CALLBACK}:${state.workId}:handover` }],
    ];
    await sendWorkspaceHatMessage(env, state, message, buttons);
    state.pendingActionSummary = {
      label: `Prerequisite: ${prerequisiteHat}`,
      message,
      buttons,
      createdAt: new Date().toISOString(),
    };
    return state;
  }

  if (decision.action === "route") {
    const target = decision.target_hat as MarketingHatName | undefined;
    const authorized = hat.handsOverTo.map((h) => h.toHat);
    if (!target || !isMarketingHat(target) || !authorized.includes(target)) {
      // The model proposed a transition outside this Hat's authorized
      // routing list (or an invalid/hallucinated target) — code-level
      // gate: never trust it, fail closed rather than route anywhere.
      console.error(`Marketing (${hatName}) proposed an unauthorized transition target: ${decision.target_hat}`);
      await finishWorkStatus(env, state, "⛔ The proposed next Hat isn't one this Hat may route to -- see below.", "failed");
      await logActivity(env, {
        entry: `${hatName} proposed an unauthorized routing target`,
        type: "Blocker",
        area: "Marketing",
        decisionRationale: `Proposed target "${decision.target_hat}" is not in ${hatName}'s authorized routing list. Refusing to route.`,
        outcome: "Blocked",
      });
      await sendWorkspaceHatMessage(env, state, `Couldn't determine a valid next step for this — please clarify what's needed.`);
      state.stage = "marketing_ambiguous";
      state.awaiting = "marketing_clarification";
      return state;
    }

    marketingOf(state).pendingTransition = { toHat: target, reason: decision.reason ?? "" };
    await finishWorkStatus(env, state, `✅ Proposed handing this to ${target} -- confirm below.`, "succeeded");
    await logActivity(env, {
      entry: `${hatName} proposed routing to ${target}`,
      type: "Decision",
      area: "Marketing",
      decisionRationale: decision.reason ?? "",
      outcome: "Blocked",
    });
    const verb = target === "Marketing Strategist" ? "escalate to" : "route to";
    const transitionMessage = `This needs to ${verb} *${target}* — ${decision.reason ?? "outside this Hat's ownership."}\n\nConfirm the transition?`;
    const transitionButtons = [
      [
        { text: "✅ Confirm", callback_data: `markettransition:${state.workId}:approve` },
        { text: "🔁 Redo", callback_data: `markettransition:${state.workId}:redo` },
      ],
    ];
    await sendWorkspaceHatMessage(env, state, transitionMessage, transitionButtons);
    state.pendingActionSummary = {
      label: `Route to ${target}`,
      message: transitionMessage,
      buttons: transitionButtons,
      createdAt: new Date().toISOString(),
    };
    state.stage = "awaiting_marketing_transition";
    state.awaiting = undefined;
    return state;
  }

  // action === "draft"
  // IA-6: this branch is only ever reached from the SECOND, actual
  // drafting call -- the decide-only pass intentionally returns
  // `action: "draft"` with no content to trigger it, and that first-pass
  // sentinel is never validated or rejected here. Validate the final
  // result BEFORE storing the draft, normalizing its next step, or
  // creating any approval control.
  if (!isUsableOutput(decision.draft)) {
    const cause =
      decision.draft === undefined || decision.draft === null
        ? "no draft content"
        : typeof decision.draft === "string"
          ? "a blank draft (whitespace only)"
          : `a non-string draft (typeof ${typeof decision.draft})`;
    await blockOnEmptyOutput(env, state, `The drafting pass returned ${cause}. Refusing to present unusable content for approval.`);
    return state;
  }
  const isPaidMedia = hatName === "Digital Marketer" && decision.involves_spend === true;
  marketingOf(state).draft = decision.draft;
  // The usual next step is only offered after Martin approves the draft (or,
  // for Digital Marketer, approves the spend). The model chooses it from this
  // Hat's own `handsOverTo` notes; normalizeNextStep rejects any other target.
  marketingOf(state).pendingNextStep = normalizeNextStep(hat, decision.next_step);

  await finishWorkStatus(
    env,
    state,
    isPaidMedia ? "✅ Paid-media draft ready below -- it needs your spend approval." : "✅ Draft ready below -- awaiting your approval.",
    "succeeded",
  );
  if (isPaidMedia) {
    marketingOf(state).pendingPaidMediaAction = { description: decision.draft ?? "" };
    const paidMediaMessage = `*Paid media action*\n\n${decision.draft}\n\nThis involves spend and requires your explicit approval before anything runs. Approve this budget/spend?`;
    const paidMediaButtons = [
      [
        { text: "✅ Approve spend", callback_data: `marketpaid:${state.workId}:approve` },
        { text: "🔁 Redo", callback_data: `marketpaid:${state.workId}:redo` },
      ],
    ];
    await sendWorkspaceHatMessage(env, state, paidMediaMessage, paidMediaButtons);
    state.pendingActionSummary = {
      label: `Paid media spend: ${state.hat}`,
      message: paidMediaMessage,
      buttons: paidMediaButtons,
      createdAt: new Date().toISOString(),
    };
    state.stage = "awaiting_paid_media_approval";
    state.awaiting = undefined;
    return state;
  }

  const draftMessage = `${decision.draft}\n\nApprove this?`;
  const draftButtons = [
    [
      { text: "✅ Approve", callback_data: `marketdraft:${state.workId}:approve` },
      { text: "🔁 Redo", callback_data: `marketdraft:${state.workId}:redo` },
    ],
    approveAndSaveRow(`marketdraft:${state.workId}:approve`),
  ];
  await sendWorkspaceHatMessage(env, state, draftMessage, draftButtons);
  state.pendingActionSummary = {
    label: `Marketing draft: ${state.hat}`,
    message: draftMessage,
    buttons: draftButtons,
    createdAt: new Date().toISOString(),
  };
  state.stage = "awaiting_marketing_draft_approval";
  state.awaiting = undefined;
  return state;
}

/**
 * Entry point for a new Marketing work item, analogous to
 * sales.handleIncomingEnquiry. Uses a two-stage deterministic routing model:
 * - Stage 1 identifies genuinely plausible candidate Hats and whether establishing is needed.
 * - Stage 2 evaluates specific registered sequential relationships between candidates deterministically.
 */
/**
 * Starts the Marketing Hat Martin confirmed on ENIG's offer (Martin,
 * 2026-11-17): the Hat was matched once, on its declared responsibilities,
 * and he confirmed it, so the intake's own Stage 1/2 match does not run
 * again. The Hat's own step still proposes a transition (Martin approves it)
 * if the work turns out not to be its own. Anything but a registered Marketing
 * Hat falls back to the normal intake -- never a guessed dispatch.
 */
export async function startConfirmedMarketingHat(env: Env, state: WorkState, text: string): Promise<WorkState> {
  if (!isMarketingHat(state.hat)) return handleMarketingIntake(env, state, text);
  marketingOf(state).taskText = text;
  await logActivity(env, {
    entry: `Marketing task started by ${state.hat} (confirmed by Martin)`,
    type: "Activity",
    area: "Marketing",
    activity: text,
    decisionRationale: "Matched on declared responsibilities by ENIG and confirmed by Martin; not re-matched by the Marketing intake.",
    outcome: "Active",
  });
  return dispatchMarketingHat(env, state);
}

export async function handleMarketingIntake(env: Env, state: WorkState, text: string): Promise<WorkState> {
  marketingOf(state).taskText = text;

  // Stage 1: LLM identifies candidate Hats and establishing context
  const stage1 = await classifyCandidateHats<MarketingHatName>(
    env,
    {
      taskId: "marketing.intake_classification",
      introLine: "You route incoming Marketing-specialization tasks for ENIG, within the Sales, Marketing & Business Development Unit.",
      hatSummaryList: marketingHatSummaryList(),
      light: true,
    },
    text,
  );

  if (!stage1 || !stage1.candidates) {
    const reasonCode = selectMarketingAmbiguityReasonCode(null);
    console.error(`Marketing Stage 1 classification failed for work ${state.workId}`);
    await logActivity(env, {
      entry: `Marketing intake blocked [${reasonCode}] — classification failed`,
      type: "Blocker",
      area: "Marketing",
      decisionRationale: `Could not classify Marketing candidates for this request. Refusing to guess. Reason code: ${reasonCode}`,
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(env, state, "Couldn't determine which Marketing Hat this belongs to — classification failed. Please resend or rephrase.");
    return state;
  }

  const validCandidates = stage1.candidates.filter(isMarketingHat);

  // Stage 2: Deterministic, request-text-free evaluation of registered sequential relationships
  const stage2 = resolveMarketingCandidateRelationships(validCandidates, stage1.establishing);

  if (!stage2.resolved || !stage2.hat) {
    const reasonCode = selectMarketingAmbiguityReasonCode(stage2);
    const reasonText = stage2.reason ?? stage1.reason ?? "Request could plausibly belong to more than one Marketing Hat.";
    await logActivity(env, {
      entry: `Marketing intake ambiguous [${reasonCode}]`,
      type: "Blocker",
      area: "Marketing",
      decisionRationale: `${reasonText} (Reason code: ${reasonCode})`,
      outcome: "Blocked",
    });
    await sendWorkspaceHatMessage(env, state, `I'm not sure which Marketing Hat this belongs to — ${reasonText}. Can you clarify what's needed?`);
    state.stage = "marketing_ambiguous";
    state.awaiting = "marketing_clarification";
    return state;
  }

  state.hat = stage2.hat;
  await logActivity(env, {
    entry: `Marketing task routed to ${stage2.hat}${stage2.relationshipId ? ` via relationship ${stage2.relationshipId}` : ""}`,
    type: "Activity",
    area: "Marketing",
    activity: text,
    outcome: "Active",
  });

  return dispatchMarketingHat(env, state);
}

/** Redo loop: append Martin's reasoning to the task text and re-run the current Hat's decision from scratch. */
export async function handleMarketingFeedback(env: Env, state: WorkState, text: string): Promise<WorkState> {
  marketingOf(state).taskText = `${state.marketing?.taskText ?? ""}\n\nMartin's feedback: ${text}`;
  marketingOf(state).clarificationCount = 0;
  marketingOf(state).enoughSaid = undefined;
  marketingOf(state).pendingClarification = undefined;
  marketingOf(state).pendingPrerequisite = undefined;
  marketingOf(state).pendingNextStep = undefined;
  // A redo starts the questions over: the old Q/A pairs were inputs to the
  // draft Martin rejected, and re-asking them on the redo would be noise.
  marketingOf(state).qaPairs = undefined;
  return dispatchMarketingHat(env, state);
}

/** Clarification loop: re-runs intake classification if no Hat is assigned yet, otherwise re-runs the current Hat. */
export async function handleMarketingClarification(env: Env, state: WorkState, text: string): Promise<WorkState> {
  // A typed reply to the missing-prerequisite question is treated as a
  // choice, exactly like tapping one of its buttons. "First" and "hand it
  // over" route to the Hat that owns the missing prerequisite; anything else
  // carries on with stated assumptions, keeping the typed text as detail.
  if (state.marketing?.pendingPrerequisite) {
    const choice = text.trim().toLowerCase();
    if (/hand|over|take\s+it|route/.test(choice)) return handlePrerequisiteChoice(env, state, "handover");
    if (/first|do\s+it|produce|prereq/.test(choice)) return handlePrerequisiteChoice(env, state, "first");
    marketingOf(state).pendingPrerequisite = undefined;
    marketingOf(state).taskText = `${state.marketing?.taskText ?? ""}\n\nAdditional detail: ${text}\n\nMartin chose to carry on with stated assumptions. State each assumption plainly.`;
    return dispatchMarketingHat(env, state);
  }
  const trimmed = text.trim().toLowerCase().replace(/[.!\s]+$/, "").replace(/[’']/g, "");
  if (/^(?:thats\s+)?enough$/.test(trimmed) && state.marketing?.pendingClarification) {
    marketingOf(state).enoughSaid = true;
    marketingOf(state).taskText = `${state.marketing?.taskText ?? ""}\n\nMartin said that's enough questions. Draft with what you have and state your assumptions plainly.`;
    marketingOf(state).pendingClarification = undefined;
    state.pendingActionSummary = undefined;
    return dispatchMarketingHat(env, state);
  }
  // A typed reply to a pending clarifying question is the answer to THAT
  // question: record it with the question, exactly like a tapped answer.
  if (state.marketing?.pendingClarification) {
    const question = state.marketing.pendingClarification.question;
    recordQaPair(state, question, text);
    marketingOf(state).pendingClarification = undefined;
    marketingOf(state).taskText = `${state.marketing?.taskText ?? ""}\n\nQ: ${question}\nA: ${text}`;
    if (isMarketingHat(state.hat)) return dispatchMarketingHat(env, state);
    return handleMarketingIntake(env, state, `${state.marketing?.taskText ?? ""}\n\nQ: ${question}\nA: ${text}`);
  }
  const augmented = `${state.marketing?.taskText ?? ""}\n\nAdditional detail: ${text}`;
  if (isMarketingHat(state.hat)) {
    marketingOf(state).taskText = augmented;
    return dispatchMarketingHat(env, state);
  }
  return handleMarketingIntake(env, state, augmented);
}

/**
 * Martin's tap on a suggested answer to a Hat's clarifying question -- one
 * question at a time. A tapped answer and a typed answer are treated the
 * same: appended to the task text, and the Hat re-runs. Stale or already-
 * answered buttons are safe no-ops.
 * value: "<question number>.<choice>", where choice is a suggested-answer
 * index, "type" (Martin wants to type his own) or "enough" (Martin said
 * that's enough questions -- draft with what we have, stating assumptions
 * plainly). A button from an earlier question (a different number) is
 * refused, so it can never answer a newer question.
 */
export async function handleClarifyAnswer(env: Env, state: WorkState, _approved: boolean, rawValue?: string): Promise<WorkState> {
  const pending = state.marketing?.pendingClarification;
  if (!pending) {
    await sendWorkspaceHatMessage(env, state, "This question has already been answered -- nothing to do.");
    return state;
  }
  const dot = rawValue?.indexOf(".") ?? -1;
  if (!rawValue || dot < 0 || Number(rawValue.slice(0, dot)) !== pending.questionCount) {
    await sendWorkspaceHatMessage(env, state, "That button belongs to an earlier question -- nothing was recorded.");
    return state;
  }
  const value = rawValue.slice(dot + 1);
  state.pendingActionSummary = undefined;
  if (value === "enough") {
    marketingOf(state).enoughSaid = true;
    marketingOf(state).pendingClarification = undefined;
    marketingOf(state).taskText = `${state.marketing?.taskText ?? ""}\n\nMartin said that's enough questions. Draft with what you have and state your assumptions plainly.`;
    return dispatchMarketingHat(env, state);
  }
  if (value === "type") {
    // Ask Martin to type his answer. We stay in marketing_clarification so
    // his typed text is accepted as the answer; old buttons are cleared but
    // the pending question is kept.
    await sendWorkspaceHatMessage(env, state, `Type your answer below:\n${pending.question}`);
    state.pendingActionSummary = {
      label: `Clarification: ${state.hat}`,
      message: `Type your answer below:\n${pending.question}`,
      buttons: [],
      createdAt: new Date().toISOString(),
    };
    return state;
  }
  const index = value === undefined ? NaN : Number(value);
  const answer = Number.isFinite(index) && index >= 0 && index < pending.suggestedAnswers.length ? pending.suggestedAnswers[index] : undefined;
  if (!answer) {
    await sendWorkspaceHatMessage(env, state, "That answer is no longer current -- nothing was recorded.");
    return state;
  }
  recordQaPair(state, pending.question, answer);
  marketingOf(state).pendingClarification = undefined;
  marketingOf(state).taskText = `${state.marketing?.taskText ?? ""}\n\nQ: ${pending.question}\nA: ${answer}`;
  return dispatchMarketingHat(env, state);
}

// The callback_data prefix runMarketingHat's own "route" branch buttons
// are built with (see the "markettransition:<workId>:approve" literal
// above). Migrates onto HatManifest.callbackHandlers same as Business
// Development's three prefixes (PRs #203-205) and Sales's leadopportunity
// (PR #206) -- relocated here (not left in executionEngine.ts, its former
// home) to avoid a circular import, since this function's approval path
// re-enters dispatchMarketingHat, defined in this same file.
export const MARKET_TRANSITION_CALLBACK_PREFIX = "markettransition" as const;

/**
 * The block of every question Martin has already answered, for the prompt and
 * the independent Checker. Each line is "Q: <question> A: <answer>".
 */
export function qaPairsBlock(state: WorkState): string {
  const pairs = state.marketing?.qaPairs ?? [];
  return pairs.length
    ? `=== QUESTIONS MARTIN HAS ALREADY ANSWERED (never ask again about what these cover; build the draft from them) ===\n${pairs.join("\n")}`
    : "";
}

/** Martin's tap on a suggested answer to a Hat's clarifying question (one at a time). */
export const MARKET_CLARIFY_CALLBACK = "marketclarify" as const;

/**
 * Resolves runMarketingHat's "route" branch approve/reject callback --
 * relocated unchanged, byte-for-byte, from executionEngine.ts's former
 * handleTransitionApproval. Rejecting asks Martin what to reconsider and
 * holds on marketing_feedback (still executionEngine.ts's own
 * handleMarketingFeedback, unchanged); approving commits the Hat
 * transition and re-runs dispatchMarketingHat under the new Hat.
 */
export async function handleTransitionApproval(env: Env, state: WorkState, approved: boolean): Promise<WorkState> {
  const pending = state.marketing?.pendingTransition;
  if (!pending) {
    await sendWorkspaceHatMessage(env, state, "This transition has already been resolved -- nothing to do.");
    return state;
  }
  state.pendingActionSummary = undefined;

  if (!approved) {
    await sendWorkspaceHatMessage(env, state, "Got it — what should change? Tell me what to reconsider and I'll take another look.");
    marketingOf(state).pendingTransition = undefined;
    state.awaiting = "marketing_feedback";
    return state;
  }

  const fromHat = state.hat;
  state.hat = pending.toHat;
  marketingOf(state).pendingTransition = undefined;
  await logActivity(env, {
    entry: `Marketing work routed: ${fromHat} -> ${pending.toHat}`,
    type: "Decision",
    area: "Marketing",
    decisions: `Confirmed by Martin.`,
    decisionRationale: pending.reason,
    outcome: "Active",
  });
  await sendWorkspaceHatMessage(env, state, `Routed to *${pending.toHat}*.`);

  return dispatchMarketingHat(env, state);
}

// The callback_data prefix runMarketingHat's own "draft" branch buttons
// are built with (see the "marketdraft:<workId>:approve" literal above).
// Migrates onto HatManifest.callbackHandlers same as markettransition
// above -- relocated here for the same reason: keeping it in
// executionEngine.ts (its former home) would have required
// marketingManifest.ts to import it back from there, since a
// callbackHandlers entry must be defined wherever it's registered.
// Unlike handleTransitionApproval, this one doesn't itself re-enter
// dispatchMarketingHat, but the circular-import risk is about which file
// imports which, not which functions call which -- executionEngine.ts
// already imports dispatchMarketingHat from this file, so any import in
// the reverse direction creates the cycle regardless.
export const MARKET_DRAFT_CALLBACK_PREFIX = "marketdraft" as const;

/**
 * "🔁 Redo with this note" on the Checker's second opinion (Martin's
 * decision, 2026-11-14). A verified tap of his sends the Checker's
 * recommended note as the redo note -- the same path as typing it after
 * Redo. Refuses unless the draft it was recommended for is still the one
 * awaiting his decision (a replayed, stale or already-decided button does
 * nothing). The note is labelled as the Checker's so the Hat is never told
 * Martin wrote it.
 */
export const MARKET_ASSESSMENT_REDO_CALLBACK_PREFIX = "marketredo" as const;

export async function handleAssessmentRedo(env: Env, state: WorkState): Promise<WorkState> {
  const assessment = state.resultReview?.assessment;
  const draft = state.marketing?.draft;
  if (state.stage !== "awaiting_marketing_draft_approval" || !draft) {
    await sendWorkspaceHatMessage(env, state, "This draft has already been decided -- nothing to redo.");
    return state;
  }
  if (!assessment || assessment.recommended !== "redo" || !assessment.note || assessment.outputHash !== (await hashContent(draft))) {
    await sendWorkspaceHatMessage(env, state, "That recommendation no longer applies to the current draft -- nothing was sent.");
    return state;
  }
  state.pendingActionSummary = undefined;
  state.awaiting = undefined;
  await sendWorkspaceHatMessage(env, state, `Redoing with the Checker's note: ${assessment.note}`);
  return handleMarketingFeedback(env, state, `(the Checker's recommended note, sent by Martin's tap) ${assessment.note}`);
}

/**
 * Resolves runMarketingHat's "draft" branch approve/reject callback --
 * relocated unchanged, byte-for-byte, from executionEngine.ts's former
 * handleDraftApproval. Rejecting asks Martin what to reconsider and holds
 * on marketing_feedback; approving closes the originating Handoff (if
 * any) and marks the work item complete.
 */
/**
 * Records one of Martin's answers with the question it answered, so a later
 * run of the same Hat can see what has already been settled and the
 * independent Checker can judge the draft against it. Stored as the literal
 * "Q: <question> A: <answer>" line, which is also what reaches the prompt.
 */
export function recordQaPair(state: WorkState, question: string, answer: string): void {
  const q = question.trim();
  const a = answer.trim();
  if (!q || !a) return;
  const slice = marketingOf(state);
  slice.qaPairs = [...(slice.qaPairs ?? []), `Q: ${q} A: ${a}`];
}

/**
 * The recorded fact of Martin's approval, as Result evidence (2026-11-14).
 * Live: the independent Checker failed a Marketing Work on completion
 * criterion 2 ("Martin's explicit approval ... is recorded for this exact
 * output") because the only evidence recorded was the draft itself, whose
 * note merely CLAIMED approval -- the Checker rightly treats the Work's own
 * claim as no proof. The approval IS a real event: the approval handler is
 * reached only from Martin's verified Approve-button callback (src/index.ts
 * refuses every other sender). This records that event, bound to the exact
 * output by its SHA-256, the same minter-style discipline as the other
 * Result recorders: called only from the flow that established the fact.
 */
export async function approvalEvidence(
  state: WorkState,
  kind: "operator_approval" | "spend_approval",
  output: { ref: string; content: string },
): Promise<ResultReviewEvidenceItem> {
  const hash = await hashContent(output.content);
  const what = kind === "spend_approval" ? "spend approval for this paid-media action" : "approval of this output";
  return {
    kind,
    ref: `${state.workId}-${kind === "spend_approval" ? "spend-approval" : "approval"}`,
    note: `Martin's ${what}, recorded by the Marketing approval handler, which runs only from his verified Approve-button callback`,
    content: `Martin approved ${output.ref} at ${new Date().toISOString()} through the verified Approve button for Work ${state.workId} (${state.unit ?? "unassigned"}/${state.hat ?? "unassigned"}). Approved content SHA-256: ${hash}.`,
  };
}

export async function handleDraftApproval(env: Env, state: WorkState, approved: boolean): Promise<WorkState> {
  if (state.stage !== "awaiting_marketing_draft_approval") {
    await sendWorkspaceHatMessage(env, state, "This draft approval has already been resolved -- nothing to do.");
    return state;
  }
  // IA-6: revalidate the EXACT content being approved immediately before
  // any approval side effect -- before the pending approval summary is
  // cleared. An approval of missing/blank content records nothing: no
  // evidence, no Result approval, no Complete Activity, no output capture,
  // no completion, no Handoff closure and no next-step offer. The stage
  // guard above keeps its stale/duplicate-callback protection, and the
  // blocked stage it leaves behind can never look like a pending approval.
  if (approved && !isUsableOutput(state.marketing?.draft)) {
    await blockOnEmptyOutput(
      env,
      state,
      "Martin approved a pending draft whose stored content is missing or blank. Refusing to record approval without usable content.",
    );
    return state;
  }
  state.pendingActionSummary = undefined;

  if (!approved) {
    marketingOf(state).pendingNextStep = undefined;
    await sendWorkspaceHatMessage(env, state, "Got it — what should change? Tell me what's off or what to take into account, and I'll redo it.");
    state.awaiting = "marketing_feedback";
    return state;
  }

  const fullDraft = state.marketing?.draft ?? "";

  // If this work item arrived via a Handoff (e.g. Strategy's approved
  // routing to Marketing Strategist), close it out as the
  // completion signal -- same pattern Finance/Sales already use.
  // BD-13: record the Result evidence BEFORE the closure (and before the
  // draft is cleared below) -- the independent Machinery Worker
  // verification judges the declared criteria against exactly this set.
  // Recorded unconditionally: this approval is the Result production point
  // whether or not an inbound Handoff exists to close.
  const approvedDraft = (state.marketing?.draft ?? "").slice(0, MAX_RESULT_EVIDENCE_CONTENT_CHARS);
  await recordResultEvidence(state, [
    {
      kind: "marketing_output",
      ref: `${state.workId}-draft`,
      note: "the Martin-approved Marketing draft this Result delivers",
      content: approvedDraft,
    },
    await approvalEvidence(state, "operator_approval", { ref: `${state.workId}-draft`, content: approvedDraft }),
  ]).then((rec) => {
    if (!rec.ok) console.error(`Marketing: Result evidence NOT recorded for ${state.workId} -- ${rec.reason}`);
  });
  // Martin's approval of this exact output is the last step of the Work
  // (outputApprovalClosesWork, 2026-11-14): record it as his Result approval
  // now, from the evidence just recorded, so the Handoff closure below
  // passes the gate. The independent Checker is advisory and plays no part.
  await recordOutputApprovalAsResultApproval(state);
  if (state.handoffId) {
    // Authorized as a `write`-consequence Action (handle_request), and
    // ungated because closing the Handoff THIS work item was picked up from is
    // execution bookkeeping on a record it already owns -- not the operation
    // handle_request's approval governs (producing Marketing's own output).
    // BD-8: that successful closure still routes through the one generic
    // Result review gate, keeping the existing .catch -- a refusal (or a
    // Notion error) only ever leaves the Handoff open, and the refusal
    // reason is surfaced below.
    await closeHandoffOnResult(
      env,
      state,
      state.handoffId,
      (state.marketing?.draft ?? "").slice(0, 1900),
      workSessionContext(state),
    ).then((closure) => {
      if (!closure.closed) console.error(`Marketing: Handoff ${state.handoffId} NOT closed -- Result review gate refused: ${closure.reason}`);
    }).catch((err) => console.error(`Marketing: failed to close Handoff ${state.handoffId}`, err));
  }

  await logActivity(env, {
    entry: `${state.hat} output approved`,
    type: "Decision",
    area: "Marketing",
    decisions: state.marketing?.draft?.slice(0, 500) ?? "",
    decisionRationale: "Approved by Martin.",
    outcome: "Complete",
  });
  // Shared output delivery (src/outputDelivery.ts): capture the approved
  // draft so the user may file it as a Google Doc. Token-safety is checked
  // inside captureApprovedOutput (fails closed).
  await captureApprovedOutput(env, state, {
    title: `Marketing Draft -- ${state.hat}`,
    text: approvedDraft,
  });
  const next = marketingOf(state).pendingNextStep;
  marketingOf(state).draft = undefined;
  state.stage = "complete";
  state.awaiting = undefined;

  if (next) {
    // Martin's approval is the end of THIS Hat's part. Offer the usual next
    // step, but never take it: only his tap on Yes hands it on.
    const pending = { ...next, fromHat: state.hat, approvedOutput: fullDraft };
    marketingOf(state).pendingNextStep = pending;
    const message = `Approved.\n\nNext: Hand this to *${pending.toHat}* to ${pending.forWhat}?`;
    const buttons: InlineButton[][] = [
      [
        { text: "✅ Yes", callback_data: `${MARKET_NEXT_CALLBACK}:${state.workId}:approve` },
        { text: "Not now", callback_data: `${MARKET_NEXT_CALLBACK}:${state.workId}:later` },
      ],
    ];
    await sendWorkspaceHatMessage(env, state, message, buttons);
    state.pendingActionSummary = {
      label: `Next step: ${pending.toHat}`,
      message,
      buttons,
      createdAt: new Date().toISOString(),
    };
  } else {
    await sendWorkspaceHatMessage(env, state, `Approved.`);
  }
  return state;
}

// The callback_data prefix for the post-approval next-step offer. Distinct
// from markettransition (which happens BEFORE a draft, when the whole request
// is another Hat's): this one is offered only AFTER Martin approves this Hat's
// own output, and only his tap on Yes hands it on.
export const MARKET_NEXT_CALLBACK = "marketnext" as const;

/**
 * Resolves the post-approval next-step offer: "Hand this to <Hat> to <for
 * what>?" with Yes / Not now. It never runs automatically. Yes continues the
 * SAME Work under the next Hat with the approved output as its input; Not now
 * leaves the approved output as the end of the work.
 */
export async function handleNextStep(env: Env, state: WorkState, approved: boolean): Promise<WorkState> {
  const pending = state.marketing?.pendingNextStep;
  if (!pending) {
    await sendWorkspaceHatMessage(env, state, "This next step has already been resolved -- nothing to do.");
    return state;
  }
  state.pendingActionSummary = undefined;

  if (!approved) {
    marketingOf(state).pendingNextStep = undefined;
    await sendWorkspaceHatMessage(env, state, "Okay — leaving it here.");
    return state;
  }

  const fromHat = pending.fromHat ?? state.hat ?? "the previous Hat";
  marketingOf(state).pendingNextStep = undefined;
  // This Work is finished (Martin approved its output and its Result review
  // recorded that). The next Hat's part is a NEW Work, started by the session
  // from followOnWork -- never this one reopened under another Hat.
  state.followOnWork = {
    hat: pending.toHat,
    text: `${pending.approvedOutput ?? ""}\n\nApproved output from ${fromHat}. Next step: ${pending.forWhat}.`,
  };
  await logActivity(env, {
    entry: `Marketing next step started: ${fromHat} -> ${pending.toHat} (new Work)`,
    type: "Decision",
    area: "Marketing",
    decisions: `Martin tapped Yes on the post-approval next-step offer.`,
    decisionRationale: pending.forWhat,
    outcome: "Active",
  });
  await sendWorkspaceHatMessage(env, state, `Starting *${pending.toHat}* on a new piece of work to ${pending.forWhat}.`);
  return state;
}

// The callback_data prefix for the missing-prerequisite choice: Do it first /
// Carry on with stated assumptions / Hand it over. Set by runMarketingHat's
// `action: "prerequisite"` branch.
export const MARKET_PREREQUISITE_CALLBACK = "marketprereq" as const;

/**
 * Resolves Martin's choice when a request needs something another Hat owns
 * that does not exist yet:
 * - first: route to the prerequisite's owner to produce it first;
 * - handover: route the whole request to that owner;
 * - assume: keep the current Hat and draft with the assumptions stated.
 * A typed reply is accepted through the same marketing_clarification
 * continuation (see handleMarketingClarification).
 */
export async function handlePrerequisiteChoice(env: Env, state: WorkState, choice: string): Promise<WorkState> {
  const pending = state.marketing?.pendingPrerequisite;
  if (!pending) {
    await sendWorkspaceHatMessage(env, state, "This prerequisite question has already been resolved -- nothing to do.");
    return state;
  }
  state.pendingActionSummary = undefined;
  marketingOf(state).pendingPrerequisite = undefined;

  if (choice === "assume") {
    marketingOf(state).taskText = `${state.marketing?.taskText ?? ""}\n\nMartin chose to carry on with stated assumptions. State each assumption plainly.`;
    await sendWorkspaceHatMessage(env, state, "Carrying on with stated assumptions.");
    return dispatchMarketingHat(env, state);
  }

  if (choice !== "first" && choice !== "handover") {
    await sendWorkspaceHatMessage(env, state, "That choice is no longer current -- nothing was recorded.");
    return state;
  }

  const fromHat = state.hat;
  state.hat = pending.hat;
  marketingOf(state).taskText =
    choice === "first"
      ? `${state.marketing?.taskText ?? ""}\n\nProduce the missing prerequisite first: ${pending.reason}`
      : `${state.marketing?.taskText ?? ""}\n\nTake this request over: ${pending.reason}`;
  await logActivity(env, {
    entry: `Marketing work routed: ${fromHat} -> ${pending.hat} (${choice === "first" ? "prerequisite first" : "whole request handed over"})`,
    type: "Decision",
    area: "Marketing",
    decisions: `Martin chose "${choice}" on the prerequisite question.`,
    decisionRationale: pending.reason,
    outcome: "Active",
  });
  await sendWorkspaceHatMessage(env, state, `Routed to *${pending.hat}*.`);
  return dispatchMarketingHat(env, state);
}

// The callback_data prefix runMarketingHat's own paid-media spend gate
// buttons are built with (see the "marketpaid:<workId>:approve" literal
// above). Migrates onto HatManifest.callbackHandlers same as
// markettransition/marketdraft above, for the same reason: relocated
// here (not left in executionEngine.ts, its former home) since a
// callbackHandlers entry must be defined wherever it's registered, and
// executionEngine.ts already imports from this file. Third and final
// Marketing prefix -- no hardcoded Marketing case remains in
// session.ts's handleCallback switch after this.
export const MARKET_PAID_CALLBACK_PREFIX = "marketpaid" as const;

/**
 * Resolves runMarketingHat's paid-media spend gate approve/reject
 * callback -- relocated unchanged, byte-for-byte, from
 * executionEngine.ts's former handlePaidMediaApproval. Only ever reached
 * for Digital Marketer's own involves_spend decisions (see
 * runMarketingHat's isPaidMedia branch). Rejecting asks Martin what to
 * reconsider and holds on marketing_feedback; approving records the
 * spend decision and marks the work item complete.
 */
export async function handlePaidMediaApproval(env: Env, state: WorkState, approved: boolean): Promise<WorkState> {
  if (state.stage !== "awaiting_paid_media_approval") {
    await sendWorkspaceHatMessage(env, state, "This spend approval has already been resolved -- nothing to do.");
    return state;
  }
  // IA-6: the same revalidation for the paid-media path, on the exact
  // `pendingPaidMediaAction.description` being approved and immediately
  // before any approval side effect. The separate explicit spend approval
  // (LOG-1202) is untouched: a VALID action still records `paid_media_action`
  // + `spend_approval` evidence exactly as before; only an unusable one is
  // refused here -- no evidence, no Complete Activity, no output capture,
  // no completion, no next-step offer.
  if (approved && !isUsableOutput(state.marketing?.pendingPaidMediaAction?.description)) {
    await blockOnEmptyOutput(
      env,
      state,
      "Martin approved a pending paid-media action whose stored description is missing or blank. Refusing to record spend approval without usable content.",
    );
    return state;
  }
  state.pendingActionSummary = undefined;

  if (!approved) {
    await sendWorkspaceHatMessage(env, state, "Got it — what should change about this spend/action? Tell me what to reconsider and I'll redo it.");
    marketingOf(state).pendingPaidMediaAction = undefined;
    marketingOf(state).pendingNextStep = undefined;
    state.awaiting = "marketing_feedback";
    return state;
  }

  await logActivity(env, {
    entry: `Digital Marketer paid media action approved`,
    type: "Decision",
    area: "Marketing",
    decisions: state.marketing?.pendingPaidMediaAction?.description.slice(0, 500) ?? "",
    decisionRationale: "Budget/spend approved by Martin.",
    outcome: "Complete",
  });
  // BD-13: this approval is this path's Result production point (stage
  // reaches `complete`, a success stage WorkSession.save gates) -- record
  // the Result evidence before the transient copy is cleared, so the
  // independent Machinery Worker verification has the exact approved spend
  // action to judge the declared criteria against.
  const approvedAction = (state.marketing?.pendingPaidMediaAction?.description ?? "").slice(0, MAX_RESULT_EVIDENCE_CONTENT_CHARS);
  await recordResultEvidence(state, [
    {
      kind: "paid_media_action",
      ref: `${state.workId}-paid-media`,
      note: "the Martin-approved paid-media action this Result delivers",
      content: approvedAction,
    },
    await approvalEvidence(state, "spend_approval", { ref: `${state.workId}-paid-media`, content: approvedAction }),
  ]).then((rec) => {
    if (!rec.ok) console.error(`Marketing: Result evidence NOT recorded for ${state.workId} -- ${rec.reason}`);
  });
  await sendWorkspaceHatMessage(env, state, `Spend approved.`);
  const next = marketingOf(state).pendingNextStep;
  marketingOf(state).pendingPaidMediaAction = undefined;
  marketingOf(state).draft = undefined;
  state.stage = "complete";
  state.awaiting = undefined;
  if (next) {
    const pending = { ...next, fromHat: state.hat, approvedOutput: approvedAction };
    marketingOf(state).pendingNextStep = pending;
    const message = `Spend approved.\n\nNext: Hand this to *${pending.toHat}* to ${pending.forWhat}?`;
    const buttons: InlineButton[][] = [
      [
        { text: "✅ Yes", callback_data: `${MARKET_NEXT_CALLBACK}:${state.workId}:approve` },
        { text: "Not now", callback_data: `${MARKET_NEXT_CALLBACK}:${state.workId}:later` },
      ],
    ];
    await sendWorkspaceHatMessage(env, state, message, buttons);
    state.pendingActionSummary = {
      label: `Next step: ${pending.toHat}`,
      message,
      buttons,
      createdAt: new Date().toISOString(),
    };
  }
  return state;
}

const marketingCallbackHandlers: Record<string, ApprovalCallbackHandler> = {
  [MARKET_TRANSITION_CALLBACK_PREFIX]: handleTransitionApproval,
  [MARKET_DRAFT_CALLBACK_PREFIX]: handleDraftApproval,
  [MARKET_CLARIFY_CALLBACK]: handleClarifyAnswer,
  [MARKET_ASSESSMENT_REDO_CALLBACK_PREFIX]: (env, state) => handleAssessmentRedo(env, state),
  [MARKET_PAID_CALLBACK_PREFIX]: handlePaidMediaApproval,
  [MARKET_NEXT_CALLBACK]: handleNextStep,
  [MARKET_PREREQUISITE_CALLBACK]: (env, state, _approved, value) => handlePrerequisiteChoice(env, state, value ?? ""),
};

/**
 * The per-Hat manifest entry, reached from two call sites:
 * dispatchMarketingHat (after Marketing's own Stage 1/2, a Handoff pickup,
 * or an approval/feedback/clarification loop has already resolved state.hat
 * and captured state.marketing.taskText -- so the capture below is a no-op
 * there, since dispatchMarketingHat passes the captured text back in), and
 * the generic handleUnitAction path (Organization/Action Resolution, e.g.
 * Chat-mode Marketing), where the request text arrives as `text` and nothing
 * has captured it yet. Capturing here means the generic path reaches the
 * exact same runMarketingHat execution with the same taskText the
 * compatibility path would have captured -- without it, the generic path
 * would run the Hat decision on an empty situation, which is the specific
 * gap the operating model records ("running it generically first would
 * skip that classification and its task capture").
 */
async function marketingEntryHandler(env: Env, state: WorkState, _actionName: MarketingAction, text: string): Promise<WorkState> {
  if (text && !state.marketing?.taskText) {
    marketingOf(state).taskText = text;
  }
  return runMarketingHat(env, state);
}

/** Marketing declares no "read" action -- handle_request is always "write" (a WorkSession always exists by the time this manifest is consulted; Stage 1 already ran before any Hat, and therefore this manifest, is reached -- in interpretHat on the generic dispatch path, or in handleMarketingIntake on the compatibility path). Fails closed rather than silently no-opping. */
async function marketingReadHandler(_env: Env, actionName: MarketingAction, _text: string): Promise<string> {
  throw new Error(`${actionName}: not a read action -- every Marketing Hat only declares "handle_request" ("write").`);
}

/**
 * The Responsibility id each Marketing Hat owns, keyed by its registered Hat
 * name.
 *
 * Marketing is the one Unit whose Hats are enumerated in a registry rather
 * than written out as separate manifest objects, so the mapping is declared
 * once here instead of being repeated per Hat. Every Hat's single Action
 * associates with exactly the Responsibility its own Hat owns -- the lookup is
 * fail-closed (see buildMarketingHatManifest), so a Hat added to the registry
 * without an entry here is a manifest defect, not an Action with no
 * Responsibility.
 */
const MARKETING_RESPONSIBILITY_IDS: Record<MarketingHatName, string> = {
  "Marketing Strategist": "own_marketing_strategy",
  "Campaign & Marketing Communications Manager": "coordinate_campaigns_and_marketing_communications",
  "Content Strategist": "own_content_strategy",
  "Content Manager": "produce_content",
  "Digital Marketer": "own_digital_demand",
};

function buildMarketingHatManifest(def: MarketingHatDefinition): HatManifest<MarketingAction> {
  const responsibilityId = MARKETING_RESPONSIBILITY_IDS[def.name];
  if (!responsibilityId) {
    // Fail closed rather than defaulting: a Marketing Hat with no declared
    // Responsibility id would leave its Action associated with no
    // Responsibility at all, which is exactly the manifest defect
    // validateHatManifest exists to catch. Throwing here means the gap
    // surfaces at first use instead of at some later authorization check.
    throw new Error(`Marketing Hat "${def.name}" declares no Responsibility id -- its Action could not be associated with a Responsibility.`);
  }
  const actions: ActionDefinition<MarketingAction>[] = [
    {
      name: "handle_request",
      responsibility: responsibilityId,
      consequence: "write",
      requiresApproval: true,
      // Every Marketing Hat declares exactly this one Action, so the
      // structural entry rule resolves it from the Work's origin -- the
      // same rule Finance/Strategy use. WHICH Hat owns a direct request is
      // resolved before this boundary: by resolveOrganization's generic
      // relationship step when the Unit Manifest declares hatRelationships
      // (as Marketing does), or by Marketing's own intake classification
      // (handleMarketingIntake) on the compatibility path; the Handoff
      // pickup path, where the destination names the Hat, resolves fully
      // here.
      applicability: {
        mode: "any",
        conditions: [
          { source: "work", field: "origin", operator: "in", value: ["direct_request", "handoff_pickup"] },
          { source: "work", field: "requested_action", operator: "equals", value: "handle_request" },
        ],
      },
      description:
        "Decide whether to draft an output within this Hat's ownership, propose a transition to a better-suited Hat, or ask for clarification -- always gated on Martin's explicit approval (or, for Digital Marketer, explicit spend approval) before anything is treated as done.",
      // BD-8: expected Result and completion criteria declared BEFORE
      // execution, loaded live from this manifest by the Result review gate
      // (src/resultReview.ts). This Action reaches success stages
      // ("complete" after Martin's draft approval, and after a paid-media
      // spend approval) and its Handoff-pickup flow closes the inbound
      // Handoff -- both are gated: the closure through
      // closeHandoffOnResult, the stage through WorkSession.save. Neither
      // can complete until an independent Checker verifies the evidence
      // against these criteria and Martin approves that exact Result. The
      // output-approval buttons are Martin's approval of the DRAFT -- that
      // gate is unchanged; this contract is the separate Result review BD-8
      // requires behind it. Rejection, clarification and transition paths
      // are non-success outcomes and are deliberately not gated.
      expectedResult:
        "A Marketing output drafted within this Hat's ownership and approved by Martin (or a paid-media action approved with explicit spend approval) -- produced under this Hat's governance, never produced before approval, and never claimed done under a better-suited Hat's authority.",
      // Martin's decision, 2026-11-14: approving the draft is the last step of
      // a Marketing Work, so it closes the Work once the independent Checker
      // passes -- no second Result approval. Spend approval (paid media) records
      // no operator_approval evidence, so it keeps the Result approval card.
      outputApprovalClosesWork: true,
      // The independent Checker's advisory second opinion, sent after the draft
      // (Martin's decision, 2026-11-14). Content criteria only: his approval is
      // checked mechanically at closing and does not exist while he reads the
      // draft.
      advisoryAssessment: {
        output: (state) => state.marketing?.draft,
        request: (state) => state.marketing?.taskText,
        answeredQuestions: (state) => state.marketing?.qaPairs,
        awaitingStage: "awaiting_marketing_draft_approval",
        redoCallbackPrefix: "marketredo",
        criteria: [
          "The output was produced within THIS Hat's declared ownership and produced nothing outside it.",
          "Anything the output asserts about the client or market traces to supplied or verifiable evidence (the sources it names), not to invented facts.",
          // Martin, 2026-11-14: a draft came back as one run-on paragraph that called ENIG "the business".
          "Where the request asks what problem businesses have, the output follows the seven-part problem brief -- the problem; evidence with source links; who has it most; why it matters to them; where ENIG fits; what is still unknown; one recommendation -- each part on its own line, and refers to ENIG by name rather than \"the business\".",
        ],
      },
      completionCriteria: [
        "The output (or paid-media action) was produced within THIS Hat's declared ownership and produced nothing outside it.",
        "Martin's explicit approval (or explicit spend approval for Digital Marketer) is recorded for this exact output before it was treated as done.",
        "Anything the output asserts about the client or market traces to supplied or verifiable evidence, not to invented facts.",
      ],
    },
  ];

  return {
    name: def.name,
    specialization: def.specialization,
    responsibility: def.purpose,
    responsibilityId,
    actions,
    readHandler: marketingReadHandler,
    entryHandler: marketingEntryHandler,
    // Marketing's two continuation states, registered on EVERY Hat: the
    // old handleTextReply switch cases never consulted state.hat, so both
    // entries are uniform (state.hat is one of these five Hats whenever
    // either state is set -- the placeholder "Marketing" init path fails
    // closed at recordWorkAction before any awaiting state is reached).
    // Each entry is the exact same handler function the old case called,
    // with the same arguments -- only the lookup moved.
    awaitingHandlers: {
      marketing_feedback: handleMarketingFeedback,
      marketing_clarification: handleMarketingClarification,
    },
    callbackHandlers: marketingCallbackHandlers,
    // Option B (Martin, 15 Nov 2026): Marketing holds its draft while its
    // research is paused, and continues through its own redo path -- the
    // same re-run handleMarketingFeedback uses -- once WorkSession has fed
    // the completed findings into the run.
    continueAfterResearch: continueMarketingAfterResearch,
  };
}

/**
 * What Marketing says as it resumes a held draft. Neutral on purpose (Martin,
 * 16 Nov 2026): this runs after completed research, after Martin skipped deep
 * research, and after "Continue without it" on failed research, and in every
 * case the message just before it already says what happened to the research.
 */
export const MARKETING_CONTINUE_MESSAGE = "Drafting now.";

/** Re-runs the Hat step a held draft was waiting on, with whatever research findings are already in the run. */
export async function continueMarketingAfterResearch(env: Env, state: WorkState): Promise<WorkState> {
  if (state.stage !== "awaiting_research") {
    await sendWorkspaceHatMessage(env, state, "This work isn't waiting on research -- nothing to continue.");
    return state;
  }
  state.stage = "in_progress";
  await sendWorkspaceHatMessage(env, state, MARKETING_CONTINUE_MESSAGE);
  return dispatchMarketingHat(env, state);
}

export const marketingManifest: UnitManifest = {
  unit: "Marketing",
  hats: Object.fromEntries(Object.values(MARKETING_HAT_REGISTRY).map((def) => [def.name, buildMarketingHatManifest(def)])),
  intakeClassificationTaskId: "marketing.intake_classification",
  intakeIntroLine: "You route incoming Marketing-specialization tasks for ENIG, within the Sales, Marketing & Business Development Unit.",
  actionClassificationTaskId: "marketing.hat_action_decision",
  // Marketing's own registered sequential Hat relationships -- the SAME
  // REGISTERED_MARKETING_RELATIONSHIPS constant its own Stage 2
  // (resolveMarketingCandidateRelationships) resolves against, declared as
  // data on the manifest so the generic Organization boundary can express
  // the identical deterministic tie-breaking for several validated Stage 1
  // candidates (see UnitManifest.hatRelationships). One source of truth:
  // this is a reference to the registered list, not a copy, and the
  // evaluation is the same pure resolveCandidateRelationships in both
  // paths. Marketing's Cowork intake still runs its own Stage 1/2 ahead of
  // resolution (see the header comment above); the declaration is what the
  // generic path consults for the routes that do reach it.
  hatRelationships: REGISTERED_MARKETING_RELATIONSHIPS,
  // Marketing takes in Handoffs addressed to any of its Hats; the Handoff's
  // destination facts decide which Hat owns the Work (resolved by discovery).
  handoffPickup: { handler: (env, state, skills) => handleHandoffPickup(env, state, skills) },
  // Marketing's state lives in WorkState.marketing; a Work saved with the old loose fields is read into it on load.
  migrateWorkState: migrateLegacyMarketingState,
};

/**
 * The genuine runtime execution point for a Marketing Hat, once
 * handleMarketingIntake's own Stage 1/2 (or a Handoff pickup, or an
 * approval/feedback/clarification loop) has already determined state.hat.
 * Replaces every former direct call to executionEngine.ts's internal
 * runMarketingHat -- this manifest's entryHandler now runs it.
 */
export async function dispatchMarketingHat(env: Env, state: WorkState): Promise<WorkState> {
  const hatName = state.hat as MarketingHatName;
  const hat = marketingManifest.hats[hatName];
  if (!hat) {
    // Unreachable given executionEngine.ts only ever sets state.hat from
    // isMarketingHat/MARKETING_HAT_REGISTRY -- fail closed rather than
    // silently no-opping if that invariant is ever violated.
    throw new Error(`dispatchMarketingHat: "${hatName}" is not a registered Marketing Hat.`);
  }
  return hat.entryHandler(env, state, "handle_request", state.marketing?.taskText ?? "", await resolveRecordedActionSkills(hat, "handle_request"));
}
