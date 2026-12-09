import type { ProviderId } from "../ai/types";
import { isSemanticTaskId } from "./registry";
import type {
  BoundaryAuditEntry,
  BoundaryContext,
  BoundaryEvaluationResult,
  ContextSegment,
  DataTransformation,
  HandoffContextContract,
  HandoffContextEvaluationResult,
  OutboundDataPolicy,
  ProviderEligibilityRule,
  SemanticTaskId,
  SensitivityLevel,
} from "./types";

/**
 * Architect-authorized production task sensitivity classification.
 *
 * client_confidential marks every task that operates on a real client
 * identity or client-specific detail -- pre-tokenization enquiry text, an
 * Entity's real name, call notes about a specific client's situation, or
 * client-facing proposal content. pii_restricted marks the one task that
 * explicitly extracts raw contact details (name/email/phone) from an
 * enquiry. business_sensitive marks ENIG's own internal-operations tasks
 * (its own marketing planning) and finance.quote_judgment specifically --
 * lower than its sales.* siblings because the Entity/Matter token
 * data-boundary redesign made this call's context provably identity-free
 * (opaque tokens + sanitized business text only, never a real name).
 *
 * sales.commercial_evidence_extraction_handoff and sales.call_qualification_
 * handoff apply the same business_sensitive reasoning to only ONE of two
 * call sites that would otherwise share a single taskId: they're distinct
 * SemanticTaskIds from sales.commercial_evidence_extraction/sales.
 * call_qualification specifically so re-rating the token-safe Handoff-
 * pickup path (handleCallNotesHandoffPickup) never widens provider
 * eligibility for the still-raw live-chat path (handleCallNotes), which
 * keeps the original two client_confidential.
 */
