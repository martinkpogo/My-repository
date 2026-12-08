import type { Env, Unit } from "./types";
import { withLiveStatus } from "./runtime/liveStatus";
import { sendMessage, sendOperationsMessage, type InlineButton } from "./telegram";
import { enigChatReply, generalChatReply } from "./chat";
import { resolveWorkspaceRouting, type WorkspaceDecision } from "./workspaceRouter";
import { classifyDataLookupRequest, runConversationalDataLookup } from "./dataLookup";
import { findUnitManifest } from "./units/registry";
import { isMarketingHat, TASK_MANAGER } from "./hats/registry";
import { resolveUnitRequest, tryResolveUnitAction } from "./units/dispatch";
import { continueExistingWork } from "./workContinuation";
import { taskCommandFor, TASK_COMMAND_HINT } from "./units/operations/operationsManifest";
import {
  getActiveWorkId,
  getReplyMessageWorkId,
  getSessionStub,
  markEnigCoworkOffer,
  newWorkId,
  resolveStreamForThread,
  SALES_DIRECT_ENTRY_PAUSED,
  setActiveWorkId,
  setWorkspaceMode,
} from "./sessionRouting";
import { consumeTypedOfferAnswer, type ConsumedSuggestion } from "./enigSuggestion";

// Every primitive previously defined directly in this file (newWorkId,
// getActiveWorkId/setActiveWorkId, getReplyMessageWorkId/
// setReplyMessageWorkId, getSessionStub, resolveStreamForThread/
// resolveUnitForThread/threadIdForUnit, SALES_DIRECT_ENTRY_PAUSED) now lives in
// sessionRouting.ts -- re-exported here so every existing `from "./router"`
// import keeps working unchanged. See sessionRouting.ts's doc comment for
// why: checkHandoffs.ts needs these same primitives, and this file now
// needs to call back into checkHandoffs.ts -- splitting the primitives out
// breaks that circular dependency. Picking an already-existing workId back
// up is the other half of that story and lives in workContinuation.ts:
// one path shared by this file's two association blocks below, the
// /sessions switch button, and Matter Continue.
export * from "./sessionRouting";

// Every other Unit's chat is business_sensitive (see chatSensitivityForUnit
// in chat.ts) and should normally succeed, so seeing this message there
// points to a genuine provider failure, not policy.
const AI_UNAVAILABLE_MESSAGE =
  "Couldn't generate a reply -- no AI provider is currently available. This points to a genuine provider failure, not an access restriction; please try again shortly.";

// User-facing text for a Sales enquiry that arrives while
// SALES_DIRECT_ENTRY_PAUSED is true. Kept as one constant so the DM path and
// the Workspace-stream path can't drift apart.
const SALES_PAUSED_MESSAGE =
  "Sales Executive intake is paused here in this runtime by standing policy until an AI provider with an acceptable personal-data/training policy is available. This enquiry was not processed here -- it is being handled by the isolated Sales Executive project in Claude (with its own Notion and Gmail access), which owns and actively works this domain now.";

