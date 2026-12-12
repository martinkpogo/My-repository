import type { Env, Unit, WorkState } from "./types";
import { getPage } from "./notion";
import { workSessionContext } from "./access";
import { deriveHandoffDestination } from "./checkHandoffs";
import { recordWorkAction } from "./units/dispatch";
import { logActivity } from "./log";
import type { PickupResult } from "./units/unitManifest";

/**
 * Cross-Unit Handoff pickup ownership -- the ONE place a WorkSession's
 * recorded Unit/Hat/Action changes owner (ENIG Operating Model:
 * "Handoff is a Business Object, not a routing subsystem").
 *
 * WHY THIS EXISTS. A Handoff chain runs on one WorkSession: the creating
 * Unit records `handoff_workitem:<handoffId> = <workId>` and adopts the new
 * record on `state.handoffId`, discovery schedules the destination Unit's
 * pickup on THAT SAME Durable Object, and the alarm runs it there. What the
 * creating path never changed was `WorkState.unit` / `state.hat` /
 * `state.actionName` -- set once at `WorkSession.init` -- so a destination
 * pickup used to run on a session still recorded as the SENDING Unit. Every
 * dispatch point reads those three fields (`handleCallback`'s prefix lookup,
 * `handleTextReply`'s awaiting lookup, `runUnderRecordedSkills`, Access's
 * `workSessionContext`, the sessions index), so the receiving Unit's own
 * buttons, replies, declared Skills and Action authority were unreachable:
 * "Redo Finance Quote" on a Strategy-originated session resolved nothing and
 * silently did nothing.
 *
 * THE MODEL. The Handoff stays the source of truth for who owns the work;
 * this module reads it once, at the claim/pickup boundary, and records that
 * owner on the Work -- exactly what the external path (a Handoff with no
 * existing session) already does when it `init`s a brand-new session with
 * the destination's unit/hat/actionName. Two existing patterns meet here:
 * `state.handoffId` adoption at Handoff creation, and destination
 * resolution at session creation. The session identity (`workId`), its
 * pointers and its history are deliberately untouched: ownership transfers,
 * the session does not split, and nothing is resolved dynamically at
 * dispatch time (no Notion read on a button tap, no second authority that
 * can drift from the Handoff).
 *
 * TIMING. Ownership moves when the receiving Unit claims the Handoff, not
 * when it is sent: between send and pickup the sending Unit's own approval
 * flow is still live on this session and still needs it.
 *
 * FAIL CLOSED. Anything unexpected (no recorded Handoff, a destination that
 * no longer matches this Unit, a Hat or Action the registry does not
 * declare) throws BEFORE the pickup handler runs. The caller's
 * `WorkSession.execute` then keeps the pre-error state unsaved, so nothing
 * is claimed, nothing is persisted, and the Handoff stays Pending for the
 * next discovery cycle.
 */

/**
 * The WorkState fields that are the SENDING Unit's staged interaction: a
 * continuation the receiving Unit must not inherit, resolve, or act on.
 * Cleared on transfer so a stale reply, a stale re-sent approval button or
 * a stale status bubble from before the transfer can never reach a handler
 * or mutate the receiving Unit's state (their manifest lookup would already
 * refuse most of them; this is belt and braces for the ones that are not
 * prefix-scoped).
 *
 * `pendingGoogleAction` is deliberately NOT here: a Google OAuth grant is
 * session-scoped infrastructure, not one Unit's staged business decision.
 * `entityName`/`matterName`/`strategyProposal` and the rest of the
 * substantive context are also left alone -- they are evidence the chain
 * carries forward, not interaction state.
 */
export type StagedInteractionField =
  | keyof WorkState
  | `marketing.${"pendingTransition" | "pendingPaidMediaAction"}`
  | `strategy.${"pendingHandoff" | "pendingApproval" | "pendingRefinement"}`
  | `bd.${"pendingHandoff" | "pendingDevelop" | "pendingNextMove"}`
  | `sales.${"pendingProposalRevision" | "pendingLeadOpportunity"}`;

/**
 * Clears one staged-interaction field. A dotted path (`marketing.pendingTransition`)
 * clears a field inside a Unit's state slice and leaves the rest of the slice
 * (the task text and draft are evidence the chain carries forward) alone.
 */
export function clearStagedInteractionField(state: WorkState, field: StagedInteractionField): void {
  const [head, tail] = field.split(".") as [string, string | undefined];
  const record = state as unknown as Record<string, unknown>;
  if (tail === undefined) {
    record[head] = undefined;
    return;
  }
  const slice = record[head];
  if (slice && typeof slice === "object") (slice as Record<string, unknown>)[tail] = undefined;
}

export const STAGED_INTERACTION_FIELDS: readonly StagedInteractionField[] = [
  "awaiting",
  "pendingApproval",
  "marketing.pendingTransition",
  "marketing.pendingPaidMediaAction",
  "strategy.pendingHandoff",
  "bd.pendingHandoff",
  "bd.pendingDevelop",
  "bd.pendingNextMove",
  "strategy.pendingApproval",
  "strategy.pendingRefinement",
  "sales.pendingProposalRevision",
  "sales.pendingLeadOpportunity",
  "pendingActionSummary",
  "pendingHandoffAutoCheck",
  "workStatus",
  "workStatusMessageId",
];