export const PRODUCTION_TASK_SENSITIVITY: Readonly<Partial<Record<SemanticTaskId, SensitivityLevel>>> = {
  "routing.enquiry_classification": "client_confidential",
  "routing.marketing_specialization_check": "client_confidential",
  "chat.general_reply": "client_confidential",
  // Covers two AI calls: (1) classifying Martin's own free-text lookup
  // question (e.g. "what's in the Matters database?") into a fixed
  // {source, filter} shape -- that prompt never includes real fetched row
  // content, only the question itself and static schema metadata naming
  // the known sources -- and (2) the conversational reply grounded in the
  // live rows a matched lookup then fetches (dataLookup.ts's
  // runConversationalDataLookup), which DOES include real row content.
  // business_sensitive still covers both: Matters/Entity/Handoffs/
  // Proposals/Activity are pseudonymous operational records with no real
  // identity in them at all (per the Sept 2026 identity architecture
  // decision), and Leads' real Contact/Organisation fields are the same
  // publicly-sourced business information lead.discovery_signal_evaluation's
  // existing exemption already treats as non-confidential -- never ENIG's
  // confidential client/contact identity.
  "chat.data_lookup": "business_sensitive",
  "marketing.intake_classification": "business_sensitive",
  "marketing.hat_action_decision": "business_sensitive",
  // Task Manager (Martin, 2026-12-08): Martin's own task messages. Client
  // names may appear in them; the Outbound Data Gate still blocks contact
  // details, and a blocked call falls back to the no-AI path.
  "operations.hat_action_decision": "business_sensitive",
  "operations.task_draft": "business_sensitive",
  // Stage 3b (Martin, 2026-12-08): the text of a Sheet or Doc he links to.
  "operations.task_import": "business_sensitive",
  // Stage 4 (Martin, 2026-12-09): his open tasks, for "what should I do first?".
  "operations.task_prioritise": "business_sensitive",
  // Goal planning (2026-12-10): Martin's own goal text, same class as his other task messages.
  "operations.task_plan": "business_sensitive",
  // Weekly coaching note (2026-12-10): counts only, no task names.
  "operations.task_coach": "business_sensitive",
  // Hand-off routing (2026-12-10): the already-checked text of one task.
  "operations.task_route": "business_sensitive",
  "research.context_relevance": "business_sensitive",
  "research.protocol_selection": "business_sensitive",
  "research.plan_generation": "business_sensitive",
  "research.synthesis": "business_sensitive",
  "sales.enquiry_extraction": "pii_restricted",
  "sales.matter_summary_drafting": "client_confidential",
  "sales.call_prep_briefing": "client_confidential",
  "sales.commercial_evidence_extraction": "client_confidential",
  "sales.call_qualification": "client_confidential",
  // Split from their sales.commercial_evidence_extraction/sales.
  // call_qualification siblings specifically because those two are still
  // reachable from handleCallNotes's live-chat path (raw, pre-tokenization
  // enquiry/call-notes text) -- re-rating the shared taskId would have
  // made that raw path eligible for a real provider too. These _handoff
  // variants are used only by handleCallNotesHandoffPickup, fed
  // exclusively by the isolated Sales Executive project's already
  // de-identified call notes (Section 6A) -- same rationale as
  // finance.quote_judgment: the Entity/Matter token data-boundary
  // redesign makes this call's context provably identity-free.
  "sales.commercial_evidence_extraction_handoff": "business_sensitive",
  "sales.call_qualification_handoff": "business_sensitive",
  "sales.proposal_drafting": "client_confidential",
  "sales.proposal_revision": "client_confidential",
  "finance.quote_judgment": "business_sensitive",
  // Same rationale as finance.quote_judgment -- Strategy operates on
  // Entity/Matter token and the Handoff's own sanitized text, never
  // a real client identity.
  "strategy.diagnosis": "business_sensitive",
  "strategy.handoff_routing": "business_sensitive",
  // Same rationale -- operates only on the diagnosis already produced by
  // strategy.diagnosis (Entity/Matter token + sanitized text), never
  // a real client identity.
  "strategy.proposal_drafting": "business_sensitive",
  // Same rationale again -- Discuss reads only what the Strategy Work
  // already holds for the drafting call above (the sanitized
  // Entity/Matter token-bound strategyContext, Skill findings,
  // diagnosis and proposal) plus Martin's own question, never a real client
  // identity. Registered per Martin's explicit approval (2026-10-08).
  "strategy.proposal_discussion": "business_sensitive",
  // Strategy's composable-Skills diagnosis (ENIG Core Structure
  // v3.0; successor to LOG-845's specialist-Hat composition, whose Hats
  // are retired). Martin's explicit direction stands unchanged: classify
  // these five so the composition can actually run, applying the exact same
  // rationale as strategy.diagnosis/handoff_routing/proposal_drafting above
  // to a structurally identical payload -- every one of the five receives
  // only the same already-sanitized state.strategyContext
  // (Entity/Matter token-bound, already governed by
  // evaluateHandoffContext/resolveStrategyHandoffContext) or a Strategy
  // Skill's own already-produced bounded finding derived from it
  // (strategy.specialist_synthesis) -- never a real client identity. No new
  // payload category is introduced by any of the five relative to
  // strategy.diagnosis itself, and the Skills architecture registers no new
  // SemanticTaskId -- each composition step reuses one of these five.
  "strategy.specialist_selection": "business_sensitive",
  "strategy.business_diagnosis": "business_sensitive",
  "strategy.brand_diagnosis": "business_sensitive",
  "strategy.communication_diagnosis": "business_sensitive",
  "strategy.specialist_synthesis": "business_sensitive",
  // BD-13 Machinery Worker Result verification -- payload is the token-safe
  // Work snapshot (canonical Work/unit/hat/action ids, stage, the declared
  // expected Result and completion criteria, and the producing Unit's own
  // recorded Result evidence content), never raw enquiry text or
  // identity-bearing state slices: same already-sanitized,
  // Entity/Matter-token-bound operational category as
  // finance.quote_judgment/strategy.diagnosis, and the same rationale as
  // those entries applies unchanged. The Outbound Data Gate still inspects
  // the actual payload per call and blocks anything it cannot establish as
  // safe -- this entry is necessary but never sufficient on its own.
  "work.result_verification": "business_sensitive",
  // public_sourced, not business_sensitive -- Lead Discovery's evidence
  // originates from the open web, not from ENIG's own internal
  // operations. Never sees the discovered identity/contact itself (see
  // leadDiscovery.ts's redaction step): only a sanitized description of
  // the signal, plus its public source, reaches this call.
  "lead.discovery_classification": "public_sourced",
  // Same rationale as lead.discovery_classification -- the search results
  // this evaluates are all attributed to a real, public source URL.
  "lead.discovery_signal_evaluation": "public_sourced",
  // Lead Generation's research of one screened public prospect -- the same
  // public-web subject matter as lead.discovery_signal_evaluation.
  "lead.candidate_research_relevance": "public_sourced",
  "lead.candidate_research_protocol_selection": "public_sourced",
  "lead.candidate_research_plan": "public_sourced",
  "lead.candidate_research_synthesis": "public_sourced",
  // A Skill-guided research step on the Research Runtime (Martin, 15 Nov
  // 2026): it sees only the identity-scrubbed question and public search /
  // page results, so it is public_sourced like the other public research
  // steps. A step that included the Work's own context would be
  // business_sensitive and needs its own task id.
  "research.skill_step": "public_sourced",
  // Martin-started research brief (Build Decision, 15 Nov 2026): Martin's own
  // topic and answers, the same payload category as runtime.research_need --
  // business_sensitive. Every Outbound Gate detector applies in full (this
  // task is NOT company-suffix-exempt), so a topic naming a company or person
  // is blocked before it reaches a provider.
  "research.brief_questions": "business_sensitive",
  "action.google_doc_intake": "business_sensitive",
  "action.google_doc_comment_edit": "business_sensitive",
  // Same payload category as action.google_doc_comment_edit directly above:
  // one Martin-authored comment on the Runtime's own token-safe Doc (no real
  // identity anywhere in it). Classification only routes the comment to the
  // formatting-only or substantive path; it decides nothing else.
  "action.google_doc_comment_intent": "business_sensitive",
  "action.google_sheet_intake": "business_sensitive",
  "action.google_sheet_comment_edit": "business_sensitive",
  "lead.discovery_ondemand_intake": "business_sensitive",
  "lead.discovery_ondemand_query_generation": "business_sensitive",
  // Architect-reviewed: classified on the actual payload each classifier
  // receives (Martin's direct Workspace request text + static Hat/action
  // summaries built from responsibility/description strings), never a
  // Handoff, Entity, or contact field -- structurally identical to
  // marketing.intake_classification/marketing.hat_action_decision, which
  // carry the same rationale. The fact that a BD Hat may later develop a
  // commercially sensitive opportunity does not itself raise this
  // classification -- these two tasks decide where/how ENIG routes the
  // request, they never process the underlying opportunity content.
  "business_development.intake_classification": "business_sensitive",
  "business_development.hat_action_decision": "business_sensitive",
  // Architect-reviewed: payload is opportunity.signal + opportunity.evidence[]
  // only -- both free text Martin typed across the Workspace interaction,
  // never a Handoff, Entity, contact object, or other identity-bearing
  // structured data. The classification describes the sensitivity of what
  // actually crosses the AI boundary, not the sensitivity of the subject
  // being discussed (a prospective external organisation/market/
  // partnership does not itself raise this above business_sensitive).
  // Performing substantive judgment rather than simple routing does not
  // escalate the classification either -- the AI is still assessing
  // Martin-authored internal Workspace text, not protected client identity
  // data. The Qualified/Held/Blocked outcome is a business-process result,
  // not a data-sensitivity category, and never changes this rating.
  "business_development.opportunity_qualification": "business_sensitive",
  // Architect-reviewed: payload is Martin's raw Workspace message text only
  // -- simpler than opportunity_qualification's payload (no accumulated
  // evidence structure or additional object context). Substantive
  // reasoning rather than routing does not change the sensitivity class,
  // same rationale as opportunity_qualification -- it interprets Martin's
  // internal ENIG request, never an Entity, Handoff, contact record, or
  // existing client-confidential artifact.
  "business_development.discover_opportunity": "business_sensitive",
  // Architect-reviewed: payload is Martin's raw Workspace message text
  // only, same as discover_opportunity. The action may concern an
  // external market/organisation/partnership, but the AI boundary
  // receives Martin-authored business text, never client-confidential
  // records, Entity data, Handoff payloads, or contact/PII data. Note:
  // BD has no live web-search/external-research capability -- this task
  // organizes and interprets evidence Martin actually supplies, never
  // manufactures sources or external findings, and never implies
  // external research was performed. Whether to give BD real research
  // capability (its own, or a governed transition to the research runtime) is a separate,
  // undecided architectural question -- not resolved by this
  // classification.
  "business_development.research_opportunity": "business_sensitive",
  // Architect-reviewed: payload is Martin's raw Workspace message text
  // only, same as discover_opportunity/research_opportunity. Assessing
  // strategic/commercial relevance, capability fit, evidence quality, and
  // material unknowns is a different business judgment from
  // qualify_opportunity's evidence-sufficiency threshold, but neither
  // changes the underlying classification -- the AI boundary receives
  // Martin-authored Workspace text, never a Handoff, Entity, contact, or
  // other structured identity data. The evidence discipline (unresolved
  // questions stay unresolved, never converted into invented facts) is an
  // execution constraint on the reasoning task, not a sensitivity concern.
  "business_development.assess_opportunity": "business_sensitive",
  // Architect-reviewed: payload is the opportunity's signal + evidence +
  // qualification result + qualification rationale, all derived from
  // Martin's Workspace input -- same category as every other BD task.
  // requiresApproval: true (this is a "write" action) does not change the
  // Data Boundary classification -- what the AI may receive, whether the
  // resulting action is privileged, and whether Martin must approve it
  // are three separate controls. The AI only drafts a proposed state;
  // only Martin's approval (handleBDOpportunityDevelopApproval) commits
  // it to bdOpportunity.developedState, so the AI itself never exercises
  // the privileged consequence. The grounding constraint (never
  // manufacture stakeholders/routes/facts not supported by the evidence)
  // is an execution constraint on the reasoning task, not a sensitivity
  // concern.
  "business_development.develop_opportunity": "business_sensitive",
  // Architect-reviewed: payload is the opportunity's signal + evidence +
  // qualification/rationale + developed state, all Martin-derived text --
  // no Entity, Handoff, contact record, or other structured identity
  // data crosses the AI boundary. Including developedState doesn't
  // change the classification. Same requiresApproval: true / Data
  // Boundary separation as develop_opportunity: draftNextMove only
  // proposes; only Martin's approval (handleBDOpportunityNextMoveApproval)
  // commits the result to bdOpportunity.nextMove, so the AI itself never
  // exercises the privileged consequence. The grounding rule (derive
  // only from established state, surface unresolved human decisions
  // rather than inventing a route) is an execution constraint, not a
  // sensitivity concern.
  "business_development.determine_next_move": "business_sensitive",
  // Architect-reviewed (Partnership Development batch): payload is
  // Martin's raw Workspace message text (discover_partner/
  // research_partner/assess_partnership) or the partnership's
  // accumulated signal/evidence (qualify_partnership/develop_partnership)
  // -- structurally identical in kind to their already-classified
  // Opportunity Development counterparts, no externally sourced
  // counterparty record or structured identity data. Architect's
  // explicit ruling: treating Partnership Development's payloads as the
  // same sensitivity class as Opportunity Development's is sound on the
  // payload/provenance actually confirmed here; the subject-matter
  // difference (partnership vs. opportunity) does not by itself create a
  // new Data Boundary class. Classify the data actually crossing the AI
  // boundary, not the maximum sensitivity the business subject could
  // potentially acquire later -- if a future payload ever carries a named
  // counterparty contact, confidential counterparty-supplied terms, or
  // other non-public contractual/identity data, that content would need
  // reclassification (or escalation) on its own facts, not a pre-emptive
  // bump here. determine_next_move and the two handoff_to_* actions reuse
  // the existing Hat-agnostic business_development.determine_next_move
  // task and the SemanticTaskId-free Handoff preview/approval pattern --
  // Architect confirmed no separate SemanticTaskId or sensitivity entry
  // is needed for their reuse.
  "business_development.discover_partner": "business_sensitive",
  "business_development.research_partner": "business_sensitive",
  "business_development.assess_partnership": "business_sensitive",
  "business_development.qualify_partnership": "business_sensitive",
  "business_development.develop_partnership": "business_sensitive",
  // Architect-reviewed (Growth & Market Development batch): payload traced
  // end-to-end (discoverGrowthOpportunity/researchMarket/
  // assessMarketOpportunity receive Martin's raw Workspace message text;
  // judgeGrowthQualification/draftDevelopGrowthOpportunity receive the
  // growth opportunity's accumulated signal/evidence, both Martin-derived
  // free text) -- structurally identical, function-for-function, to their
  // already-classified Opportunity/Partnership Development counterparts:
  // no Entity, Handoff, counterparty record, or other structured identity
  // data crosses the AI boundary at the current implementation. Same
  // requiresApproval: true / Data Boundary separation on
  // develop_growth_opportunity as develop_opportunity/develop_partnership
  // -- the AI only drafts a proposed state; only Martin's approval commits
  // it. As with the other two BD Hat families, classify the data actually
  // crossing the AI boundary today, not the maximum sensitivity the
  // business subject could potentially acquire later.
  "business_development.discover_growth_opportunity": "business_sensitive",
  "business_development.research_market": "business_sensitive",
  "business_development.assess_market_opportunity": "business_sensitive",
  "business_development.qualify_growth_opportunity": "business_sensitive",
  "business_development.develop_growth_opportunity": "business_sensitive",
  // Architect-reviewed (Sales Stage 1/2 batch, Lead Generation Specialist's
  // Unit Registry manifest migration): payload is Martin-authored
  // Workspace text plus static, code-authored routing/action metadata --
  // no Entity record, contact details, Handoff payload, client-confidential
  // structured data, or Lead record content beyond what Martin literally
  // types into the Workspace message. Architect's explicit ruling: the
  // relevant classification dimension is the actual payload crossing this
  // specific AI boundary, not the broader sensitivity of the Sales Unit --
  // Sales having Hats with identity-sensitive authority (Sales Executive)
  // does not make every Sales task more sensitive by association. This is
  // materially the same boundary as business_development.
  // intake_classification/hat_action_decision, already classified
  // business_sensitive -- same precedent applies directly. No
  // Sales-specific sensitivity dimension is warranted; Lead Generation
  // Specialist's actual discovery reasoning is already separately
  // classified under its own tasks (lead.discovery_ondemand_intake, etc.).
  // sales.intake_classification is registered but currently bypassed at
  // runtime (resolveHat's single-Hat shortcut, since only Lead Generation
  // Specialist is manifest-based today, plus router.ts always passes an
  // explicit priorHat) -- Architect confirmed this doesn't change its
  // classification: the registry defines a permitted task boundary
  // regardless of whether the current optimization happens to invoke it.
  "sales.intake_classification": "business_sensitive",
  // Finance Stage 1 (Value-Based Pricing Assessor vs Payments Clerk): Martin's
  // Workspace text plus static Hat summaries, the same payload category as
  // sales.intake_classification. Classification approved by Martin 2026-11-11.
  "finance.intake_classification": "business_sensitive",
  // Universal web research check (Martin, 2026-11-11). This is only the
  // floor: each call stamps every segment with the calling step's own
  // sensitivity, so a client_confidential chat reply's check is held to
  // client_confidential.
  "runtime.research_need": "business_sensitive",
  "sales.hat_action_decision": "business_sensitive",
};

