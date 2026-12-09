import type { InlineButton } from "./telegram";

export interface Env {
  AI: Ai;
  WORK_SESSION: DurableObjectNamespace;
  STATE_KV: KVNamespace;

  NOTION_VERSION: string;
  AI_MODEL_PRIMARY: string;
  AI_MODEL_LIGHT: string;
  ENTITY_DATA_SOURCE_ID: string;
  MATTERS_DATA_SOURCE_ID: string;
  PROPOSALS_DATA_SOURCE_ID: string;
  HANDOFFS_DATA_SOURCE_ID: string;
  ACTIVITY_LOG_DATA_SOURCE_ID: string;
  /**
   * The Leads database -- the pre-Entity acquisition/prospecting record
   * Lead Discovery writes to. A Lead is created here on discovery alone;
   * an Entity is only created/matched once a response or expression of
   * interest demonstrates real engagement (see the canonical Lead
   * Business Object page). Distinct data source from ENTITY_DATA_SOURCE_ID.
   */
  LEADS_DATA_SOURCE_ID: string;
  /**
   * The Call Notes database -- the canonical governed object holding the
   * de-identified record of a completed call. Isolated Sales is its creation
   * authority and writes it outside this Worker; Runtime Sales only retrieves
   * and consumes Call Notes and never creates one. Distinct data source from
   * HANDOFFS_DATA_SOURCE_ID: call evidence is not a Handoff.
   *
   * Bound here as a symbolic Env field rather than hardcoded anywhere in
   * application logic, exactly like every other data source above.
   */
  CALL_NOTES_DATA_SOURCE_ID: string;
  /** Payments database (Payment Business Object). Read-only for the Runtime until an approval-gated Finance action exists. */
  PAYMENTS_DATA_SOURCE_ID?: string;
  /**
   * Martin's Tasks database (Operations / Task Management, decided 2026-12-08).
   * Read and, later, written only by the Operations Unit's Task Manager Hat.
   * Optional: an environment without it has no Tasks source, and the Task
   * Manager says so instead of reading anything else.
   */
  TASKS_DATA_SOURCE_ID?: string;
  /** Martin's Weekly calendars list: calendars the Task Manager reads every Sunday evening. */
  TASK_CALENDARS_DATA_SOURCE_ID?: string;
  /** Martin's Recurring tasks list: repeating tasks the Task Manager offers the evening before each is due. */
  RECURRING_TASKS_DATA_SOURCE_ID?: string;
  /**
   * The Research database (Operation Records / Research): results of
   * Martin-started research (/research, /deep_research -- Build Decision,
   * 15 Nov 2026). Written only under the operator_research Access context.
   * Optional: without it, research still runs and the result is only posted
   * in Telegram, with a note that it was not saved.
   */
  RESEARCH_DATA_SOURCE_ID?: string;

  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  /**
   * The shared key every /admin/* diagnostic/operational endpoint checks
   * (index.ts, googleOAuth.ts's handleGoogleDriveTest) via a ?key= query
   * param. Previously these endpoints reused TELEGRAM_WEBHOOK_SECRET --
   * conflating an inbound webhook-signature secret with admin-API auth,
   * two different concerns. WORKER_ADMIN_KEY already existed live,
   * unused, before this; it's now the one this whole surface actually
   * checks. Unset means every /admin/* endpoint fails closed (403).
   */
  WORKER_ADMIN_KEY?: string;
  MARTIN_TELEGRAM_USER_ID: string;
  NOTION_TOKEN: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;

  /**
   * The Durable Object namespace backing the per-Doc lock for the Drive
   * comment-notification path (driveDocLock.ts). Instances are addressed by
   * document id, so duplicate notifications for the SAME document serialize
   * while different documents proceed entirely independently.
   *
   * Optional in the type purely because a great many tests build a bare Env
   * literal that has nothing to do with this surface; the notification path
   * treats a missing binding as a HARD STOP (requestNotificationPass schedules
   * nothing and the receiver answers 503 so Drive retries), so optional here
   * can never mean "skip the lock" -- it means "no notification pass runs at
   * all". The polling safety net still covers the document.
   */
  DRIVE_DOC_LOCK?: DurableObjectNamespace;

  /**
   * This Worker's own public base URL -- the address Drive must be told to push
   * `files.watch` notifications TO (googleDriveWatch.ts). Configured rather
   * than hardcoded so a staging Worker or a future custom domain needs no code
   * change. Unset means watch registration fails closed rather than pushing to
   * a guessed address.
   */
  WORKER_PUBLIC_BASE_URL?: string;

  /**
   * Enables AUTOMATIC Drive watch registration. Defaults OFF (unset = off), and
   * registration is deliberately opt-in: it creates real external state in a
   * third party's system (a live Drive push channel bound to a production
   * Proposal Doc), so it is only ever done by an explicit admin call unless
   * this flag is deliberately turned on.
   */
  DRIVE_WATCH_AUTO_REGISTER?: string;

  /**
   * JSON object mapping Unit name -> Telegram forum topic message_thread_id,
   * e.g. {"Sales": 2, "Finance": 4}. Optional — when unset, the bot behaves
   * as a plain 1:1 chat with no topic awareness (legacy/DM mode).
   */
  UNIT_TOPIC_MAP?: string;

  /** The ENIG HQ Supergroup's chat id (negative number). Required for two-stream architecture. */
  TELEGRAM_GROUP_CHAT_ID?: string;

  /** The Workspace stream topic message_thread_id in ENIG HQ Supergroup. */
  WORKSPACE_TOPIC_ID?: string;

  /** The Operations stream topic message_thread_id in ENIG HQ Supergroup. */
  OPERATIONS_TOPIC_ID?: string;