/**
 * The outcome of adopting a Handoff's destination onto a WorkState: whether
 * ownership actually changed, and the previous Unit/Hat for governance
 * evidence. Mutates `state` in place; does NOT write the transfer Activity
 * entry -- that is the caller's responsibility, written only after a
 * successful claim.
 */
interface AdoptionOutcome {
  changed: boolean;
  previousUnit: Unit | undefined;
  previousHat: string | undefined;
}

/**
 * Adopts the Handoff's destination facts as `state`'s recorded Unit/Hat/Action
 * and clears the sending Unit's staged interactions, validating the whole
 * destination against the manifest first. Mutates `state` in place only once
 * the destination has validated; returns whether ownership actually changed.
 *
 * A destination identical to what the Work already records is a strict no-op:
 * no field is touched, no Activity is written, `changed` is false.
 */
async function adoptDestinationOn(
  state: WorkState,
  env: Env,
  expectedUnit: Unit,
): Promise<AdoptionOutcome> {
  if (!state.handoffId) {
    throw new Error(
      `Work ${state.workId}: a ${expectedUnit} pickup ran with no Handoff recorded on the Work -- refusing to guess which destination owns it.`,
    );
  }

  // The same record `handlePickup` will claim a few lines later, so the
  // ownership adopted here and the Handoff claimed there can never be two
  // different Handoffs. Reads are never gated by Access (an approval
  // authorizes a change, and reading is not one), so this costs one page
  // read and no approval.
  const handoff = await getPage(env, state.handoffId, workSessionContext(state));
  const destination = await deriveHandoffDestination(handoff, expectedUnit);
  if (!destination.ok) {
    throw new Error(
      `Handoff ${state.handoffId}: ${destination.reason} -- refusing to run the ${expectedUnit} pickup without an established destination.`,
    );
  }

  const { unit, hat, actionName } = destination;
  if (state.unit === unit && state.hat === hat && state.actionName === actionName) {
    return { changed: false, previousUnit: state.unit, previousHat: state.hat };
  }

  // Validate the whole destination against a candidate first: if the
  // registered manifest does not declare this Hat/Action, recordWorkAction
  // throws and the live state is still untouched. recordWorkAction is the
  // only sanctioned writer of WorkState.actionName, so the new Action goes
  // through it rather than being assigned here.
  const candidate: WorkState = { ...state, unit, hat };
  recordWorkAction(candidate, actionName);

  const previousUnit = state.unit;
  const previousHat = state.hat;
  state.unit = unit;
  state.hat = hat;
  state.actionName = candidate.actionName;
  for (const field of STAGED_INTERACTION_FIELDS) clearStagedInteractionField(state, field);

  return { changed: true, previousUnit, previousHat };
}

/**
 * Writes the governance evidence for an ownership transfer: which Handoff
 * moved it, from where to where. Written by the receiving Unit's area.
 */
async function logOwnershipTransfer(
  env: Env,
  state: WorkState,
  previousUnit: Unit | undefined,
  previousHat: string | undefined,
): Promise<void> {
  await logActivity(env, {
    entry: `Work ownership transferred: ${previousUnit ?? "(unassigned)"}${previousHat ? `/${previousHat}` : ""} -> ${state.unit}/${state.hat}`,
    type: "Activity",
    area: state.unit,
    activity: `Handoff ${state.handoffId} picked up by ${state.unit}; Work ${state.workId} now records that Unit, Hat and Action.`,
    decisionRationale:
      "The Handoff's destination facts (To Unit / To Hat) are the source of truth for who owns the work, so the Work's recorded Unit/Hat/Action are updated to match at pickup -- every dispatch point (callback prefixes, awaiting replies, declared Skills, Access authority, the sessions index) resolves against the receiving Unit from here on.",
    outcome: "Complete",
    workId: state.workId,
  });
}

/**
 * Reads the Handoff this Work was picked up from and adopts its destination
 * as this Work's recorded ownership. Mutates `state` in place only once the
 * whole destination has validated; returns the same state object.
 *
 * A destination identical to what the Work already records (the external
 * path, or a same-Unit continuation) is a strict no-op: no field is touched,
 * no Activity is written, so an already-correct session keeps behaving
 * exactly as it did.
 */
export async function adoptHandoffOwnership(env: Env, state: WorkState, expectedUnit: Unit): Promise<WorkState> {
  const adoption = await adoptDestinationOn(state, env, expectedUnit);
  if (adoption.changed) {
    await logOwnershipTransfer(env, state, adoption.previousUnit, adoption.previousHat);
  }
  return state;
}