/**
 * Architect-authorized production provider eligibility.
 *
 * workers-ai (Cloudflare Workers AI) is eligible for business_sensitive,
 * internal, and public content only -- not client_confidential or
 * pii_restricted. Cloudflare's training-data policy for this provider has
 * not been confirmed to exclude personal information, so no task that
 * could carry a real client identity or contact detail may run on it
 * until a provider with an acceptable no-training guarantee is added.
 * This is deliberate, not a placeholder: every sales.* task, both
 * routing.* classifiers, and chat.general_reply are client_confidential
 * (see above) and stay unresolved under this rule for exactly that
 * reason, matching the Sales Executive pause itself. Only
 * marketing.intake_classification, marketing.hat_action_decision,
 * finance.quote_judgment, and the research.protocol_selection /
 * research.synthesis pair (all business_sensitive -- the research
 * runtime operates on already-sanitized supplied context, never a real
 * client name) are actually eligible today.
 */
/**
 * The free-tier OpenAI-compatible fallback providers (nvidia-nim, groq,
 * openrouter, cerebras, gemini, sambanova) get the exact same allowedSensitivities as
 * workers-ai -- they exist purely as infrastructure fallback for the
 * same tier Workers AI already serves (added after Cloudflare's daily
 * quota exhaustion blocked every AI call account-wide), not as a basis
 * for widening what's allowed at client_confidential. None of their
 * training-data/retention policies has been independently verified
 * beyond "free tier, OpenAI-compatible API" -- that verification is
 * exactly the bar the Sales Executive pause is still waiting on, and
 * adding these providers here does not clear it.
 */