  /** The Tasks stream topic message_thread_id in ENIG HQ Supergroup: every message there goes to the Operations Unit's Task Manager Hat (Martin, 2026-12-08). */
  TASKS_TOPIC_ID?: string;

  /**
   * ENIG's morning brief schedule (src/morningBrief.ts). IANA time zone,
   * local hour 0-23 from which the day's brief is due, and comma-separated
   * three-letter weekdays (Mon,Tue,...). Any missing/invalid value disables
   * the brief rather than guessing a schedule.
   */
  MORNING_BRIEF_TIMEZONE?: string;
  MORNING_BRIEF_HOUR?: string;
  MORNING_BRIEF_DAYS?: string;

  /** Shared secret for the Gmail-polling Apps Script -> /email/webhook. */
  EMAIL_WEBHOOK_SECRET?: string;

  /**
   * The Notion webhook subscription's verification token, used as the HMAC
   * key for validating the X-Notion-Signature header on every event
   * delivery to /notion/webhook (see notionWebhook.ts). Notion issues this
   * token during the one-time verification handshake when the subscription
   * is first created in the Notion integration dashboard -- it must be
   * copied from there into this secret (`wrangler secret put
   * NOTION_WEBHOOK_SECRET`) by hand; nothing in this codebase creates,
   * registers, or modifies the actual Notion subscription. Unset means the
   * webhook endpoint fails closed (rejects every event) rather than
   * accepting unverified deliveries.
   */
  NOTION_WEBHOOK_SECRET?: string;

  /**
   * Tavily search API key -- the trusted runtime configuration for the
   * ONE enabled provider behind the shared search Tool
   * (src/runtime/research/webSearch.ts; canonical specification: ENIG HQ /
   * 6. Tools > Search). Optional -- unset means every search invocation
   * reports `provider_unavailable` (research stays closed-book over
   * supplied context; lead discovery reports the unavailability honestly)
   * rather than failing or silently returning empty results; never a
   * required secret for the rest of the runtime. Provider selection is
   * code-level trusted configuration: no caller, Hat, or Skill can choose
   * a provider or supply credentials.
   */
  TAVILY_API_KEY?: string;

  /**
   * Search fallback providers (BD-15, issue #338; Martin's choice 14 Nov
   * 2026: Exa then Serper, Brave excluded). A fallback is used only when it
   * is EXPLICITLY ENABLED in `SEARCH_FALLBACK_PROVIDERS` (a comma list, e.g.
   * "exa,serper"), has its key secret set, and has a monthly budget
   * (src/runtime/research/searchProviders.ts). Unset means Tavily alone, as
   * before. Never selectable by a caller, Hat or Skill.
   */
  EXA_API_KEY?: string;
  SERPER_API_KEY?: string;
  SEARCH_FALLBACK_PROVIDERS?: string;
  /**
   * Monthly request budgets per search provider, each kept below the
   * provider's free allowance so nothing is ever charged. Tavily and Serper
   * have code defaults; Exa has none and stays ineligible until this is set
   * from Martin's own Exa dashboard.
   */
  SEARCH_MONTHLY_BUDGET_TAVILY?: string;
  SEARCH_MONTHLY_BUDGET_EXA?: string;
  SEARCH_MONTHLY_BUDGET_SERPER?: string;

  /**
   * Web page read fallback readers (canonical spec "Web page read", Martin
   * 15 Nov 2026): a comma list of "jina_reader", "tavily_extract". Direct
   * fetch is always first and free. Jina needs JINA_API_KEY; its monthly
   * budget defaults below its one-time free grant (override with
   * PAGE_READ_MONTHLY_BUDGET_JINA). Tavily Extract shares Tavily's search
   * budget. See src/runtime/research/webPageRead.ts.
   */
  PAGE_READ_FALLBACK_READERS?: string;
  JINA_API_KEY?: string;
  PAGE_READ_MONTHLY_BUDGET_JINA?: string;

  /**
   * Free-tier AI provider fallback keys (src/ai/openaiCompatible.ts),
   * all optional -- added after Cloudflare Workers AI's daily quota
   * exhaustion blocked every AI-driven Hat/Unit at once. Each is a no-op
   * in the provider fallback chain unless its own key is set; none
   * widens what's allowed at client_confidential (see dataBoundary/
   * policy.ts) -- they're fallback for the same business_sensitive-and-
   * below tier Workers AI already serves.
   */
  NVIDIA_NIM_API_KEY?: string;
  GROQ_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  /** Cerebras Cloud -- same fallback tier as the other OpenAI-compatible providers above. */
  CEREBRAS_API_KEY?: string;
  /** Google AI Studio (Gemini) -- same fallback tier as the other OpenAI-compatible providers above. */
  GEMINI_API_KEY?: string;
  /** SambaNova Cloud -- same fallback tier as the other OpenAI-compatible providers above. */
  SAMBANOVA_API_KEY?: string;

  /**
   * Turso fallback database for the KV-primary/Turso-secondary
   * coordination-state store (src/kvStore.ts, Section 5B). Optional: unset
   * means every kvStore operation is an exact passthrough to STATE_KV.
   * TURSO_AUTH_TOKEN is a Cloudflare Secret (never committed, see
   * wrangler.toml's secrets comment block).
   */
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
}

export type Unit =
  | "Sales"
  | "Marketing"
  | "Business Development"
  | "Finance"
  | "Strategy"
  | "Creative & Design"
  | "Operations";

export type QualificationAssessment = "Satisfied" | "Not Satisfied" | "Insufficient Evidence";

export interface QualificationConditionResult {
  condition:
    | "within_specialization"
    | "allows_diagnosis_first"
    | "commercial_value_evidence"
    | "open_to_ballpark_amount_and_time"
    | "ready_to_commit_required_resources";
  evidence: string;
  assessment: QualificationAssessment;
}