export async function routeIncomingText(
  env: Env,
  chatId: number,
  text: string,
  threadId?: number,
  options: {
    forceNewEnquiry?: boolean;
    replyToMessageId?: number;
    /** Set when Martin's confirmed ENIG offer re-sends the addressed text, so it never goes back to ENIG. */
    routedByEnig?: boolean;
    // Test-only injection seam, mirroring the AiPolicyExecutor injection
    // pattern already used in ai/policy.ts. Production callers never pass
    // this -- the real resolveWorkspaceRouting always runs. It exists so
    // tests can verify routeIncomingText/dispatchCowork's own dispatch
    // logic (which Unit/capability a given WorkspaceDecision reaches)
    // without depending on real KV-backed mode/clarification state.
    resolveRouting?: typeof resolveWorkspaceRouting;
    // Test-only injection seam for Chat's Unit manifest lookup, same
    // rationale as resolveRouting above. Production callers never pass
    // this -- the real findUnitManifest always runs. Exists so tests can
    // exercise Chat mode's action-dispatch wiring (tryResolveUnitAction)
    // against a toy UnitManifest instead of depending on a real Unit's
    // full business logic and registered AI tasks.
    resolveUnitManifestForChat?: typeof findUnitManifest;
  } = {},
): Promise<void> {
  if (text.startsWith("/")) return; // commands handled by caller

  if (!options.forceNewEnquiry) {
    // 1. Existing WorkSession association -- takes precedence over Workspace
    // mode entirely. Continuing already-governed work is never re-routed
    // through mode/responsibility resolution.

    // 1a. Explicit reply-to-message association (reply_msg:<messageId> -> workId)
    if (options.replyToMessageId) {
      const matchedWorkId = await getReplyMessageWorkId(env, options.replyToMessageId);
      if (matchedWorkId) {
        const continued = await continueExistingWork(env, chatId, threadId, matchedWorkId, text);
        if (continued.kind === "continued") return;
      }
    }

    // 1b. Active pointer check for non-DM topic streams
    const streamType = resolveStreamForThread(env, threadId);
    if (streamType !== "dm") {
      const activeId = await getActiveWorkId(env, chatId, threadId);
      if (activeId) {
        const continued = await continueExistingWork(env, chatId, threadId, activeId, text);
        if (continued.kind === "continued") return;
      }
    }
  }

  const groupChatId = env.TELEGRAM_GROUP_CHAT_ID ? Number(env.TELEGRAM_GROUP_CHAT_ID) : undefined;
  if (groupChatId !== undefined && chatId === groupChatId && threadId === undefined) {
    // General/main chat in supergroup: not an interactive Hat workspace. Fail closed.
    return;
  }

  if (threadId === undefined) {
    // Private DM: not an ENIG interactive workspace. Fail closed.
    return;
  }

  const streamType = resolveStreamForThread(env, threadId);
  if (streamType === "unmapped") {
    await sendMessage(env, chatId, "This topic isn't mapped to a Stream yet.", undefined, threadId);
    return;
  }

  if (streamType === "operations") {
    await sendMessage(
      env,
      chatId,
      "The Operations topic is reserved for background operational telemetry and system reporting. Interactive requests should be sent in the Workspace topic.",
      undefined,
      threadId,
    );
    return;
  }

  if (streamType === "tasks") {
    await routeTasksStream(env, chatId, threadId, text);
    return;
  }

  // A conversation about what's in one of ENIG's own databases -- checked
  // here, before mode resolution, for the same reason the /lookup command
  // (index.ts) is never mode-dependent: it never creates or touches
  // governed work, only reads, so there is no reason a plain lookup
  // question ("check the Matters database") should ever hit Cowork's
  // Unit/Hat ownership clarification gate just because free text with no
  // explicit addressee is currently unresolved in that mode. Deliberately
  // bypasses any pending Cowork clarification too -- the original governed
  // request that triggered it is untouched and will still be asked about
  // on the next non-lookup message.
  //
  // Runs unconditionally ahead of every other message in this stream now
  // (not just Chat mode's own fallback, as before), so a failure here must
  // never take down message processing for a completely unrelated
  // enquiry/Cowork dispatch -- fail open into ordinary routing below,
  // exactly like recentActivitySnapshot's own Notion-read fallback in
  // chat.ts, rather than letting the webhook's top-level catch turn every
  // message into "something went wrong" whenever the classifier, the
  // lookup's own Notion read, or the conversational reply has a transient
  // failure.
  let lookupReply: string | undefined;
  try {
    // Universal live status covers this check too: it is ENIG's first step on every message.
    lookupReply = await withLiveStatus(env, { chatId, threadId, header: "ENIG" }, async () => {
      const lookup = await classifyDataLookupRequest(env, text);
      return lookup ? runConversationalDataLookup(env, chatId, threadId, lookup.source, lookup.filter, text) : undefined;
    });
  } catch (err) {
    console.error("Data lookup check failed -- falling through to ordinary Workspace routing", err);
  }
  if (lookupReply !== undefined) {
    await sendMessage(env, chatId, lookupReply, undefined, threadId);
    return;
  }

  // Workspace stream, no existing WorkSession association. 2. Explicit
  // Workspace mode decides Chat vs Cowork -- fully deterministic, no AI
  // provider call anywhere in resolveWorkspaceRouting (see
  // workspaceRouter.ts). This is still only a routing decision: every
  // governed Unit entry point below runs in full, unmodified, with every
  // approval/Handoff/token-boundary/fail-closed check it already had.
  const resolveRouting = options.resolveRouting ?? resolveWorkspaceRouting;
  const decision = await resolveRouting(env, chatId, threadId, text);

  if (decision.mode === "blocked") {
    return;
  }

  if (decision.mode === "clarify") {
    await sendMessage(env, chatId, decision.question, undefined, threadId);
    return;
  }

  if (decision.mode === "chat") {
    // 3. Workspace mode = Chat. Per the ENIG Operating Model design doc's
    // 2026-09-28 decision ("Chat is action-capable, not read-only"), Chat
    // now attempts the same Unit/Hat/Action resolution and dispatch
    // Cowork uses (tryResolveUnitAction -- same Action Registry, same
    // approval-gate semantics for privileged writes) whenever an
    // addressee resolved to a Unit with a registered manifest, before
    // falling back to plain conversation. Unlike Cowork, an unresolved
    // action never blocks with a clarifying question -- it falls straight
    // through to the existing conversational reply, since low-friction
    // chat (not forcing explicit direction) is the whole point of this
    // mode. A Unit with no manifest yet (most of them, as of this
    // decision) always falls through here, exactly as before.
    if (decision.unit) {
      const manifest = (options.resolveUnitManifestForChat ?? findUnitManifest)(decision.unit);
      if (manifest) {
        const dispatchResult = await tryResolveUnitAction(env, manifest, { chatId, threadId }, text);
        if (dispatchResult.kind === "handled") {
          return;
        }
        if (dispatchResult.kind === "continue") {
          const workId = newWorkId();
          const stub = getSessionStub(env, workId);
          await stub.init(workId, chatId, decision.unit, dispatchResult.hat, threadId);
          await setActiveWorkId(env, chatId, threadId, workId);
          // The Work exists now -- attribute the resolved execution to it
          // before the Worker consumes it.
          dispatchResult.execution.work_id = workId;
          await stub.handleUnitAction(dispatchResult.execution, text);
          return;
        }
        // "ambiguous" -- fall through to ordinary conversation below.
      }
    }
    if (!decision.unit) {
      // No Unit addressed: ENIG answers, or offers the Hat that owns the
      // work for Martin's confirmation (Martin, 2026-11-17;
      // src/enigSuggestion.ts). Nothing is dispatched here -- the tap on the
      // confirmation is what enters Cowork and starts the work.
      if (options.routedByEnig) {
        // The addressed text Martin confirmed did not resolve to a Unit: never ask ENIG again (no loop).
        await sendMessage(env, chatId, "That could not be handed to a Hat automatically -- nothing was started.", undefined, threadId);
        return;
      }
      // A plain typed "yes" / "no" answers a waiting Enter-Cowork offer, like
      // its button (Martin, 2026-11-17).
      const typed = await consumeTypedOfferAnswer(env, chatId, threadId, text);
      if (typed) {
        await actOnEnigOffer(env, chatId, threadId, typed);
        return;
      }
      const enig = await enigChatReply(env, chatId, threadId, text);
      await deliverEnigReply(enig, (t, b) => sendMessage(env, chatId, t, b, threadId).then(() => undefined));
      return;
    }
    const reply = await generalChatReply(env, decision.unit, chatId, threadId, text);
    await sendMessage(env, chatId, reply || AI_UNAVAILABLE_MESSAGE, undefined, threadId);
    return;
  }

  // decision.mode === "cowork" from here.
  // routedByEnig is set only by Martin's confirmed ENIG offer: the Hat was
  // matched once, on responsibilities, and he confirmed it, so it is final.
  await dispatchCowork(env, chatId, threadId, text, decision, { confirmedHat: options.routedByEnig === true });
}