const FALLBACK_PROVIDER_SENSITIVITIES = new Set<SensitivityLevel>([
  "public",
  "internal",
  "business_sensitive",
  "public_sourced",
]);

export const PRODUCTION_PROVIDER_ELIGIBILITY: Readonly<Partial<Record<ProviderId, ProviderEligibilityRule>>> = {
  "workers-ai": {
    providerId: "workers-ai",
    allowedSensitivities: FALLBACK_PROVIDER_SENSITIVITIES,
  },
  "nvidia-nim": {
    providerId: "nvidia-nim",
    allowedSensitivities: FALLBACK_PROVIDER_SENSITIVITIES,
  },
  groq: {
    providerId: "groq",
    allowedSensitivities: FALLBACK_PROVIDER_SENSITIVITIES,
  },
  openrouter: {
    providerId: "openrouter",
    allowedSensitivities: FALLBACK_PROVIDER_SENSITIVITIES,
  },
  cerebras: {
    providerId: "cerebras",
    allowedSensitivities: FALLBACK_PROVIDER_SENSITIVITIES,
  },
  gemini: {
    providerId: "gemini",
    allowedSensitivities: FALLBACK_PROVIDER_SENSITIVITIES,
  },
  sambanova: {
    providerId: "sambanova",
    allowedSensitivities: FALLBACK_PROVIDER_SENSITIVITIES,
  },
};