/**
 * Distinguishes how a commercial number was arrived at, per the Commercial
 * Value & Pricing Operating Model's Section 3 (Value-at-Stake Assessment).
 * An assumption is never equivalent to measured or client-estimated
 * evidence -- callers must not treat it as satisfying an evidence
 * requirement on its own.
 */
export type EvidenceType = "directly_measured" | "client_estimated" | "derived" | "assumption";

/**
 * A single commercial-value figure, expressed as a range where precision
 * isn't warranted (per the model's "a value-at-stake range is preferable
 * to false precision"). Used for both value-at-stake and cost-of-inaction
 * figures -- same shape, same evidentiary discipline.
 */
export interface ValueAtStake {
  /** A single point figure, when the evidence supports one rather than a range. */
  value?: number;
  low?: number;
  high?: number;
  currency?: string;
  /** The period this figure applies over, e.g. "annual", "6-12 months". */
  period?: string;
  evidenceType?: EvidenceType;
  /** Who/what this figure is attributable to, e.g. "client-stated (Comfort, call 2026-09-20)". */
  source?: string;
  evidenceQuality?: string;
  assumptions?: string;
  limitations?: string;
}

/**
 * Structured commercial-value evidence captured during Sales discovery, per
 * the Commercial Value & Pricing Operating Model. This is the pricing
 * basis Finance judges against -- investment tolerance is deliberately
 * NOT part of this structure (see WorkState.investmentToleranceContext).
 */
export interface CommercialEvidence {
  /** What the problem is costing, or could cost if unresolved -- free text, may be qualitative. */
  financialConsequence?: string;
  valueAtStake?: ValueAtStake;
  costOfInaction?: ValueAtStake;
  /** The specific revenue stream or opportunity the problem/value connects to. */
  affectedRevenueOrOpportunity?: string;
  desiredMeasurableOutcome?: string;
  /** Any material uncertainty about the evidence as a whole, beyond what's captured per-figure. */
  uncertainty?: string;
}

/**
 * A client's stated investment range or boundary -- per the Commercial
 * Value & Pricing Operating Model Section 7, this is a scope/fit sanity
 * check only. It is NEVER part of CommercialEvidence and must never be
 * used, by Sales or Finance, as the pricing basis or as a substitute for
 * value-at-stake evidence. Carried through the Handoff as context only.
 */
export interface InvestmentToleranceContext {
  low?: number;
  high?: number;
  currency?: string;
  period?: string;
}

/**
 * The commercial baseline preserved once an intervention is approved, per
 * the Commercial Value & Pricing Operating Model Section 8 (Measurement
 * Baseline) -- so the same evidence used to justify the intervention can
 * later support measurement without re-litigating attribution.
 */
export interface MeasurementBaseline {
  baselineMetric?: string;
  baselineValue?: string;
  baselinePeriod?: string;
  source?: string;
  evidenceQuality?: string;
  targetOutcome?: string;
  measurementPeriod?: string;
  assumptions?: string;
  limitations?: string;
}

export interface QualificationResult {
  conditions: QualificationConditionResult[];
  overall: "Qualified" | "Not Qualified" | "More Information Required";
}

export interface Quote {
  price: number;
  /**
   * The currency Finance's own judgment quoted the price in (e.g. "GHS",
   * "USD") -- read verbatim from the AI's structured judgement, never
   * assumed or hardcoded. Optional only for backward compatibility with a
   * quote parsed from a legacy "$<amount>"-formatted Handoff record that
   * predates currency being carried explicitly.
   */
  currency?: string;
  rationale: string;
}

export interface PendingApproval {
  kind:
    | "entity_match"
    | "matter_match"
    | "lead_to_prospect"
    | "proposal_draft"
    | "revision_feedback";
  summary: string;
  payload?: unknown;
}

/**
 * The explicit, typed evidence that Martin personally approved one specific
 * governed mutation of one specific Work item (ENIG Operating Model,
 * ACCESS; see src/access.ts, which is the only thing that verifies one).
 *
 * WHY THIS EXISTS, AND WHAT IT REPLACES: approval used to be reachable as
 * ambient mutable state on the WorkSession -- a flag that any later code
 * anywhere in the same session could read, so "was this approved?" was a
 * question about session-wide mood rather than about the mutation actually
 * about to happen. An ApprovalProof is the opposite: a value minted at the
 * single moment a *verified* approval callback consumes its staged
 * approval, and passed explicitly down the call stack to the one governed
 * mutation it authorizes. It is never stored on WorkState, never read back
 * out of ambient state, and cannot outlive the call it was threaded
 * through.
 *
 * The five fields are the whole authorization claim, and all five are
 * checked by src/access.ts against the resolved Action and the resolved
 * mutation target:
 *   - workId -- the exact Work item Martin approved. A proof for one Work
 *     never authorizes another.
 *   - actionName -- the exact resolved Action the approval was for.
 *   - targetDataSourceId -- the exact governed source the approval covers.
 *     This is what makes "an approval for HANDOFFS must never authorize an
 *     update to MATTERS/ENTITIES/PROPOSALS" mechanically true rather than
 *     a convention.
 *   - approvalToken -- an unguessable value generated at mint time, checked
 *     for presence and shape by src/access.ts. It is NOT the replay barrier
 *     and must not be described as one: the real replay protection is that
 *     the staged approval is consumed as the proof is minted, so a replayed
 *     Telegram callback finds nothing left to consume and never reaches
 *     minting at all. The token is the proof's own identity for the audit
 *     trail, not a nonce checked against a consumed-value store.
 *   - approvedAt -- when Martin actually approved, for the audit trail.
 */