/** Martin's request without the "<Hat>, " the confirmed offer re-sent it with -- the task text the Hat works from. */
export function withoutAddressee(text: string, hat: string): string {
  const prefix = `${hat}, `;
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/**
 * Martin's answer to ENIG's owning-Hat offer, by tap (index.ts) or typed
 * yes/no (above). A start marks the thread as offer-entered, switches it to
 * Cowork FIRST, then re-sends his original message addressed to that Hat --
 * the exact path his own typed "<Hat>, <request>" takes in Cowork.
 * routedByEnig: if it somehow resolves with no Unit, it never goes back to
 * ENIG (no loop).
 */
export async function actOnEnigOffer(env: Env, chatId: number, threadId: number | undefined, consumed: ConsumedSuggestion): Promise<void> {
  if (consumed.kind === "unavailable") {
    await sendMessage(env, chatId, "That suggestion was already used or has expired. Nothing was started.", undefined, threadId);
    return;
  }
  if (consumed.kind === "declined") {
    await sendMessage(env, chatId, "OK, nothing started.", undefined, threadId);
    return;
  }
  // Marked before the mode write: the marker is what lets the terminal Work
  // send this thread back to Chat (sessionRouting.ts).
  await markEnigCoworkOffer(env, chatId, threadId);
  await setWorkspaceMode(env, chatId, threadId, "cowork");
  await sendMessage(env, chatId, `Entering Cowork as ${consumed.addressee}…`, undefined, threadId);
  await routeIncomingText(env, chatId, consumed.addressedText, threadId, { forceNewEnquiry: true, routedByEnig: true });
}

/**
 * What happens to ENIG's reply (Martin, 2026-11-17): a ROUTE line is a
 * CONFIRMATION -- "This is <Hat>'s work. Enter Cowork as <Hat> and start?"
 * with Enter Cowork / Not now buttons -- and dispatch happens only when
 * Martin taps it (index.ts's ENIG_SUGGEST_CALLBACK switches the thread to
 * Cowork and re-sends his original message addressed to that Hat through
 * routeIncomingText); an ASK line is his question with one button per
 * candidate, a pick starting at once in Cowork; anything else is ENIG's
 * answer, sent as it is. `send` is the caller's.
 */
export async function deliverEnigReply(
  enig: { text: string; buttons?: InlineButton[][] },
  send: (text: string, buttons?: InlineButton[][]) => Promise<void>,
): Promise<void> {
  await send(enig.text || AI_UNAVAILABLE_MESSAGE, enig.text ? enig.buttons : undefined);
}

/**
 * Enters the existing governed execution path for a "cowork" routing
 * decision. This function selects WHICH existing entry point to call; it
 * does not reimplement any of them. Every manifest-registered Unit uses the
 * exact same stub.init(...) + handleUnitAction(...) call, driven by the
 * shared Organization/Action Resolution boundaries, and the exact same
 * approval/Handoff/token-safety/fail-closed gates inside it as before this
 * router existed. A Unit with no registered manifest (Creative & Design,
 * Operations) fails closed with an explicit message rather than inventing a
 * new execution path.
 */
export async function dispatchCowork(
  env: Env,
  chatId: number,
  threadId: number | undefined,
  text: string,
  decision: Extract<WorkspaceDecision, { mode: "cowork" }>,
  opts: { confirmedHat?: boolean } = {},
): Promise<void> {
  if (decision.unit === "Marketing" && opts.confirmedHat && isMarketingHat(decision.hat)) {
    // A Hat Martin confirmed on ENIG's offer (Martin, 2026-11-17): the match
    // was made once, on responsibilities, and he confirmed it -- Marketing's
    // intake does not match again. If the work turns out not to be this
    // Hat's, its own step proposes a transition he approves.
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, "Marketing", decision.hat, threadId);
    await setActiveWorkId(env, chatId, threadId, workId);
    await stub.handleConfirmedMarketingRequest(withoutAddressee(text, decision.hat));
    return;
  }
  if (decision.unit === "Marketing") {
    // COMPATIBILITY PATH -- Marketing is the one manifest Unit that does NOT
    // dispatch through the generic resolution path below: its own intake
    // (marketingManifest.handleMarketingIntake) resolves WHICH Marketing Hat
    // owns the request and captures the task text before any manifest
    // Action dispatch. The generic contract CAN now express that resolution
    // (the manifest declares hatRelationships and resolveOrganization
    // evaluates them -- see UnitManifest.hatRelationships), but the branch
    // stands for behaviour equivalence, not capability: Marketing's intake
    // holds an ambiguous Work on awaiting: marketing_clarification so the
    // next reply re-runs classification, which the generic ambiguity path
    // (reply, no Work) does not. Recorded as a known migration gap until
    // that equivalence is deliberately built and proven. Which Unit was
    // addressed is already resolved deterministically by workspaceRouter
    // either way.
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, "Marketing", decision.hat ?? "Marketing", threadId);
    await setActiveWorkId(env, chatId, threadId, workId);
    await stub.handleMarketingRequest(text);
    return;
  }

  if (decision.unit === "Sales" && decision.hat !== "Lead Generation Specialist" && SALES_DIRECT_ENTRY_PAUSED) {
    // Sales Progression direct entry is deliberately paused. Lead Discovery
    // is a separate specialization and is independent of that pause by
    // design (see sessionRouting.ts's own doc comment) -- it dispatches
    // through the generic manifest path below, which is why this gate
    // exempts it.
    console.error(`Sales Executive direct entry paused — enquiry not processed (chat ${chatId})`);
    await sendMessage(env, chatId, SALES_PAUSED_MESSAGE, undefined, threadId);
    return;
  }

  // Unit Registry manifest dispatch (ENIG Operating Model, "The Unit
  // Registry") -- the ONE generic path, not a per-Unit branch: Sales
  // (including Lead Discovery), Finance, Strategy
  // and Business Development all resolve Organization + Action statelessly
  // through resolveUnitRequest here, exactly as they did through their
  // former hardcoded branches/Stage 2 classification, and enter the same
  // WorkSession entry handlers those branches called. Creative & Design and
  // Operations fall through to the UNSUPPORTED path below exactly as
  // before, since neither has a manifest yet.
  const manifest = findUnitManifest(decision.unit);
  if (manifest) {
    const dispatchResult = await resolveUnitRequest(env, manifest, { chatId, threadId }, text, decision.hat);
    if (dispatchResult.kind === "handled" || dispatchResult.kind === "ambiguous") {
      // "handled" already replied (a read action's answer, or the
      // clarifying question Resolution sends on ambiguity -- Cowork's
      // ambiguity path always replies itself). "ambiguous" is unreachable
      // from resolveUnitRequest (see its own doc) -- included only to
      // narrow against the shared UnitDispatchResult type.
      return;
    }
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, decision.unit, dispatchResult.hat, threadId);
    await setActiveWorkId(env, chatId, threadId, workId);
    // The Work exists now -- attribute the resolved execution to it before
    // the Worker consumes it.
    dispatchResult.execution.work_id = workId;
    await stub.handleUnitAction(dispatchResult.execution, text);
    return;
  }

  // Creative & Design, Operations: no existing chat-triggered governed
  // entry point -- fabricating a direct-chat entry point here would be a
  // parallel execution implementation, not routing into an existing one.
  console.error(`Workspace router: Cowork resolved for ${decision.unit}, which has no existing chat-triggered governed entry point (chat ${chatId})`);
  // This is a genuine UNSUPPORTED resolution -- responsibility resolved
  // correctly, but no execution path exists for it. The reply below goes
  // only to the Workspace topic it came from, reading like any other
  // response; without this, the fact that Cowork dispatch is a known no-op
  // for this Unit is invisible everywhere else. Mirrors the same
  // Operations-visibility pattern already used for other operational
  // signals (see e.g. WorkSession's alertPendingApprovalBacklog).
  await sendOperationsMessage(
    env,
    `⚠️ Cowork resolved to ${decision.unit}${decision.hat ? `/${decision.hat}` : ""}, which has no existing chat-triggered governed entry point -- nothing was started. (chat ${chatId})`,
  ).catch((err) => console.error("Failed to send UNSUPPORTED-Unit Operations notice", err));
  await sendMessage(
    env,
    chatId,
    `ENIG doesn't yet have a way to start governed ${decision.unit} work directly from chat in this runtime -- that Unit's governed work currently only begins via an existing workflow (e.g. a Handoff from another Unit). Nothing was started.`,
    undefined,
    threadId,
  );
}