/**
 * Architect-authorized Outbound Data Gate policy -- see OutboundDataPolicy's
 * doc comment (dataBoundary/types.ts) for what each value means and the
 * fail-closed rule for a taskId absent from this map. This is the single
 * per-task outbound-policy governance table the Outbound Data Gate
 * (src/ai/outboundGate.ts) consults; it is deliberately kept here, next to
 * PRODUCTION_TASK_SENSITIVITY, rather than in a separate configuration
 * system, and does not duplicate SEMANTIC_TASK_REGISTRY.
 *
 * Every one of the 32 registered SemanticTaskIds is accounted for below --
 * either given a resolved policy, or named in the "deliberately unresolved"
 * comment block explaining why it has none. A task's outbound policy is
 * independent of its PRODUCTION_TASK_SENSITIVITY entry (that governs
 * provider *eligibility*; this governs outbound *content*), though the two
 * are drawn from the same underlying architecture and usually agree.
 *
 * -- TOKEN_SAFE_RUNTIME --
 * sales.commercial_evidence_extraction_handoff / sales.call_qualification_
 * handoff: used only by handleCallNotesHandoffPickup -- the isolated Sales
 * Executive project's already de-identified call notes (Section 6A),
 * carrying only Entity/Matter token and sanitized narrative text.
 * Their raw-text siblings (sales.commercial_evidence_extraction / sales.
 * call_qualification, still used by handleCallNotes's live-chat path)
 * remain client_confidential and unresolved below -- see that entry.
 *
 * strategy.diagnosis / strategy.handoff_routing / strategy.proposal_drafting,
 * finance.quote_judgment, sales.proposal_drafting / sales.proposal_revision:
 * per the Entity/Matter token data-boundary redesign, these operate
 * on opaque tokens and sanitized Handoff/Proposal text, never a real client
 * identity -- the current expected posture for this Outbound Data Gate
 * task. strategy.specialist_selection / strategy.business_diagnosis /
 * strategy.brand_diagnosis / strategy.communication_diagnosis /
 * strategy.specialist_synthesis (Strategy's composable-Skills diagnosis)
 * carry the identical rationale -- every one of the five operates on
 * the same already-sanitized state.strategyContext strategy.diagnosis
 * itself consumes, or a Strategy Skill's own bounded finding derived from
 * it.
 * sales.proposal_drafting now runs exclusively through
 * tokenSafeProposal.ts's handleProposalHandoffPickup (see
 * checkHandoffs.ts's generic discovery -> Sales's declared handoffPickup),
 * which reads the opaque Entity/Matter token pair straight off the Handoff record (through the ONE Sources resolution) and
 * never touches real identity, with or without a continuing WorkSession --
 * the older salesExecutive.ts handleQuoteReceived path this replaced (which
 * interpolated state.entityName into its AI prompt and required a
 * continuing session to resolve it, producing LOG-874 when picked up
 * without one) has been retired. sales.proposal_revision's own
 * handleProposalFeedback likewise never puts real identity into its AI
 * prompt (only state.proposalDraft and Martin's feedback text).
 *
 * research.context_relevance / research.protocol_selection /
 * research.plan_generation / research.synthesis: the research runtime
 * operates on Entity/Matter token, Martin's own direct chat
 * requests, or already-sanitized supplied context -- never a real client
 * identity (no existing governance rule requires otherwise for any of the
 * four).
 *
 * lead.discovery_classification: leadDiscovery.ts's own
 * redactSignalForClassification strips the discovered name/contact before
 * this task's prompt is ever built -- the classifier only ever sees
 * sanitized evidence text.
 *
 * lead.discovery_signal_evaluation: deliberately exempted from this gate's
 * company-name detector specifically (see OUTBOUND_POLICY_PUBLIC_SOURCE_
 * EXEMPT_TASKS below) -- this task's whole job is evaluating attributed
 * public web-search results, which legitimately and by design name a real,
 * publicly-discoverable organisation (that's what "organisation": "<name
 * if identifiable>" in its own response schema means). This is a real
 * organisation name, but not ENIG's own confidential client/contact
 * identity -- the Entity/Matter token boundary this gate otherwise
 * protects has no token for a company ENIG hasn't engaged. Email/phone/
 * address/person-name detectors still apply in full -- a discovered
 * person's direct contact detail is never let through.
 *
 * lead.candidate_research_relevance / _protocol_selection / _plan /
 * _synthesis: the research runtime run by Lead Generation over ONE
 * screened, publicly-discovered prospect organisation (Martin's decision,
 * 2026-10-12). Same exemption and same rationale as
 * lead.discovery_signal_evaluation: the subject is a public organisation
 * ENIG has not engaged, so naming it is not a client-identity leak.
 * Person/email/phone/address detectors still apply in full. Engaged-client
 * research stays on research.* (token-only, no exemption).
 *
 * lead.discovery_ondemand_intake / lead.discovery_ondemand_query_generation:
 * operate only on Martin's own request text -- per their own registry
 * descriptions, never a company name, decision-maker, or contact.
 *
 * marketing.intake_classification / marketing.hat_action_decision: operate
 * only on Martin's own internal Marketing-task text, about ENIG's own
 * internal operations -- no Unit other than Sales can be handed a real
 * client identity to begin with. Real-world identity (name/email/phone)
 * lives exclusively in the separate Identity Resolution Registry, which
 * only Isolated Sales / the Identity & Artifact environment is authorized
 * to access for identity-resolution work; the Runtime agent is not
 * connected to that Notion data source at all. Runtime Sales's own
 * Entity/Matter/Proposal/Handoff record access is not exclusive to
 * Isolated Sales -- Runtime Sales reads and writes those operational
 * records directly, within its existing authorization boundary, but they
 * are identity-safe (no real-world name/email/phone field) and are never
 * the Identity Resolution Registry itself.
 *
 * business_development.*: all eighteen registered Business Development
 * tasks (intake_classification, hat_action_decision, and the five-task
 * families for each of Opportunity/Partnership/Growth & Market
 * Development) operate on Martin's own raw Workspace/Cowork text or the
 * opportunity's own accumulated signal/evidence (BDOpportunityState --
 * `signal: string`, `evidence: string[]`, `developedState?: string`,
 * every field free text Martin himself supplied). BD has no incoming
 * Handoff pickup path at all and never reads an Entity/Matter record --
 * confirmed by direct inspection of businessDevelopmentManifest.ts and
 * dispatch.ts's Stage 1/2 routing, the same payload/provenance review
 * that established these tasks' PRODUCTION_TASK_SENSITIVITY entries.
 * TOKEN_SAFE_RUNTIME is the correct default here for the same reason it
 * is marketing.intake_classification/marketing.hat_action_decision's
 * default above -- content-level detectors remain the backstop against
 * Martin typing real identity into free text, same as every other
 * TOKEN_SAFE_RUNTIME task in this table.
 *
 * action.google_doc_intake / action.google_doc_comment_edit /
 * action.google_sheet_intake / action.google_sheet_comment_edit: operate on
 * Martin's own request text or his own Google Doc/Sheet content for
 * internal operational documents (e.g. a content calendar) -- not a
 * channel real client identity flows through today. Content-level
 * detectors still apply as defense-in-depth.
 *
 * chat.general_reply: TOKEN_SAFE_RUNTIME as the task-level default, safe
 * specifically because the one genuinely risky case -- the Sales Unit
 * persona, where Martin could paste real enquiry text -- is already,
 * separately blocked upstream by this task's own client_confidential
 * PRODUCTION_TASK_SENSITIVITY default (chatSensitivityForUnit in chat.ts
 * passes no override for Sales, and no provider is eligible for
 * client_confidential) before a Sales-Unit call ever reaches this gate.
 * Every other Unit's chat persona is architecturally never handed a real
 * client identity (see the marketing.* rationale above) -- for those the
 * TOKEN_SAFE_RUNTIME default is both correct and, per the same
 * architectural guarantee, safe.
 *
 * -- IDENTITY_AUTHORIZED --
 * sales.enquiry_extraction: inspected, not assumed. Its one and only job
 * (salesExecutive.ts's handleIncomingEnquiry/handleEntityRedoReason) is to
 * extract the sender's name/organisation/email/phone FROM the raw incoming
 * enquiry text -- the identity is already present in the outbound prompt by
 * construction; a TOKEN_SAFE_RUNTIME classification would permanently and
 * incorrectly block this task's only legitimate use. This is NOT the
 * identity/artifact execution environment IDENTITY_AUTHORIZED is otherwise
 * reserved for -- it is a narrow, explicit exception for one existing task
 * whose current, unchanged workflow genuinely requires identity-bearing
 * input, made explicitly here rather than assumed. It is not inferred from
 * this being a Sales task, from provider trust, or from anything else this
 * type's doc comment rules out: sales.enquiry_extraction is
 * PRODUCTION_TASK_SENSITIVITY's own "pii_restricted" entry, and no
 * provider is eligible for pii_restricted today -- this Outbound Data Gate
 * entry does not change that; it only establishes the policy this gate
 * itself would apply if that separate, unrelated restriction were ever
 * lifted.
 *
 * -- Deliberately unresolved (no entry below; the gate blocks these) --
 * routing.enquiry_classification / routing.marketing_specialization_check:
 * each sends the raw, not-yet-classified incoming Workspace message text -- exactly the text
 * that, when it IS a client enquiry (the case these classifiers exist to
 * detect), is expected to describe the prospect's business/situation and
 * may well name it. Workspace Chat/Cowork mode routing and responsibility
 * resolution no longer use an AI classifier at all (see workspaceRouter.ts
 * -- mode is Martin's own explicit choice and responsibility resolution is
 * deterministic structural matching against the finite Unit/Hat registry),
 * so these two classifiers are unreachable in production for the same
 * reason they always were: client_confidential has no eligible provider in
 * PRODUCTION_PROVIDER_ELIGIBILITY above. This is a deliberate, existing
 * governance boundary, not a defect introduced here -- left genuinely
 * unresolved rather than given a TOKEN_SAFE_RUNTIME label the content
 * doesn't support, so a future change to provider eligibility doesn't
 * silently start sending identity-bearing raw Workspace text through this
 * gate under a mislabeled policy.
 *
 * sales.matter_summary_drafting / sales.call_prep_briefing /
 * sales.commercial_evidence_extraction / sales.call_qualification: operate
 * on raw, pre-tokenization enquiry text and/or call notes -- call_prep_
 * briefing's own prompt construction includes state.entityName directly.
 * Same rationale as the routing.* classifiers above: client_confidential,
 * already unreachable, deliberately left unresolved rather than mislabeled.
 * The last two have a token-safe _handoff sibling (see TOKEN_SAFE_RUNTIME
 * above) for the one call site that is provably identity-free; these
 * entries themselves stay unresolved because handleCallNotes's live-chat
 * path still is not.
 */