export interface ApprovalProof {
  workId: string;
  actionName: string;
  targetDataSourceId: string;
  approvalToken: string;
  approvedAt: string;
  /**
   * The exact external Tool Operation this proof authorizes -- present
   * exactly when it authorizes an EXTERNAL Tool mutation rather than a
   * Notion write, in which case `targetDataSourceId` is the
   * `EXTERNAL_TOOL_TARGET` marker (src/access.ts) and the external resource
   * is bound here instead.
   *
   * The binding exists because a Notion data-source id must never stand in
   * for an external target: a Notion-bound proof (no `toolOperation`) can
   * therefore never authorize a Tool mutation, and a Tool-bound proof can
   * never satisfy a Notion write, whose check still compares
   * `targetDataSourceId` against the real governed source. Every field is
   * compared by verifyExternalToolProof (src/access.ts); a proof either
   * wholly authorizes this exact operation on this exact resource or it
   * authorizes nothing.
   */
  toolOperation?: {
    toolId: string;
    operationId: string;
    targetResourceId: string;
  };
}

/**
 * THE durable record of one external Tool operation this Work has initiated
 * (ENIG Operating Model: Work owns the persisted execution state; Tool
 * Registry durable-recovery contract, src/runtime/toolRegistry.ts).
 *
 * Why a record instead of an argument: `ToolInvocationRequest.prior_outcome`
 * is a function argument -- it survives a retry within one call chain, but a
 * process interruption between the remote provider accepting a mutation and
 * ENIG persisting its result destroys it. This record closes that window: it
 * is written to the Work's own Durable Object storage (WorkState below, one
 * WorkSession per Work) BEFORE the first protected external effect, and
 * updated with the verified outcome -- or the honest failure/uncertainty
 * state -- immediately after. On resumption the invocation boundary reads it
 * back and reconciles an uncertain operation before anything may run again.
 *
 * `status: "in_progress"` means exactly "the intent is durable; no outcome
 * has been" -- the interruption window itself. It is never a success, never
 * a failure, and never a licence to retry: the boundary reconciles it
 * against the provider first.
 *
 * The record never carries the operation input, document content, OAuth
 * tokens or any credential -- only operation identity, the trusted target,
 * the outcome and the remote resource id needed for reconciliation.
 */
export interface ExternalToolOperationRecord {
  /** The Work that owns this operation -- always the WorkState it is stored on. */
  work_id: string;
  tool_id: string;
  operation_id: string;
  /** The operation contract version this attempt ran under; a mismatch on resumption fails closed. */
  version: string;
  /** The trusted resolved target the attempt was authorized against (src/runtime/toolRegistry.ts resolveTarget). */
  target_resource_id: string;
  /** `in_progress` (intent persisted, outcome not yet) or one of the canonical terminal outcome states. */
  status: "in_progress" | import("./runtime/toolRegistry").ToolOutcomeState;
  /** The persisted outcome, present exactly when `status` is terminal. */
  outcome?: import("./runtime/toolRegistry").ToolInvocationOutcome;
  /** The remote resource, when one is known -- carried so a later attempt reconciles instead of duplicating. */
  remote_resource?: { document_id?: string; url?: string };
  /** When this record was last written. */
  updatedAt: string;
}

export interface WorkState {
  workId: string;
  chatId: number;
  threadId?: number;
  unit?: Unit;
  hat?: string;
  /**
   * The authoritative resolved Action this Work item is an instance of --
   * the runtime operation the Worker is currently performing (ENIG
   * Operating Model: Work is the concrete instance of an Action being
   * performed; Work owns "resolved Action identity").
   *
   * Recorded, never asserted: it is written once at Work creation/dispatch
   * by the code that dispatched the Work, and thereafter only advanced by
   * the code that legitimately performs a different registered operation on
   * this Work -- exactly as `stage` and `awaiting` are. It is never
   * supplied by a call site as part of an authorization claim, and never
   * inferred from whichever Unit/Hat happens to be running.
   *
   * src/access.ts reads the Action from here (via `workSessionContext(state)`)
   * rather than from anything a caller passes, so a call site cannot
   * downgrade an operation by naming a laxer Action. A caller MAY pass
   * `assertedActionName` purely as a cross-check; a conflict with this
   * field fails closed rather than resolving to either value.
   *
   * Absent only for genuinely action-less Work (the standalone Google
   * Workspace control Work in googleOAuth.ts). Access treats an absent
   * action on a business-object write as a denial, never as "un-gated".
   */
  actionName?: string;
  stage: string;
  awaiting?:
    | "call_notes"
    | "proposal_feedback"
    | "entity_pick"
    | "matter_pick"
    | "intervention"
    | "value_context_more"
    | "quote_redo_reason"
    | "matter_redo_reason"
    | "entity_redo_reason"
    | "marketing_feedback"
    | "marketing_clarification"
    | "strategy_clarification"
    | "strategy_feedback"
    | "strategy_refinement_reason"
    | "strategy_discussion"
    | "strategy_direct_request_matter"
    | "finance_direct_request_matter"
    | "finance_direct_request_context"
    | "sales_proposal_revision"
    /** A research brief waiting for Martin's topic, answer or correction (src/runtime/operatorResearch.ts): a Martin-started research Work (owned by no Unit or Hat), or a Hat's deep-research brief on its own Work. */
    | "operator_research_reply"
    /**
     * Set when a comment on a Proposal's Google Doc could not be classified
     * (ambiguous, mixed, malformed or failed classification): neither the
     * formatting path nor the revision path may run, so the Work waits for
     * Martin's Telegram reply, which re-classifies the SAME comment with his
     * clarification and routes it exactly once. `pendingProposalDocClarification`
     * carries the bindings (comment, document, Proposal, version, text).
     */
    | "proposal_doc_clarification"
    /**
     * Set when a Business Development qualify_* action (any of the three
     * Hats' qualify_opportunity/qualify_partnership/qualify_growth_opportunity)
     * returns Held -- an "internal" consequence action pausing on missing
     * evidence, never an approval gate (see actionRegistry.ts's
     * consequence/approval separation). Resumed by supplying the missing
     * evidence in reply; bdOpportunity below carries what was already
     * gathered.
     */
    | "bd_opportunity_evidence_gap"
    /** Task Manager: Martin tapped ✏️ on a task draft and is sending the corrected wording. */
    | "task_edit"
    /** Task Manager: the guided add is waiting for Martin's answer to one question (name, due date, priority, category or comments). */
    | "task_field"
    /** Task Manager: Martin is editing the text of a hand-off card. */
    | "handoff_text";
  createdAt: string;
  updatedAt: string;