/**
 * The Tasks stream (Martin, 2026-12-08): every message in that topic is
 * addressed to the Operations Unit's Task Manager Hat, the way an addressee
 * in the Workspace stream reaches its Hat. It goes through the same
 * Organization + Action Resolution as Cowork (resolveUnitRequest), with the
 * Hat pre-addressed and replies kept in this topic ("thread" route). No data
 * lookup, mode resolution or ENIG conversation runs here.
 *
 * Fails closed: without a registered Operations manifest declaring the Task
 * Manager, nothing is dispatched. Stage 1 declares only a read Action, so a
 * "continue" (an internal/write Action needing a WorkSession) is refused
 * rather than started.
 */
async function routeTasksStream(env: Env, chatId: number, threadId: number, text: string): Promise<void> {
  const unit = TASK_MANAGER.unit as Unit;
  const manifest = findUnitManifest(unit);
  if (!manifest || !manifest.hats[TASK_MANAGER.name]) {
    await sendMessage(env, chatId, "The Task Manager isn't available in this worker yet -- nothing was done.", undefined, threadId);
    return;
  }
  // Fixed command words name the Action with no AI (Martin, 2026-12-08); anything else is interpreted by the AI, and the hint is shown if that fails.
  const result = await resolveUnitRequest(env, manifest, { chatId, threadId }, text, TASK_MANAGER.name, "thread", {
    requestedAction: taskCommandFor(text),
    clarifyHint: TASK_COMMAND_HINT,
  });
  if (result.kind === "continue") {
    // A write Action (add_task / update_task): the same WorkSession entry every Cowork write uses.
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, unit, result.hat, threadId);
    await setActiveWorkId(env, chatId, threadId, workId);
    result.execution.work_id = workId;
    await stub.handleUnitAction(result.execution, text);
  }
}