export const PRODUCTION_OUTBOUND_POLICY: Readonly<Partial<Record<SemanticTaskId, OutboundDataPolicy>>> = {
  "chat.general_reply": "TOKEN_SAFE_RUNTIME",
  "chat.data_lookup": "TOKEN_SAFE_RUNTIME",
  "marketing.intake_classification": "TOKEN_SAFE_RUNTIME",
  "marketing.hat_action_decision": "TOKEN_SAFE_RUNTIME",
  "operations.hat_action_decision": "TOKEN_SAFE_RUNTIME",
  "operations.task_draft": "TOKEN_SAFE_RUNTIME",
  "operations.task_import": "TOKEN_SAFE_RUNTIME",
  "operations.task_prioritise": "TOKEN_SAFE_RUNTIME",
  "operations.task_plan": "TOKEN_SAFE_RUNTIME",
  "operations.task_coach": "TOKEN_SAFE_RUNTIME",
  "operations.task_route": "TOKEN_SAFE_RUNTIME",
  "business_development.intake_classification": "TOKEN_SAFE_RUNTIME",
  "business_development.hat_action_decision": "TOKEN_SAFE_RUNTIME",
  "business_development.opportunity_qualification": "TOKEN_SAFE_RUNTIME",
  "business_development.discover_opportunity": "TOKEN_SAFE_RUNTIME",
  "business_development.research_opportunity": "TOKEN_SAFE_RUNTIME",
  "business_development.assess_opportunity": "TOKEN_SAFE_RUNTIME",
  "business_development.develop_opportunity": "TOKEN_SAFE_RUNTIME",
  "business_development.determine_next_move": "TOKEN_SAFE_RUNTIME",
  "business_development.discover_partner": "TOKEN_SAFE_RUNTIME",
  "business_development.research_partner": "TOKEN_SAFE_RUNTIME",
  "business_development.assess_partnership": "TOKEN_SAFE_RUNTIME",
  "business_development.qualify_partnership": "TOKEN_SAFE_RUNTIME",
  "business_development.develop_partnership": "TOKEN_SAFE_RUNTIME",
  "business_development.discover_growth_opportunity": "TOKEN_SAFE_RUNTIME",
  "business_development.research_market": "TOKEN_SAFE_RUNTIME",
  "business_development.assess_market_opportunity": "TOKEN_SAFE_RUNTIME",
  "business_development.qualify_growth_opportunity": "TOKEN_SAFE_RUNTIME",
  "business_development.develop_growth_opportunity": "TOKEN_SAFE_RUNTIME",
  // Sales Stage 1/2 (Lead Generation Specialist's manifest migration) --
  // same payload category as business_development.intake_classification/
  // hat_action_decision above (Martin-authored Workspace text plus static
  // routing/action metadata), Architect-approved alongside their
  // business_sensitive classification in PRODUCTION_TASK_SENSITIVITY.
  "sales.intake_classification": "TOKEN_SAFE_RUNTIME",
  "finance.intake_classification": "TOKEN_SAFE_RUNTIME",
  "runtime.research_need": "TOKEN_SAFE_RUNTIME",
  "sales.hat_action_decision": "TOKEN_SAFE_RUNTIME",
  "research.context_relevance": "TOKEN_SAFE_RUNTIME",
  "research.protocol_selection": "TOKEN_SAFE_RUNTIME",
  "research.plan_generation": "TOKEN_SAFE_RUNTIME",
  "research.synthesis": "TOKEN_SAFE_RUNTIME",
  "sales.proposal_drafting": "TOKEN_SAFE_RUNTIME",
  "sales.proposal_revision": "TOKEN_SAFE_RUNTIME",
  "sales.commercial_evidence_extraction_handoff": "TOKEN_SAFE_RUNTIME",
  "sales.call_qualification_handoff": "TOKEN_SAFE_RUNTIME",
  "finance.quote_judgment": "TOKEN_SAFE_RUNTIME",
  "strategy.diagnosis": "TOKEN_SAFE_RUNTIME",
  "strategy.handoff_routing": "TOKEN_SAFE_RUNTIME",
  "strategy.proposal_drafting": "TOKEN_SAFE_RUNTIME",
  // Discuss: the same token-safe payload as proposal drafting plus Martin's
  // question, which the gate inspects like any other TOKEN_SAFE_RUNTIME
  // content (Martin's explicit approval, 2026-10-08).
  "strategy.proposal_discussion": "TOKEN_SAFE_RUNTIME",
  // Strategy's composable-Skills diagnosis (ENIG Core Structure
  // v3.0) -- same rationale as strategy.diagnosis/handoff_routing/
  // proposal_drafting directly above: every one of these five operates on
  // the same already-sanitized Entity/Matter token-bound
  // state.strategyContext or a Strategy Skill's own bounded finding derived
  // from it, never a real client identity. Classified per Martin's explicit
  // direction so the Skills composition can actually run in production.
  "strategy.specialist_selection": "TOKEN_SAFE_RUNTIME",
  "strategy.business_diagnosis": "TOKEN_SAFE_RUNTIME",
  "strategy.brand_diagnosis": "TOKEN_SAFE_RUNTIME",
  "strategy.communication_diagnosis": "TOKEN_SAFE_RUNTIME",
  "strategy.specialist_synthesis": "TOKEN_SAFE_RUNTIME",
  // BD-13 Machinery Worker Result verification -- token-safe Work snapshot
  // only (same payload category as strategy.specialist_synthesis directly
  // above): the gate inspects the actual prompt and blocks any content it
  // cannot establish as identity-free, degrading the check to fail-closed
  // "unavailable" rather than ever widening what may cross the boundary.
  "work.result_verification": "TOKEN_SAFE_RUNTIME",
  "lead.discovery_classification": "TOKEN_SAFE_RUNTIME",
  "lead.discovery_signal_evaluation": "TOKEN_SAFE_RUNTIME",
  "lead.candidate_research_relevance": "TOKEN_SAFE_RUNTIME",
  "lead.candidate_research_protocol_selection": "TOKEN_SAFE_RUNTIME",
  "lead.candidate_research_plan": "TOKEN_SAFE_RUNTIME",
  "lead.candidate_research_synthesis": "TOKEN_SAFE_RUNTIME",
  "research.skill_step": "TOKEN_SAFE_RUNTIME",
  "research.brief_questions": "TOKEN_SAFE_RUNTIME",
  "lead.discovery_ondemand_intake": "TOKEN_SAFE_RUNTIME",
  "lead.discovery_ondemand_query_generation": "TOKEN_SAFE_RUNTIME",
  "action.google_doc_intake": "TOKEN_SAFE_RUNTIME",
  "action.google_doc_comment_edit": "TOKEN_SAFE_RUNTIME",
  // Routing-signal classification over the exact same token-safe Runtime
  // payload as action.google_doc_comment_edit above.
  "action.google_doc_comment_intent": "TOKEN_SAFE_RUNTIME",
  "action.google_sheet_intake": "TOKEN_SAFE_RUNTIME",
  "action.google_sheet_comment_edit": "TOKEN_SAFE_RUNTIME",
  // Explicit, narrow, inspected exception -- see this map's own doc comment.
  "sales.enquiry_extraction": "IDENTITY_AUTHORIZED",
};