  enquiryText?: string;
  /**
   * How this work item originated. "inbound_enquiry" is set by Sales's
   * handleIncomingEnquiry and carried onto the Sales -> Finance Handoff's
   * Reason so Finance has that context, required (fail-closed, never
   * defaulted) before that Handoff may be created. "outbound_outreach"
   * exists for a work item originating from proactive outreach (e.g. off
   * the back of an approved Lead Opportunity) but nothing sets it yet.
   * "direct_request" is set by a Unit's own handleDirectRequest for work
   * Martin originates directly in Cowork chat rather than via an upstream
   * Handoff (see strategy.handleDirectRequest).
   *
   * "handoff_pickup" is set only by a Unit's own Handoff pickup handler, at
   * the moment it has actually claimed the Handoff it was discovered for --
   * the pickup is then the provenance fact and not a claim a caller can
   * assert (Sales's handleCallNotesHandoffPickup is the current setter). It
   * is deliberately NOT "direct_request": that value means the work was
   * originated directly in chat "rather than via an upstream Handoff", so
   * using it for a Handoff-origin session would record the opposite of what
   * happened -- and would carry the wrong attestation consequence
   * downstream, where "direct_request" is the exemption from source-boundary
   * attestation and every Handoff-originated work item must still attest.
   *
   * Exactly four values, no others; handleInterventionText's provenance gate
   * rejects anything outside this set rather than trusting a truthy string.
   */
  entryType?: "inbound_enquiry" | "outbound_outreach" | "direct_request" | "handoff_pickup";
  /**
   * Structured commercial-value evidence extracted from enquiry text/call
   * notes during discovery, per the Commercial Value & Pricing Operating
   * Model -- the pricing basis carried to Finance via the Handoff. Set by
   * handleCallNotes's extraction step; deterministically validated (never
   * taken on the AI's own say-so) before it can satisfy the
   * commercial_value_evidence qualification condition.
   */
  commercialEvidence?: CommercialEvidence;
  /**
   * Client-stated investment range/boundary -- context only. See
   * InvestmentToleranceContext's doc comment: never the pricing basis,
   * never a substitute for commercialEvidence.
   */
  investmentToleranceContext?: InvestmentToleranceContext;
  /**
   * The commercial baseline preserved once Lead->Prospect is approved, for
   * later measurement per the operating model's Section 8. Set once from
   * commercialEvidence at qualification time and carried onto the Matter
   * record; not re-derived downstream.
   */
  measurementBaseline?: MeasurementBaseline;
  entityId?: string;
  /** Human-readable Entity name -- only ever populated by a Unit that has legitimately resolved the real identity (Sales). Never overload this with a token. */
  entityName?: string;
  matterId?: string;
  /**
   * Set once this Work's `matterToken` has been looked up and found to
   * resolve to NO real Matter (an unbound placeholder such as "M-UNBOUND",
   * or a token whose Matter no longer exists). It is the negative cache for
   * that lookup, not a Matter identity: it stops WorkSession.save from
   * re-querying the same dead token on every save, and it means this Work
   * never gets a `matter_current_work` continuation pointer (see
   * src/matterContinuation.ts). A transient read failure is deliberately
   * NOT recorded here -- those retry on the next save.
   */
  matterIdUnresolved?: boolean;
  /** Human-readable Matter name -- only ever populated by a Unit that has legitimately resolved the real identity (Sales). Never overload this with a token. */
  matterName?: string;
  /**
   * The opaque Entity token (e.g. "ENT-28") this work item operates under.
   * Units that operate on Handoffs only (Strategy, Finance) never
   * learn a real Entity name at all, per the closed-context contract in
   * dataBoundary/policy.ts -- this is the identity they actually have, and
   * is what must be used in any Handoff field or Telegram message they
   * produce. Distinct from entityName, which some of those Units'
   * discovery code previously (incorrectly) overloaded to hold this same
   * token -- see the centralized Handoff writer (src/handoffWriter.ts).
   */
  entityToken?: string;
  /** The opaque Matter token (e.g. "MAT-20") this work item operates under. See entityToken's doc comment -- same semantics, Matter side. */
  matterToken?: string;
  handoffId?: string;
  callNotes?: string;
  qualification?: QualificationResult;
  proposedIntervention?: string;
  proposalDraft?: string;
  proposalRevisionCount?: number;
  pendingApproval?: PendingApproval;
  candidateEntities?: { id: string; name: string }[];
  candidateMatters?: { id: string; name: string }[];
  blockedReason?: string;

  /**
   * Durable records of the external Tool operations this Work has initiated
   * (src/runtime/toolRegistry.ts's durable-recovery contract), keyed by
   * `<operation_id>|<target_resource_id>` -- the stable operation identity
   * for this Work. Written to the Work's own Durable Object storage in two
   * places only: an `in_progress` intent BEFORE the first protected external
   * effect, and the terminal outcome immediately after. On resumption the
   * invocation boundary reads this back, so an interrupted operation is
   * reconciled against the provider (or held unverified) and never blindly
   * retried, and a verified success is returned as-is instead of repeated.
   *
   * Deliberately free of input, document content, tokens and credentials --
   * see ExternalToolOperationRecord. Absent until this Work performs its
   * first external operation.
   */
  externalOperations?: Record<string, ExternalToolOperationRecord>;