/**
 * Maps what `WorkSession.runUnderRecordedSkills` returned for a pickup into
 * an explicit `PickupResult`.
 *
 * WHY THIS EXISTS. `runUnderRecordedSkills` is shared with the three
 * non-pickup callers (awaiting replies and research continuations), so when
 * Hat resolution or the recorded Action's Skill resolution fails it returns
 * the WorkState it was given, cast to its type parameter -- exactly right for
 * those callers, but not a PickupResult. Fed to `runWithAdoptedOwnership`
 * unadapted, such a value has no `outcome`, and a missing `outcome` must
 * never be read as "not refused": that is how a Skill refusal once became a
 * transfer Activity entry for a claim that never happened.
 *
 * THE MAPPING. The wrapper's refusal fallback is the very state object it
 * was handed (`state as unknown as T`), so identity with the staged state
 * the pickup passed in is precisely "no handler result exists" -- that
 * becomes an explicit refusal. Anything else is the handler's own
 * `PickupResult`, passed through for `runWithAdoptedOwnership` to validate
 * strictly before anything is written or committed.
 */
export function pickupResultFromSkillRun(raw: unknown, state: WorkState): PickupResult {
  if (raw === state) return { outcome: "refused", state };
  return raw as PickupResult;
}

/**
 * Fail-closed validation of a pickup's result: only an explicit, well-formed
 * `PickupResult` may decide what commits. A result that is not an object, an
 * unknown `outcome`, or a `claimed`/`refused` result carrying no WorkState
 * throws BEFORE the transfer Activity entry is written and BEFORE the
 * candidate is returned for saving -- so a malformed result can never be
 * interpreted as a successful claim.
 *
 * The WorkState itself must also be a well-formed record of THE Work being
 * processed (the required fields of `WorkState` in src/types.ts):
 * `workId` a non-empty string, `chatId` a valid number, `stage` a non-empty
 * string -- and `workId` must name the very Work this pickup ran for, so a
 * result carrying a different Work's identity can never be persisted in
 * place of this one.
 */
function assertValidPickupResult(result: unknown, workId: string): asserts result is PickupResult {
  const malformed = (why: string) =>
    new Error(`Handoff pickup produced an invalid PickupResult (${why}) -- refusing to treat it as a claim, so no ownership is committed and no transfer Activity is written.`);
  if (!result || typeof result !== "object") {
    throw malformed(`value ${String(result)}`);
  }
  const { outcome, state } = result as Partial<PickupResult>;
  if (outcome !== "claimed" && outcome !== "refused") {
    throw malformed(`unknown outcome ${JSON.stringify(outcome)}`);
  }
  if (!state || typeof state !== "object") {
    throw malformed(`"${outcome}" result without a WorkState`);
  }
  const work = state as Partial<WorkState>;
  if (typeof work.workId !== "string" || work.workId.length === 0) {
    throw malformed(`WorkState without a workId`);
  }
  if (typeof work.chatId !== "number" || !Number.isFinite(work.chatId)) {
    throw malformed(`WorkState with an invalid chatId ${JSON.stringify(work.chatId)}`);
  }
  if (typeof work.stage !== "string" || work.stage.length === 0) {
    throw malformed(`WorkState without a stage`);
  }
  if (work.workId !== workId) {
    throw malformed(`WorkState for Work ${JSON.stringify(work.workId)}, not the Work this pickup is processing (${JSON.stringify(workId)})`);
  }
}

/**
 * The pickup boundary every scheduled runner wraps its handler in: adopt the
 * Handoff's destination as this Work's ownership on an independent staged
 * candidate, run the handler against it, and commit ownership (plus the
 * transfer Activity entry) only after a successful claim.
 *
 * If the handler reports `refused`, the original WorkState is returned
 * unchanged -- no ownership mutation, no staged-interaction clearing, no
 * transfer Activity entry, and no candidate mutation is committed.
 *
 * If the handler reports `claimed`, the handler's resulting WorkState is
 * returned and the transfer Activity entry is written once, after the
 * successful claim result. The result itself is validated first
 * (`assertValidPickupResult`): anything that is not an explicit, well-formed
 * PickupResult -- including a malformed WorkState or one carrying a
 * different Work's identity -- throws instead of being read as a claim.
 *
 * Any failure (a destination that cannot be established, an unregistered
 * Hat/Action) propagates before the handler runs, which is what makes it
 * fail closed -- nothing is claimed or persisted and the Handoff stays
 * Pending.
 */
export async function runWithAdoptedOwnership(
  env: Env,
  state: WorkState,
  expectedUnit: Unit,
  run: (state: WorkState) => Promise<PickupResult>,
): Promise<WorkState> {
  // Preserve the original WorkState; the handler runs against an independent
  // staged candidate so a refusal commits nothing.
  const original = state;
  const candidate = structuredClone(state);
  const adoption = await adoptDestinationOn(candidate, env, expectedUnit);
  const result = await run(candidate);
  // Reject an invalid or unknown result BEFORE anything is written or
  // committed: no transfer Activity, no candidate ownership, no staged-
  // interaction clearing can happen on the strength of a malformed value,
  // and the result must be a well-formed WorkState of THIS Work.
  assertValidPickupResult(result, candidate.workId);
  if (result.outcome === "refused") {
    return original;
  }
  // claimed: commit the candidate (ownership already adopted on it) and write
  // the transfer Activity entry once, after the successful claim result.
  if (adoption.changed) {
    await logOwnershipTransfer(env, candidate, adoption.previousUnit, adoption.previousHat);
  }
  return result.state;
}