/**
 * Tasks exempted from the Outbound Data Gate's company/organisation-name
 * detector specifically (every other detector -- email, phone, address,
 * person-name/title, labeled contact field -- still applies in full). See
 * PRODUCTION_OUTBOUND_POLICY's own doc comment, lead.discovery_signal_
 * evaluation entry, for the rationale: this task's legitimate, by-design
 * subject matter is a real, publicly-discoverable organisation name found
 * via public web search, which is not the same thing as a leak of ENIG's
 * own confidential client/contact identity.
 */
export const OUTBOUND_POLICY_PUBLIC_SOURCE_EXEMPT_TASKS: ReadonlySet<SemanticTaskId> = new Set<SemanticTaskId>([
  "lead.discovery_signal_evaluation",
  // Lead Generation's prospect research -- the
  // same public-organisation subject matter, Martin's decision 2026-10-12.
  "lead.candidate_research_relevance",
  "lead.candidate_research_protocol_selection",
  "lead.candidate_research_plan",
  "lead.candidate_research_synthesis",
  "research.skill_step",
  // General web research (src/runtime/webResearch.ts) -- Martin's decision
  // 2026-11-13: it summarises public web results, which routinely name
  // companies. Company-suffix detector only; the email, phone and
  // person-name detectors still apply to these steps unchanged.
  "research.context_relevance",
  "research.protocol_selection",
  "research.plan_generation",
  "research.synthesis",
]);

export interface DataBoundaryEvaluatorOptions {
  taskSensitivities?: Partial<Record<SemanticTaskId, SensitivityLevel>>;
  providerEligibility?: Partial<Record<ProviderId, ProviderEligibilityRule>>;
  transformations?: DataTransformation[];
}

export class DataBoundaryEvaluator {
  private taskSensitivities: Partial<Record<SemanticTaskId, SensitivityLevel>>;
  private providerEligibility: Partial<Record<ProviderId, ProviderEligibilityRule>>;
  private transformations: DataTransformation[];

  constructor(options: DataBoundaryEvaluatorOptions = {}) {
    this.taskSensitivities = options.taskSensitivities ?? PRODUCTION_TASK_SENSITIVITY;
    this.providerEligibility = options.providerEligibility ?? PRODUCTION_PROVIDER_ELIGIBILITY;
    this.transformations = options.transformations ?? [];
  }