  /**
   * Compact research checkpoints for this Work, keyed by research job id
   * (BD-15, canonical Search spec research_continuation). Written through the
   * same durable flush as `externalOperations` (src/runtime/workPersistence.ts)
   * so a resumed research job never repeats completed searches. Holds the
   * approved question, plan, per-search statuses and references into the
   * Search Tool's result cache -- never evidence payloads or conversation.
   */
  researchCheckpoints?: Record<string, import("./runtime/research/types").ResearchCheckpoint>;

  /**
   * Martin-started research on this Work (/research, /deep_research --
   * Build Decision, 15 Nov 2026). Present only on a Work that IS such a
   * research job: one owned by no Unit or Hat, run under the bounded
   * operator_research Access context (src/runtime/operatorResearch.ts).
   */
  operatorResearch?: import("./runtime/operatorResearch").OperatorResearchState;

  /**
   * A proposed new Matter's drafted title + stated need, shown to Martin
   * for approval before the record is created — per the Sales AI Project
   * Instructions' Matter identification rule ("pass through the applicable
   * creation authorization gate before creating the Matter record").
   */
  matterDraft?: { name: string; statedNeed: string };

  /**
   * A proposed new Entity's drafted fields, shown to Martin for approval
   * before the record is created — per the same Universal Role Contract
   * rule ("Drafted content...shown in chat for approval before being
   * written to Notion") applied to Matter creation above.
   */
  entityDraft?: { name: string; email: string; phone: string; type: string };

  /** Marketing's slice of this Work's state (task text, draft, pending transition and spend action) -- see MarketingWorkState. */
  marketing?: import("./units/marketing/marketingState").MarketingWorkState;

  /** Strategy's slice of this Work's state -- see StrategyWorkState. */
  strategy?: import("./units/strategy/strategyState").StrategyWorkState;

  /** Business Development's slice of this Work's state -- see BusinessDevelopmentWorkState. */
  bd?: import("./units/businessDevelopment/businessDevelopmentState").BusinessDevelopmentWorkState;

  /** Finance's slice of this Work's state -- see FinanceWorkState. */
  finance?: import("./units/finance/financeState").FinanceWorkState;

  /** Operations's slice of this Work's state -- see OperationsWorkState. */
  operations?: import("./units/operations/operationsState").OperationsWorkState;

  /** Sales's slice of this Work's state -- see SalesWorkState. */
  sales?: import("./units/sales/salesState").SalesWorkState;

  /**
   * The live status checklist of this Work's current run, shown in one
   * Workspace message edited in place (see src/runtime/workStatus.ts):
   * the Hat it is labelled with, a header, the steps done, and the step
   * running now. Cleared when the run reports its final line.
   */
  workStatus?: import("./runtime/workStatus").WorkStatus;
  /** The Telegram message id of that status message. */
  workStatusMessageId?: number;

  /**
   * Controlled Google Workspace action proposed by a Hat, awaiting explicit Martin approval.
   */
  pendingGoogleAction?: import("./googleOAuth").PendingGoogleAction;

  /**
   * The shared output-delivery flow (src/outputDelivery.ts, Martin's
   * decision 2026-11-17): once any Hat's output is approved, this holds the
   * exact approved output text so the shared save feature can offer to file
   * it as a Google Doc. It is set ONLY from a Hat's own approval-success
   * point (never from text parsing or AI output), and the text is
   * token-checked (the same identity check as the Sales Doc path) before it
   * is shown or created. The creation runs through the Tool Registry
   * (`google_docs.create_and_verify`) under the one shared Access rule; the
   * ApprovalProof is minted from Martin's final picker-confirmation tap and
   * bound to the exact folder he picks. Cleared when the flow is consumed,
   * cancelled, or superseded by a newer approved output.
   */
  /**
   * A new piece of work Martin asked to start from this one (the post-approval
   * "Next: hand this to <Hat>?" Yes). The session starts it as a NEW Work for
   * that Hat, in the same chat/thread, and clears this field -- a finished
   * Work is never reopened under another Hat (its Result review stays its own).
   */
  followOnWork?: { hat: string; text: string };

  outputDelivery?: {
    /** The exact approved output text, token-checked before storage. */
    text: string;
    /** A short human label for the artifact (e.g. the Action name or proposal id). */
    title: string;
    /** When this approved output was captured. */
    capturedAt: string;
    /** Martin tapped "Approve and save to Google Drive": open the picker at once instead of offering. */
    saveRequested?: boolean;
  };

  /**
   * The target Martin selected but has NOT yet confirmed in the interactive
   * Google Docs Tool Registry SMOKE flow (src/googleDocsSmokeFlow.ts): the
   * authorized account and the disposable Drive folder, held until he presses
   * the explicit smoke confirmation. This is a smoke-flow discriminator
   * carried in Work state alongside the same `smoke: true` flag on every
   * staged opaque option, so smoke selections structurally cannot fall into
   * the normal document-creation path -- `pendingGoogleAction` is never set
   * on the smoke path, and `handleGoogleActionApproval` reads only that
   * field. Cleared when the confirmation is consumed (run, cancelled, or
   * refused) so the same confirmation can never be replayed.
   */
  pendingSmokeSelection?: {
    accountIdentifier: string;
    folderId: string;
    folderName: string;
    createdAt: string;
  };

  /**
   * Generic, display-only descriptor of whatever approval-gated action is
   * currently pending on this WorkSession (if any) -- set alongside the
   * domain-specific pending field above (pendingLeadOpportunity,
   * pendingGoogleAction, entityDraft, etc.) by every propose site, so
   * /sessions can show a meaningful label and resurface the exact original
   * message+buttons if Martin's approval message is missed or dismissed.
   *
   * This is NEVER the authority for whether an action may still execute --
   * that remains each domain-specific pending field, checked by its own
   * resolve handler. pendingActionSummary is purely "what to redisplay if
   * asked," not a second source of truth.
   */
  pendingActionSummary?: PendingActionSummary;

  /**
   * Transient one-shot signal, NOT a persistent pending-approval field: set
   * by a Hat handler that just successfully queued a Handoff (createHandoff
   * succeeded and its Telegram confirmation was sent) to tell the caller
   * (router.ts / index.ts, running in the Worker's own isolate, never the
   * WorkSession Durable Object itself -- see checkHandoffs.ts's
   * runCheckHandoffs doc comment for why) to trigger the existing
   * /checkhandoffs continuation immediately, in this same chat/thread,
   * instead of waiting for the next scheduled discovery cycle. Reset to
   * false at the start of every WorkSession.execute() call (session.ts) so
   * a stale true from an earlier, unrelated call can never leak into a
   * later one -- true only ever reflects "the handler that just ran, in
   * this exact call, queued a Handoff."
   */
  pendingHandoffAutoCheck?: boolean;

  /**
   * Result review lifecycle state (BD-8). Work owns generic enforcement;
   * Actions declare their expected Result and completion criteria on their
   * own manifests (loaded live from the registered Action, never
   * hard-coded). A SUCCESSFUL closure requires the declared contract, a
   * hash-bound independent Checker verdict over the exact evidence, and
   * Martin's separate hash-bound Result approval -- and is refused, with
   * the reason kept visible, until all three hold. Work itself is not
   * paused meanwhile: execution continues and cancellation (`/cancel`) and
   * explicit non-success closure are unaffected.
   */
  resultReview?: ResultReviewState;
}

/**
 * Generic descriptor for an approval-gated action awaiting Martin's
 * decision, used to make any pending approval discoverable and
 * re-actionable via /sessions regardless of which Hat/Unit proposed it.
 * See WorkState.pendingActionSummary.
 */
export interface PendingActionSummary {
  /** Short human-readable label for the /sessions list row, e.g. "Opportunity: Acme Co". */
  label: string;
  /** The exact original message text, resent verbatim if this item is resurfaced. */
  message: string;
  /** The exact original inline keyboard, resent verbatim if this item is resurfaced. */
  buttons: InlineButton[][];
  /** When this approval was first proposed -- used for backlog-age reporting only. */
  createdAt: string;
}

export interface SessionSummary {
  workId: string;
  unit?: Unit;
  hat?: string;
  stage: string;
  /**
   * Display label for /sessions -- SAFE VALUES ONLY: canonical token
   * references (`ENT-<n>` / `MAT-<n>`) or fixed generic metadata
   * ("pending approval", "(new)"), produced solely by
   * sessionsIndex.ts deriveSessionLabel and re-derived for EVERY entry on
   * every save (sanitizeSessionsIndex). Human-readable names, enquiry text
   * and free-text approval labels are never stored here: this value is
   * coordination state that may fall back to Turso (Option 1 boundary).
   */
  label: string;
  updatedAt: string;
  /** Whether this work item currently has a pendingActionSummary -- drives sessions_index's bounded pending/general pool split. */
  hasPendingApproval?: boolean;
  /**
   * The Matter page id this Work belongs to, when known -- carried so the
   * runtime's derived Matter -> current Work index can read resumability
   * from the index it already maintains (src/matterContinuation.ts) instead
   * of reading every candidate WorkSession. Runtime KV only: this is a
   * derived pointer, never Matter state, and it is never written to the
   * Matter Business Object in Notion.
   */
  matterId?: string;
  /**
   * The Work's canonical Entity token (e.g. "ENT-7") when it has one --
   * the safe display reference the label is derived from. A reference for
   * display only: never authorization, never Work identity (workId is the
   * execution reference), and only stored when it matches the canonical
   * token shape.
   */
  entityToken?: string;
  /** The Work's canonical Matter token (e.g. "MAT-20") -- same semantics as entityToken, Matter side. */
  matterToken?: string;
}

/**
 * One reference to the evidence a Result rests on. The evidence SET is
 * carried inside the Checker verdict and hashed into it (src/resultReview.ts),
 * so a verdict can never be reinterpreted as covering a different set.
 */
export interface ResultReviewEvidenceRef {
  kind: string;
  ref: string;
  note?: string;
}

/**
 * A Checker verdict over one exact Result-review snapshot (BD-8 condition 2).
 *
 * `verdictHash` is a SHA-256 over the canonical text of THIS Work's id, its
 * declared expected Result, its completion criteria, this exact evidence set,
 * the outcome and the reason (src/resultReview.ts recomputes it at gate time).
 * A verdict whose hash no longer matches the current snapshot -- because the
 * Work, the Result, the criteria or the evidence changed after it was
 * recorded -- is refused fail-closed; it is bound to what was checked and to
 * nothing else.
 *
 * `checkerId` is the recorded identity of who performed the check. The gate
 * enforces it be distinct from the Work's recorded performer (Action and Hat)
 * as the minimum mechanical check; it is NOT proof of organizational
 * independence, which remains an unresolved governance rule (see
 * docs/enig-operating-model.md, Open questions).
 */
export interface ResultReviewCheckerVerdict {
  checkerId: string;
  outcome: "passed" | "failed";
  reason?: string;
  checkedAt: string;
  evidenceRefs: readonly ResultReviewEvidenceRef[];
  verdictHash: string;
}