  /**
   * Evaluates a boundary context against provider eligibility and task sensitivity policies.
   * Mandates explicit task identity, enforces fail-closed behavior on unresolved policy or
   * failed transformations, and ensures untransformed sensitive segments are never transmitted.
   */
  public evaluate(
    taskId: SemanticTaskId,
    providerId: ProviderId,
    context: BoundaryContext,
  ): BoundaryEvaluationResult {
    if (!isSemanticTaskId(taskId)) {
      return {
        allowed: false,
        reasonCode: "UNREGISTERED_TASK_ID",
        reason: `Task ID '${String(taskId)}' is not registered in the canonical semantic task registry.`,
      };
    }

    const taskSensitivity = this.taskSensitivities[taskId] ?? context.taskSensitivity;
    if (!taskSensitivity) {
      return {
        allowed: false,
        reasonCode: "UNRESOLVED_POLICY_HOLD",
        reason: `Production sensitivity policy for task '${taskId}' is unresolved (governance hold).`,
      };
    }

    const eligibility = this.providerEligibility[providerId];
    if (!eligibility) {
      return {
        allowed: false,
        reasonCode: "UNRESOLVED_POLICY_HOLD",
        reason: `Production eligibility policy for provider '${providerId}' is unresolved (governance hold).`,
      };
    }

    const transformedSegments: ContextSegment[] = [];

    for (const segment of context.segments) {
      const segmentSensitivity = segment.sensitivity ?? taskSensitivity;

      if (eligibility.allowedSensitivities.has(segmentSensitivity)) {
        transformedSegments.push(segment);
        continue;
      }

      // Segment sensitivity exceeds provider eligibility. Look for applicable transformation.
      const matchingTransformation = this.transformations.find((t) =>
        t.canTransform(segment, providerId),
      );

      if (!matchingTransformation) {
        return {
          allowed: false,
          reasonCode: "SENSITIVITY_DISALLOWED",
          reason: `Segment with sensitivity '${segmentSensitivity}' (provenance: '${segment.provenance}') exceeds provider '${providerId}' eligibility, and no transformation is available.`,
        };
      }

      const transformResult = matchingTransformation.transform(segment, providerId);
      if (!transformResult.success) {
        return {
          allowed: false,
          reasonCode: "TRANSFORMATION_FAILED",
          reason: `Transformation '${matchingTransformation.id}' failed for segment '${segment.provenance}': ${transformResult.reason}`,
        };
      }

      transformedSegments.push(transformResult.transformedSegment);
    }

    return {
      allowed: true,
      reasonCode: "ALLOWED",
      reason: "Context satisfies data-boundary policy.",
      transformedContext: {
        segments: transformedSegments,
        taskSensitivity,
      },
    };
  }
}

export const defaultDataBoundaryEvaluator = new DataBoundaryEvaluator();

/**
 * Creates a sanitized audit log entry containing non-sensitive metadata only.
 * Strictly excludes raw prompt content, message strings, and sensitive payload text.
 */
export function createBoundaryAuditEntry(
  taskId: SemanticTaskId,
  providerId: ProviderId,
  event: "BOUNDARY_EVALUATION" | "MATERIAL_PROVIDER_FAILURE",
  params: {
    allowed?: boolean;
    reasonCode: string;
    context: BoundaryContext;
    errorDetails?: {
      statusCode?: number;
      errorCode?: string;
      message: string;
    };
  },
): BoundaryAuditEntry {
  return {
    timestamp: new Date().toISOString(),
    taskId,
    providerId,
    event,
    allowed: params.allowed,
    reasonCode: params.reasonCode,
    segmentMetadata: params.context.segments.map((s) => ({
      type: s.type,
      provenance: s.provenance,
      sensitivity: s.sensitivity,
      charCount: s.content.length,
    })),
    errorDetails: params.errorDetails
      ? {
          statusCode: params.errorDetails.statusCode,
          errorCode: params.errorDetails.errorCode,
          message: sanitizeErrorMessage(params.errorDetails.message),
        }
      : undefined,
  };
}

function sanitizeErrorMessage(msg: string): string {
  // Truncate and strip any potential embedded prompt content from error messages
  const clean = msg.replace(/[\r\n]+/g, " ").trim();
  return clean.length > 200 ? `${clean.slice(0, 197)}...` : clean;
}

/**
 * Evaluates an incoming Handoff against the canonical closed-context contract.
 * Ensures entityToken and sanitizedContext are present, keeps tokens opaque,
 * and fails closed with a non-sensitive category-focused reason when context is missing.
 */
export function evaluateHandoffContext(
  contract: Partial<HandoffContextContract>,
  taskId: SemanticTaskId,
): HandoffContextEvaluationResult {
  if (!isSemanticTaskId(taskId)) {
    return {
      success: false,
      insufficientContext: {
        isInsufficient: true,
        category: "task identity",
        reason: `Insufficient execution context: task ID '${String(taskId)}' is not registered in the canonical semantic task registry.`,
      },
    };
  }

  const entityToken = contract.entityToken?.trim();
  const sanitizedContext = contract.sanitizedContext?.trim();

  if (!entityToken || !sanitizedContext) {
    const missingCategory = contract.requiredCategory ?? "sanitized execution context";
    return {
      success: false,
      insufficientContext: {
        isInsufficient: true,
        category: missingCategory,
        reason: `Insufficient execution context: required ${missingCategory} is missing from Handoff.`,
      },
    };
  }

  const validatedContract: HandoffContextContract = {
    handoffId: contract.handoffId ?? "unknown_handoff",
    workId: contract.workId,
    entityToken,
    matterToken: contract.matterToken?.trim(),
    proposalToken: contract.proposalToken?.trim(),
    sanitizedContext,
    provenance: contract.provenance ?? `handoff:${contract.handoffId ?? "unknown"}`,
    sensitivity: contract.sensitivity ?? "business_sensitive",
    requiredCategory: contract.requiredCategory,
  };

  const segments: ContextSegment[] = [
    {
      type: "user",
      content: `Entity Token: ${validatedContract.entityToken}${
        validatedContract.matterToken ? `\nMatter Token: ${validatedContract.matterToken}` : ""
      }\nSanitized Context:\n${validatedContract.sanitizedContext}`,
      provenance: validatedContract.provenance,
      sensitivity: validatedContract.sensitivity,
    },
  ];

  return {
    success: true,
    contract: validatedContract,
    boundaryContext: {
      segments,
      taskSensitivity: validatedContract.sensitivity,
    },
  };
}