/**
 * Martin's Result approval (BD-8 condition 3), recorded only by the verified
 * staged-approval consumption path (src/resultReview.ts) -- never by a field
 * a caller wrote by hand.
 *
 * `reviewHash` is a SHA-256 over the exact snapshot Martin approved: this
 * Work's id, its declared expected Result, its completion criteria, and the
 * verdictHash of the Checker verdict in force at that moment. The gate
 * recomputes it at closure time, so an approval never survives a change to
 * what was approved. Like the Call Notes `record_approval` attestation, this
 * is procedural assurance (a bound claim recorded through the sanctioned
 * path), not cryptographic proof of the human approval event.
 *
 * `token` identifies this approval for the audit trail; the replay barrier is
 * the consumption of the staged approval it was minted from, exactly as for
 * ApprovalProof -- the same discipline, never a nonce store.
 */
export interface ResultReviewApproval {
  approver: "martin";
  token: string;
  approvedAt: string;
  reviewHash: string;
  /**
   * How Martin's Result approval was given: his own tap on the Result review
   * card ("result_card", the default when absent), or his approval of the
   * exact output being the last step of the Work, recorded as evidence and
   * checked by the Checker ("output_approval", Martin's decision 2026-11-14).
   */
  via?: "result_card" | "output_approval";
}

/**
 * A Result approval staged for Martin's decision, presented with the exact
 * snapshot under review. Consumed (cleared) the moment the verified
 * `resultreview` callback records the decision, so a replayed button finds
 * nothing left to consume. `token` binds the button to THIS staged card.
 */
export interface PendingResultReviewApproval {
  token: string;
  reviewHash: string;
  createdAt: string;
}

/**
 * Result review lifecycle state (BD-8), owned and enforced generically by
 * Work (src/resultReview.ts). The contract fields are loaded live from the
 * Work's registered Action (never hand-written here); the checker verdict and
 * the approval are recorded only through the sanctioned recorders, and both
 * are hash-bound to this exact Work, Result, criteria and evidence.
 */
export interface ResultReviewState {
  expectedResult?: string;
  completionCriteria?: readonly string[];
  /** Copied from the Action's declaration (ActionDefinition.outputApprovalClosesWork). */
  outputApprovalClosesWork?: boolean;
  /**
   * Evidence the producing Unit recorded for THIS Result at the moment it
   * produced it (src/resultReview.ts's `recordResultEvidence` -- the only
   * sanctioned way evidence enters WorkState). The Machinery Worker
   * verification (src/runtime/resultVerification.ts) judges the declared
   * criteria against exactly this set; the set is hashed into the verdict,
   * so evidence recorded after a verdict cannot silently backfill it.
   */
  evidence?: readonly ResultReviewEvidenceItem[];
  /** The independent Checker's ADVISORY assessment (Martin's decision, 2026-11-14): never required for closure, never blocks. */
  checker?: ResultReviewCheckerVerdict;
  /** The Checker's advisory second opinion on the draft (src/runtime/advisoryAssessment.ts). */
  assessment?: ResultReviewAssessment;
  /**
   * The latest Result-approval request card (ENIG #370, 2026-11-16): when it
   * was staged, and whether Telegram actually delivered it. Kept after
   * Martin's decision consumes the staged card, so delivery of the request is
   * always a separate fact from his decision. A card never delivered is not
   * left staged (failedReason is set and Re-check can stage it again).
   */
  approvalRequest?: { stagedAt: string; deliveredAt?: string; failedReason?: string };
  approval?: ResultReviewApproval;
  pendingApproval?: PendingResultReviewApproval;
  gateStatus: "pending" | "blocked" | "passed";
  blockReason?: string;
  /**
   * The success stage this Work was refused FROM when the gate flipped it
   * into `result_review_blocked`, remembered so Martin's recorded Result
   * approval can restore it (the stage a Work closes at is a success stage,
   * and a blocked stage is deliberately not one -- see
   * RESULT_REVIEW_BLOCKED_STAGE in src/resultReview.ts).
   */
  preBlockStage?: string;
  /**
   * A successful Handoff closure the Result review gate refused, kept with
   * the exact payload the Unit's handler supplied so the lifecycle can
   * complete it the moment the review is satisfied (recorded by
   * closeHandoffOnResult; retried by WorkSession.save). Never invented --
   * it exists only when a real closure was actually refused.
   */
  pendingClosure?: { handoffId: string; resultNote: string };
  /**
   * The most recent Machinery Worker verification attempt (BD-13), recorded
   * for audit visibility: which exact snapshot it judged, what it recorded,
   * or why nothing could be recorded (fail closed). Procedural record, not
   * authority -- the verdict itself is what the gate consumes.
   */
  verificationAttempt?: { snapshotKey: string; outcome: "passed" | "failed" | "unavailable"; reason?: string; at: string };
}

/**
 * One piece of identifiable evidence a producing Unit recorded for its
 * Result (see ResultReviewState.evidence). `content` is the bounded
 * evidence text the Machinery Worker verification judges the declared
 * completion criteria against; `kind`/`ref`/`note` are what the verdict
 * hashes (src/resultReview.ts), so the recorded verdict can never be
 * reinterpreted as covering a different evidence set.
 */
/**
 * The independent Checker's ADVISORY assessment of a draft (Martin's decision,
 * 2026-11-14), sent to him after the draft. Never required, never blocking.
 * `outputHash` is the SHA-256 of the exact draft it assessed.
 */
export interface ResultReviewAssessment {
  checkerId: string;
  outputHash: string;
  assessedAt: string;
  assessment: string;
  concerns: string[];
  relevantToEnig: "yes" | "partly" | "no";
  relevantToClient: "yes" | "partly" | "no" | "not_applicable";
  recommended: "approve" | "redo" | "ask";
  note?: string;
}

export interface ResultReviewEvidenceItem {
  kind: string;
  ref: string;
  note?: string;
  content: string;
}
