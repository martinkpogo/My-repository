import type { Env } from "./types";
import type { TelegramUpdate, InlineButton } from "./telegram";
import { answerCallbackQuery, sendMessage, setWebhook } from "./telegram";
import {
  clearEnigCoworkOffer,
  deliverEnigReply,
  getActiveWorkId,
  actOnEnigOffer,
  getSessionStub,
  newWorkId,
  resolveStreamForThread,
  getWorkspaceMode,
  routeIncomingText,
  setActiveWorkId,
  setCoworkClarificationPending,
  setWorkspaceMode,
} from "./router";
import {
  checkStaleHandoffs,
  discoverPendingHandoffsAllUnits,
  maybeAutoContinueCheckHandoffs,
  runCheckHandoffs,
} from "./checkHandoffs";
import { startGoogleDocsSmokeFlow } from "./googleDocsSmokeFlow";
import { handleLeadDiscoverySignal, LEAD_COMMAND_PATTERN } from "./units/sales/leadDiscovery";
import { parseResearchCommand } from "./runtime/operatorResearch";
import { runDataLookup, LOOKUP_SOURCES, type LookupSource } from "./dataLookup";
import { notifyDiscoveryRunSummary, runAutonomousLeadDiscovery } from "./units/sales/leadGenerationDiscovery";
import { findUnitManifest, getUnitManifests } from "./units/registry";
import { resolveRecordedActionSkills } from "./runtime/actionSkills";
import {
  handleGoogleOAuthStart,
  handleGoogleOAuthCallback,
  handleGoogleDriveTest,
  cleanupDefaultGoogleAccount,
} from "./googleOAuth";
import { pollGoogleDocComments } from "./googleDocComments";
import { pollGoogleSheetComments } from "./googleSheetComments";
import { handleNotionWebhookRequest } from "./notionWebhook";
import { handleWorkSessionState } from "./workSessionInspect";
import { handleResultGateSmokeRequest } from "./resultGateSmokeRoute";
import { handleResultGateSmokeInspect } from "./resultGateSmokeInspect";
import { MATTER_CURRENT_WORK_PREFIX, continueMatterWork } from "./matterContinuation";
import { continueExistingWork, resumeNotice } from "./workContinuation";
import { CRON_STAMP_MIN_INTERVAL_MS, kvDelete, kvGet, kvList, kvPut, kvPutHeartbeat, maybeSweepKvFallback, kvFallbackStatus, sweepKvFallback } from "./kvStore";
import { maybeSendMorningBrief } from "./morningBrief";
import { maybeRunWeeklyCalendarCheck } from "./units/operations/weeklyCalendars";
import { maybeRunDoneCheck } from "./units/operations/doneCheck";
import { maybeOfferRecurring } from "./units/operations/recurring";
import { maybeSendMonthlyDelivery } from "./units/operations/delivery";
import { maybeSendWeeklyReview } from "./units/operations/reminders";
import { maybeSendMorningPlan, maybeSendWrapUp } from "./units/operations/coach";
import { consumeEnigSuggestion, ENIG_SUGGEST_CALLBACK } from "./enigSuggestion";
import { consumeRecordsOffer, ENIG_RECORDS_CALLBACK } from "./enigRecords";
import { enigChatReply } from "./chat";
import { claimTelegramUpdate } from "./telegramDedup";
import { parseCallbackData } from "./telegramCallbackData";
// Installs universal web research on the shared AI executor (Martin, 2026-11-11).
import { handleWebResearchCallback } from "./runtime/webResearch";
// Installs the shared Consultancy Profile context for every Hat step (Martin, 2026-11-13).
import "./runtime/businessContext";
import { WEB_RESEARCH_CALLBACK } from "./runtime/webLookupAllowance";
import { humanizeStage, loadSessionsIndexForRead, sessionRowText } from "./sessionsIndex";
import { handleDriveNotifyRequest, handleRegisterDriveWatchRequest, handleRenewDriveWatchesRequest, handleDriveWatchStatusRequest } from "./googleDriveWatch";
import { isAdminAuthorized } from "./adminAuth";

export { WorkSession } from "./session";
// The per-Doc lock for the Drive notification path. Exported from the Worker
// entry point because that is where Cloudflare resolves a DO class_name to its
// implementation -- without this export the DRIVE_DOC_LOCK binding fails to
// load at boot.
export { DriveDocLock } from "./driveDocLock";

// WP8: assemble (and thereby validate) the Unit Registry at module load,
// before any request is ever served: every Hat of every Unit manifest is
// checked once here at isolate boot, so a malformed manifest fails the
// test/deploy gate and then boot itself -- never a live request mid-run.
// registry.ts's own module body cannot do this: the documented access.ts
// cycle makes reading manifest bindings at that top level a TDZ crash for
// manifest-first entry points, so the registry validates where it is
// assembled, and this Worker-entry call forces that assembly to happen at
// the production module load.
getUnitManifests();

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("ok");
    }

    // Externally-created Handoff detection -- a Handoff queued directly in
    // Notion (e.g. by the isolated Sales Claude Project) rather than by
    // this Worker's own code. See notionWebhook.ts for the full
    // authentication/filtering contract; this route only wires it up.
    if (url.pathname === "/notion/webhook" && request.method === "POST") {
      return handleNotionWebhookRequest(request, env, ctx);
    }

    // Google Drive files.watch push notifications. Unlike the webhooks above,
    // this one is NOT authenticated by a shared request secret -- Drive has no
    // signature to verify. Instead each registered channel carries its own
    // secret, minted at registration and sent back by Drive as
    // X-Goog-Channel-Token, so the receiver authenticates the CHANNEL and reads
    // the affected document from that channel's trusted record. See
    // googleDriveWatch.ts for the full trust boundary; this route only wires it
    // up and passes the background-execution context through.
    if (url.pathname === "/google/drive/notify" && request.method === "POST") {
      return handleDriveNotifyRequest(request, env, ctx);
    }

    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (header !== env.TELEGRAM_WEBHOOK_SECRET) {
          return new Response("forbidden", { status: 403 });
        }
      }
      const update = (await request.json()) as TelegramUpdate;
      // A redelivered update (Telegram retries a slow answer) is acknowledged and never processed twice -- see claimTelegramUpdate.
      if (!(await claimTelegramUpdate(env, update.update_id))) return new Response("ok");
      try {
        await handleUpdate(env, update);
      } catch (err) {
        console.error("Unhandled error processing Telegram update", err, JSON.stringify(update));
        await notifyMartinOfFailure(env, update).catch((notifyErr) =>
          console.error("Failed to notify Martin of unhandled webhook error", notifyErr),
        );
      }
      return new Response("ok");
    }

    // Fed by a Gmail-polling Apps Script (or any other email source) —
    // treats the email body as a new incoming enquiry, exactly as if it had
    // been typed into the Sales topic. Shared-secret gated.
    if (url.pathname === "/email/webhook" && request.method === "POST") {
      const secret = request.headers.get("X-Email-Webhook-Secret");
      if (!env.EMAIL_WEBHOOK_SECRET || secret !== env.EMAIL_WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const body = (await request.json()) as { from?: string; subject?: string; text?: string };
      if (!body.text) return new Response("Missing text", { status: 400 });

      // Martin's preferred front door is DM (see routeIncomingText's DM
      // fallback and enigChatReply) -- an email-sourced enquiry lands
      // there too, rather than a Unit topic, so every Unit/Hat's work
      // reaches him in one place.
      const chatId = Number(env.MARTIN_TELEGRAM_USER_ID);
      const threadId = undefined;
      const enquiryText = `Email enquiry${body.from ? ` from ${body.from}` : ""}${body.subject ? ` — "${body.subject}"` : ""}:\n\n${body.text}`;
      await routeIncomingText(env, chatId, enquiryText, threadId, { forceNewEnquiry: true });
      return new Response("ok");
    }

    // Google Workspace OAuth start endpoint. Gated on the webhook secret key parameter.
    // PKCE verifier and state are saved in KV (1800s TTL) for callback consumption.
    if (url.pathname === "/oauth/google/start" && request.method === "GET") {
      return handleGoogleOAuthStart(request, env);
    }

    // Google Workspace OAuth callback endpoint.
    // Consumes single-use state, exchanges authorization code with PKCE verifier for tokens,
    // and stores credentials persistently in KV.
    if (url.pathname === "/oauth/google/callback" && request.method === "GET") {
      return handleGoogleOAuthCallback(request, env);
    }

    // Google Drive read-only connectivity test endpoint. Gated on the webhook secret key parameter.
    if (url.pathname === "/admin/test-google-drive" && request.method === "GET") {
      return handleGoogleDriveTest(request, env);
    }

    // One-time cleanup for the "default"-keyed Google account left behind
    // by authorizations that predate GOOGLE_OAUTH_SCOPES including
    // "openid"/"email" -- see cleanupDefaultGoogleAccount's own doc
    // comment. Safe to call repeatedly: a no-op once the "default" token
    // is gone.
    if (url.pathname === "/admin/cleanup-default-google-account" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      try {
        const result = await cleanupDefaultGoogleAccount(env);
        return new Response(JSON.stringify({ ok: true, ...result }), {
          headers: { "content-type": "application/json" },
        });
      } catch (err) {
        console.error("Unhandled error in /admin/cleanup-default-google-account", err);
        return new Response(JSON.stringify({ ok: false, error: "internal error, logged" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    }

    // GOVERNED GOOGLE DOCS SMOKE (LOG-1069 live verification; Martin-approved
    // option (b)): runs EXACTLY one registered google_docs.create_and_verify
    // through the shared Tool Registry on a genuine smoke Work, against the
    // DISPOSABLE folder configured in runtime state
    // (google_smoke_test_folder:<account>) -- never the production proposal
    // folder. Gated on the admin key like every other admin endpoint, and
    // fail-closed inside the smoke itself: a missing folder configuration,
    // an unresolvable account set (the proposal flow's exactly-one rule) or
    // a Work that cannot be established all refuse BEFORE any Google
    // request. The Work id is generated fresh per call, so every run is its
    // own governed Work with its own durable operation records; the JSON
    // response carries the Registry outcome (state, reason, document id/url
    // when one exists) and no credentials.
    if (url.pathname === "/admin/smoke-google-docs" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      const workId = `smoke-googledocs-${crypto.randomUUID()}`;
      try {
        const stub = getSessionStub(env, workId);
        const result = await stub.runGoogleDocsSmoke(workId);
        return new Response(JSON.stringify({ ok: true, ...result }), {
          headers: { "content-type": "application/json" },
        });
      } catch (err) {
        console.error("Unhandled error in /admin/smoke-google-docs", err);
        return new Response(JSON.stringify({ ok: false, error: "internal error, logged" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    }

    // One-time setup helper: registers this Worker's own /telegram/webhook URL
    // with Telegram, using the bot token already stored as a Cloudflare
    // secret. Never requires the bot token to leave Cloudflare. Gated on the
    // webhook secret you already set, so only you can trigger it.
    if (url.pathname === "/admin/register-webhook" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      const webhookUrl = `${url.origin}/telegram/webhook`;
      const res = await setWebhook(env, webhookUrl);
      const body = await res.text();
      return new Response(body, { status: res.status, headers: { "content-type": "application/json" } });
    }

    // Runs the same Handoff discovery and stale-handoff digest as the native
    // Cron Trigger (scheduled() below) -- the canonical scheduler, which
    // Cloudflare's analytics show firing (every 30 minutes, as a safety net behind the Notion webhook). This endpoint is a
    // manual/diagnostic entry point; nothing should ALSO schedule it, or
    // discovery runs twice per cycle (the GitHub Actions workflow that did
    // was removed 2026-10-12). Gated the same as every other admin endpoint.
    if (url.pathname === "/admin/run-finance-discovery" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      // Best-effort diagnostic timestamp for /admin/last-cron-run and the
      // watchdog -- must never take down the actual discovery run below it
      // (e.g. if this key's write rate is briefly exceeded). This key records
      // ANY discovery run, whatever started it; the native Cron Trigger also
      // writes its own `last_native_cron_run` so the two can be told apart.
      await kvPutHeartbeat(env, "last_cron_run", CRON_STAMP_MIN_INTERVAL_MS).catch((err) =>
        console.error("Failed to record last_cron_run", err),
      );
      try {
        const pickedUpByUnit = await discoverPendingHandoffsAllUnits(env);
        await checkStaleHandoffs(env);
        return new Response(
          JSON.stringify({
            ok: true,
            // Handoffs scheduled for pickup this run, per Unit that declares a pickup.
            handoffs_picked_up_by_unit: pickedUpByUnit,
          }),
          { headers: { "content-type": "application/json" } },
        );
      } catch (err) {
        console.error("Unhandled error in /admin/run-finance-discovery", err);
        await sendMessage(
          env,
          Number(env.MARTIN_TELEGRAM_USER_ID),
          `⚠️ The Handoff discovery run failed unexpectedly. Logged for review — will retry next cycle.`,
        ).catch((notifyErr) => console.error("Failed to notify Martin of discovery-route failure", notifyErr));
        return new Response(JSON.stringify({ ok: false, error: "internal error, logged" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    }

    // Autonomous Lead Generation Specialist discovery -- same
    // external-cron-hits-an-admin-endpoint pattern as
    // /admin/run-finance-discovery above. Meant to be hit three times a
    // day by an external scheduler (cron-job.org), not by the native
    // trigger. Independent of SALES_DIRECT_ENTRY_PAUSED -- Lead
    // Generation Specialist runs in this shared Worker regardless of
    // whether Sales Executive's isolated pipeline is paused, same as the
    // /lead command.
    if (url.pathname === "/admin/run-lead-discovery" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      try {
        // The scheduled loop runs outside any Work, so there is no Action
        // Resolution to carry Skills. The Kernel resolves the Skills the
        // `discover_leads` Action DECLARES, through the Skill Registry (with
        // integrity verification), and fails closed if that cannot be done.
        const leadGenerationHat = findUnitManifest("Sales")?.hats["Lead Generation Specialist"];
        if (!leadGenerationHat) throw new Error("Sales/Lead Generation Specialist is not registered -- cannot resolve the discovery Action's Skills");
        const summary = await runAutonomousLeadDiscovery(env, await resolveRecordedActionSkills(leadGenerationHat, "discover_leads"));
        let notificationSent = false;
        let notificationError: string | null = null;
        try {
          const chatId = Number(env.MARTIN_TELEGRAM_USER_ID);
          notificationSent = await notifyDiscoveryRunSummary(env, chatId, undefined, summary);
          if (!notificationSent) {
            notificationError = "Telegram notification returned unconfirmed or failed status";
          }
        } catch (notifyErr) {
          notificationError = notifyErr instanceof Error ? notifyErr.message : String(notifyErr);
          console.error("Failed to deliver discovery run notification digest", notifyErr);
        }

        return new Response(
          JSON.stringify({
            ok: true,
            ...summary,
            notificationSent,
            notificationError,
          }),
          { headers: { "content-type": "application/json" } }
        );
      } catch (err) {
        console.error("Unhandled error in /admin/run-lead-discovery", err);
        await sendMessage(
          env,
          Number(env.MARTIN_TELEGRAM_USER_ID),
          `⚠️ The scheduled Lead discovery run failed unexpectedly. Logged for review — will retry next cycle.`,
        ).catch((notifyErr) => console.error("Failed to notify Martin of lead-discovery failure", notifyErr));
        return new Response(JSON.stringify({ ok: false, error: "internal error, logged" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    }

    // Comment-triggered Google Doc editing -- same external-cron-hits-an-
    // admin-endpoint pattern as /admin/run-finance-discovery and
    // /admin/run-lead-discovery above. Meant to be hit every 30-60s by an
    // external scheduler (cron-job.org).
    //
    // This is the SAFETY NET, deliberately kept enabled alongside the Drive
    // files.watch notification path (/google/drive/notify). files.watch does
    // exist and does push when a watched file changes, but a notification is
    // only ever a promptness signal -- it can be lost, delayed, duplicated, or
    // arrive with no useful detail, and it names no comment. Polling remains
    // what guarantees each doc is eventually fully processed. Both paths run
    // the SAME single-document pass (processGoogleDocComments), so they cannot
    // drift in what a pass means.
    if (url.pathname === "/admin/poll-google-doc-comments" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      try {
        const result = await pollGoogleDocComments(env);
        return new Response(JSON.stringify({ ok: true, ...result }), {
          headers: { "content-type": "application/json" },
        });
      } catch (err) {
        console.error("Unhandled error in /admin/poll-google-doc-comments", err);
        return new Response(JSON.stringify({ ok: false, error: "internal error, logged" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    }

    // Admin: register a Drive files.watch channel for EXACTLY ONE explicitly
    // named Proposal Doc. Deliberately opt-in and one-at-a-time, validated
    // against this system's own watched-doc registry, Proposal-only. See
    // googleDriveWatch.ts handleRegisterDriveWatchRequest for the full
    // contract. Registering does NOT enable automatic registration and does
    // NOT touch the polling safety net. IMPLEMENTING this endpoint is not
    // permission to call it against a live Proposal Doc.
    if (url.pathname === "/admin/register-drive-watch" && request.method === "GET") {
      return handleRegisterDriveWatchRequest(request, env);
    }

    // Admin: renew every Drive watch channel that is due, for cron-job.org to
    // call DAILY (Drive watch channels expire within at most 24h). Each due
    // channel is replaced by a NEW channel, and the old one is only superseded
    // AFTER the replacement is registered and persisted. See
    // googleDriveWatch.ts handleRenewDriveWatchesRequest.
    if (url.pathname === "/admin/renew-drive-watches" && request.method === "GET") {
      return handleRenewDriveWatchesRequest(request, env);
    }

    // Diagnostic: the current state of the Drive watch surface -- every channel
    // record WITHOUT secrets, plus whether automatic registration is on.
    if (url.pathname === "/admin/drive-watch-status" && request.method === "GET") {
      return handleDriveWatchStatusRequest(request, env);
    }

    // Diagnostic: when did the cron trigger last actually run, per the
    // Worker's own record - no live-watching required, check anytime.
    if (url.pathname === "/admin/last-cron-run" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      const lastRun = await kvGet(env, "last_cron_run");
      const lastNativeRun = await kvGet(env, "last_native_cron_run");
      return new Response(JSON.stringify({ last_cron_run: lastRun ?? null, last_native_cron_run: lastNativeRun ?? null, checked_at: new Date().toISOString() }), {
        headers: { "content-type": "application/json" },
      });
    }

    // Same diagnostic as /admin/last-cron-run above, for the separate
    // cron-job.org schedule hitting /admin/poll-google-doc-comments --
    // Cloudflare's basic Workers analytics doesn't break requests down by
    // path, so this KV record is the only way to confirm that scheduler
    // is actually firing.
    if (url.pathname === "/admin/last-google-doc-comment-poll" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      const lastRun = await kvGet(env, "last_google_doc_comment_poll_run");
      return new Response(JSON.stringify({ last_google_doc_comment_poll_run: lastRun ?? null, checked_at: new Date().toISOString() }), {
        headers: { "content-type": "application/json" },
      });
    }

    // Section 5B KV/Turso fallback status: whether the Turso binding is
    // configured, the write circuit's state, how many rows are waiting in
    // the fallback, and when reconciliation last ran. `?sweep=1` drains the
    // fallback into KV on demand (the automatic sweep runs throttled from
    // the comment poll and scheduled()). Never exposes the auth token.
    if (url.pathname === "/admin/turso-fallback" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      const sweep = url.searchParams.get("sweep") === "1" ? await sweepKvFallback(env) : null;
      const status = await kvFallbackStatus(env);
      return new Response(JSON.stringify({ ...status, sweep, checked_at: new Date().toISOString() }), {
        headers: { "content-type": "application/json" },
      });
    }

    // Comment-triggered Google Sheet editing -- same pattern and same
    // rationale (no Drive push notification for comment events) as
    // /admin/poll-google-doc-comments above. Meant to be hit every 30-60s
    // by a second cron-job.org schedule.
    if (url.pathname === "/admin/poll-google-sheet-comments" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      try {
        const result = await pollGoogleSheetComments(env);
        return new Response(JSON.stringify({ ok: true, ...result }), {
          headers: { "content-type": "application/json" },
        });
      } catch (err) {
        console.error("Unhandled error in /admin/poll-google-sheet-comments", err);
        return new Response(JSON.stringify({ ok: false, error: "internal error, logged" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
    }

    // Same diagnostic as /admin/last-google-doc-comment-poll above, for
    // the separate cron-job.org schedule hitting
    // /admin/poll-google-sheet-comments.
    if (url.pathname === "/admin/last-google-sheet-comment-poll" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      const lastRun = await kvGet(env, "last_google_sheet_comment_poll_run");
      return new Response(JSON.stringify({ last_google_sheet_comment_poll_run: lastRun ?? null, checked_at: new Date().toISOString() }), {
        headers: { "content-type": "application/json" },
      });
    }

    // READ-ONLY WorkSession inspection: returns a fixed projection of one
    // WorkSession's persisted state (no identity fields -- just the work and
    // handoff pointers, stage, timestamps, and the Skill invocation sequence)
    // so an operator can recover what a blocked Strategy run actually did
    // without re-running it -- a re-run would overwrite that evidence and
    // write to the Handoff/Activity Log. Header-gated (X-Worker-Admin-Key)
    // instead of ?key= so the admin secret never appears in the URL or in
    // observability logs (wrangler.toml sets redact_query_string = false).
    // The handler makes exactly one Durable Object call: getState().
    // Isolated live Result Gate smoke test (ENIG #370, rebuilt on the current
    // gate 16 Nov 2026): the admin harness drives ONE synthetic Work through
    // the normal lifecycle; the read-only inspection reads it back (getState()
    // only). Never invoked by repository tests -- the live run is Martin's.
    if (url.pathname === "/admin/smoke-result-gate" && request.method === "GET") {
      return handleResultGateSmokeRequest(request, env);
    }
    if (url.pathname === "/admin/smoke-result-gate-inspect" && request.method === "GET") {
      return handleResultGateSmokeInspect(request, env);
    }

    if (url.pathname === "/admin/work-session-state" && request.method === "GET") {
      return handleWorkSessionState(request, env);
    }

    // Independent watchdog: meant to be pinged by a SECOND, separate external
    // scheduler (different provider than the one hitting
    // /admin/run-finance-discovery). If the discovery trigger has gone
    // silent - the external scheduler running it stopped, paused, or was
    // never set up - this notices via the Worker's own KV record and DMs
    // Martin directly, instead of the Handoff just sitting Pending forever
    // with no one told. Throttled independently so a prolonged outage
    // doesn't spam.
    if (url.pathname === "/admin/watchdog" && request.method === "GET") {
      if (!isAdminAuthorized(request, env)) {
        return new Response("forbidden", { status: 403 });
      }
      const lastRun = await kvGet(env, "last_cron_run");
      const staleMs = lastRun ? Date.now() - new Date(lastRun).getTime() : Infinity;
      const isStale = staleMs > WATCHDOG_STALE_THRESHOLD_MS;
      if (isStale) {
        const lastAlertKey = "watchdog_alert_last_sent";
        const lastAlert = await kvGet(env, lastAlertKey);
        if (!lastAlert || Date.now() - Number(lastAlert) > WATCHDOG_ALERT_MIN_INTERVAL_MS) {
          const minutesSince = lastRun ? Math.round(staleMs / 60000) : null;
          await sendMessage(
            env,
            Number(env.MARTIN_TELEGRAM_USER_ID),
            minutesSince === null
              ? `*Watchdog alert*: Finance-Handoff discovery has never run - /admin/run-finance-discovery may not be scheduled. Nothing will surface Pending Handoffs until it runs.`
              : `*Watchdog alert*: Finance-Handoff discovery hasn't run in ${minutesSince} minute(s). Check that its external scheduler (cron-job.org) is still active - until it runs, Pending Handoffs won't be picked up or reported.`,
          );
          await kvPut(env, lastAlertKey, String(Date.now()));
        }
      }
      return new Response(JSON.stringify({ ok: true, stale: isStale, last_cron_run: lastRun ?? null }), {
        headers: { "content-type": "application/json" },
      });
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    await kvPutHeartbeat(env, "last_cron_run", CRON_STAMP_MIN_INTERVAL_MS).catch((err) => console.error("Failed to record last_cron_run", err));
    // Native-only timestamp, so /admin/last-cron-run can tell this trigger
    // apart from an external caller of /admin/run-finance-discovery.
    await kvPutHeartbeat(env, "last_native_cron_run", CRON_STAMP_MIN_INTERVAL_MS).catch((err) => console.error("Failed to record last_native_cron_run", err));
    // Section 5B reconciliation heartbeat (throttled internally; a no-op when
    // Turso is unconfigured). Runs here as well as in the comment poll so the
    // sweep does not depend on any single entry point staying scheduled.
    await maybeSweepKvFallback(env).catch((err) => console.error("scheduled: fallback sweep failed", err));
    // ENIG's morning brief: once per local day, self-throttled (see
    // src/morningBrief.ts). Read-only notification -- isolated so a failure
    // here never blocks Handoff discovery below.
    await maybeSendMorningBrief(env).catch((err) => console.error("scheduled: morning brief failed", err));
    // The Task Manager's Sunday calendar check (Martin, 2026-12-08): once a
    // week, self-throttled (src/units/operations/weeklyCalendars.ts). It only
    // offers a list; nothing is written without Martin's approval.
    // Task Manager reminders (Martin, 2026-12-09): the Sunday weekly review goes
    // out before the Sunday calendar check; the Friday-deadline nudge on Thursday.
    await maybeSendWeeklyReview(env).catch((err) => console.error("scheduled: weekly review failed", err));
    // The accountability partner (Martin, 2026-12-10): 08:00 plan and 19:00 wrap-up,
    // Monday to Saturday (src/units/operations/coach.ts). The wrap-up goes before the
    // Drive check and the recurring offer so the day's messages read in order.
    await maybeSendMorningPlan(env).catch((err) => console.error("scheduled: morning plan failed", err));
    await maybeSendWrapUp(env).catch((err) => console.error("scheduled: wrap-up failed", err));
    await maybeRunWeeklyCalendarCheck(env).catch((err) => console.error("scheduled: weekly calendar check failed", err));
    // The Task Manager's evening Drive check (Martin, 2026-12-09): once a day
    // from 19:00, self-throttled (src/units/operations/doneCheck.ts). Offers
    // tasks to mark done; nothing changes without Martin's approval.
    await maybeRunDoneCheck(env).catch((err) => console.error("scheduled: done check failed", err));
    // Recurring tasks (Martin, 2026-12-09): from 19:00, tomorrow's repeating
    // tasks are offered for approval (src/units/operations/recurring.ts).
    await maybeOfferRecurring(env).catch((err) => console.error("scheduled: recurring tasks failed", err));
    // The monthly delivery count (Martin, 2026-12-09): the 1st from 09:00, for last month.
    await maybeSendMonthlyDelivery(env).catch((err) => console.error("scheduled: monthly delivery failed", err));
    try {
      await discoverPendingHandoffsAllUnits(env);
      await checkStaleHandoffs(env);
    } catch (err) {
      console.error("Unhandled error in scheduled discovery run", err);
      await sendMessage(
        env,
        Number(env.MARTIN_TELEGRAM_USER_ID),
        `⚠️ The scheduled Handoff discovery run failed unexpectedly. Logged for review — will retry next cycle.`,
      ).catch((notifyErr) => console.error("Failed to notify Martin of scheduled-run failure", notifyErr));
    }
  },
};

/**
 * Runtime protection layer (Gap B) for the main Telegram entry point: if
 * handleUpdate throws anything not already caught by a more specific
 * fail-closed check, this reports it to the same chat/topic the update
 * came from (falling back to Martin's DM when that can't be determined)
 * instead of the request failing silently.
 */
async function notifyMartinOfFailure(env: Env, update: TelegramUpdate): Promise<void> {
  const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id ?? Number(env.MARTIN_TELEGRAM_USER_ID);
  const threadId = update.message?.message_thread_id ?? update.callback_query?.message?.message_thread_id;
  await sendMessage(
    env,
    chatId,
    `⚠️ Something went wrong processing that. It's been logged for review — nothing further was changed. Please try again.`,
    undefined,
    threadId,
  );
}

async function handleUpdate(env: Env, update: TelegramUpdate): Promise<void> {
  if (update.message) {
    const chatId = update.message.chat.id;
    const threadId = update.message.message_thread_id;
    if (threadId !== undefined) {
      // Visible in `wrangler tail` — read a topic's thread id off this line
      // when setting up UNIT_TOPIC_MAP.
      console.log(`Message received: chat ${chatId}, thread ${threadId}`);
    }
    const fromId = update.message.from?.id;
    if (String(fromId) !== env.MARTIN_TELEGRAM_USER_ID) {
      await sendMessage(env, chatId, "This bot is private.", undefined, threadId);
      return;
    }
    // Telegram appends "@<botusername>" to commands sent in group chats
    // (to disambiguate which bot, when several might be present) --
    // e.g. "/clearsessions@enig_hq_ops_bot confirm". Strip it right after
    // the leading /command token so every exact-string command check
    // below works the same in a group/topic as it does in a DM.
    const text = (update.message.text ?? "").replace(/^(\/\w+)@\w+/, "$1");
    if (text === "/start") {
      await sendMessage(
        env,
        chatId,
        "ENIG agent runtime online. Send a commercial enquiry to start, /mode to view or switch this thread between Chat and Cowork, /sessions to see open work items, /continue <Matter> to resume a Matter's current work item (e.g. /continue MAT-20), /cancel to drop the active one, /clearsessions to wipe all KV routing/session state (Notion untouched), /checkhandoffs to run Handoff discovery now, /lead to record a discovered Lead (send /lead with no arguments for the format), /lookup <matters|entities|handoffs|proposals|leads|activity> [filter] to check what's in a database directly, /research or /deep_research [topic] to research a topic on the public web (it asks you a few questions first).",
        undefined,
        threadId,
      );
      return;
    }
    if (text === "/sessions") {
      await listSessions(env, chatId, threadId);
      return;
    }
    // Matter continuation -- the user-facing "open a Matter -> Continue"
    // entry point (docs/enig-operating-model.md, "Matter is the continuation
    // anchor"). Matter resolution answers only "which Work?" and stops
    // (src/matterContinuation.ts); entering the Work is the shared resume
    // path every other workId-discovering entry point uses
    // (src/workContinuation.ts), so no Unit, Hat, Work or Session is chosen
    // by the user, no Matter-specific resume engine exists, and every
    // ambiguity is refused with a reason instead of resuming something
    // arbitrary.
    const continueMatch = text.trim().match(/^\/continue(?:\s+(\S+))?$/i);
    if (continueMatch) {
      const target = continueMatch[1];
      if (!target) {
        await sendMessage(
          env,
          chatId,
          "Usage: /continue <Matter> — e.g. /continue MAT-20 (see /lookup matters for the tokens).",
          undefined,
          threadId,
        );
        return;
      }
      const resumed = await continueMatterWork(env, chatId, threadId, target);
      if (!resumed.ok) {
        await sendMessage(env, chatId, `Couldn't continue Matter ${target}: ${resumed.reason} -- nothing was resumed.`, undefined, threadId);
        return;
      }
      const { state } = resumed;
      const waitHint = state.awaiting
        ? threadId === undefined
          ? " It's waiting for a reply -- reply to its message here, or continue in the Workspace topic."
          : " It's waiting for a reply -- just send it in this topic."
        : "";
      const notice = resumeNotice(
        state,
        `Continuing Matter ${target}: work item ${state.workId} (${state.unit ?? "Standalone Capability"}${state.hat ? `/${state.hat}` : ""} -- ${humanizeStage(state.stage)}).${waitHint}`,
      );
      await sendMessage(env, chatId, notice.text, notice.buttons, threadId);
      return;
    }
    if (text === "/mode") {
      // Displays the current Workspace mode and the two toggle buttons --
      // the actual switch happens only through the "mode" callback below
      // (a deterministic Telegram tap), never through this command or any
      // AI interpretation of it. Same pattern as /sessions's own
      // display-then-tap-a-button design.
      const currentMode = await getWorkspaceMode(env, chatId, threadId);
      const buttons: InlineButton[][] = [
        [
          { text: currentMode === "chat" ? "• Chat" : "Chat", callback_data: "mode::chat" },
          { text: currentMode === "cowork" ? "• Cowork" : "Cowork", callback_data: "mode::cowork" },
        ],
      ];
      await sendMessage(env, chatId, `Current Workspace mode here: *${currentMode}*.`, buttons, threadId);
      return;
    }
    if (text === "/cancel") {
      const activeId = await getActiveWorkId(env, chatId, threadId);
      if (!activeId) {
        await sendMessage(env, chatId, "Nothing active here to cancel.", undefined, threadId);
        return;
      }
      const stub = getSessionStub(env, activeId);
      await stub.cancel();
      await sendMessage(env, chatId, "Cancelled the active work item.", undefined, threadId);
      return;
    }
    // Matches "/clearsessions", "/clearsessions confirm", and (since a
    // BotFather-registered command name can't contain a space, so the
    // confirm variant may get registered as one word) "/clearsessionsconfirm"
    // -- with or without the leading slash, case-insensitively, since a
    // phone keyboard may also auto-capitalize the first letter.
    const clearSessionsMatch = text.trim().match(/^\/?clearsessions\s*(confirm)?$/i);
    if (clearSessionsMatch) {
      const keys = await listSessionKvKeys(env);
      if (!clearSessionsMatch[1]) {
        await sendMessage(
          env,
          chatId,
          `This would delete ${keys.length} KV key(s) (active/chat_history/handoff_workitem/matter_current_work routing state + sessions_index) — Notion is never touched, and Read.ai's own credential is left alone. Send /clearsessions confirm to proceed.`,
          undefined,
          threadId,
        );
        return;
      }
      await Promise.all(keys.map((key) => kvDelete(env, key)));
      await sendMessage(env, chatId, `Cleared ${keys.length} KV key(s). Every chat/topic starts a fresh work item on its next message.`, undefined, threadId);
      return;
    }
    // Martin-started research (Build Decision, 15 Nov 2026): Martin operating
    // the SHARED Research Runtime directly, like /lookup -- owned by no Unit
    // or Hat, so it starts no Unit dispatch. A named, bounded exception to
    // "capabilities start only through the Action Registry": its Work runs
    // under the operator_research Access context (public web and the
    // Research database only). Topics only, where replies reach the Work.
    const researchCommand = parseResearchCommand(text);
    if (researchCommand) {
      const stream = resolveStreamForThread(env, threadId);
      if (stream === "dm" || stream === "operations" || stream === "tasks" || stream === "unmapped") {
        await sendMessage(env, chatId, "Use /research or /deep_research in the Workspace topic (or a Unit topic), so your answers reach it.", undefined, threadId);
        return;
      }
      const workId = newWorkId();
      const stub = getSessionStub(env, workId);
      await stub.init(workId, chatId, undefined, undefined, threadId);
      await setActiveWorkId(env, chatId, threadId, workId);
      await stub.startOperatorResearch(researchCommand.mode, researchCommand.topic);
      return;
    }
    // Lead Generation Specialist's own entry point (Sales Unit's Lead
    // Discovery specialization) -- deliberately outside
    // routeIncomingText/SALES_DIRECT_ENTRY_PAUSED. Sales is active and Lead
    // Discovery runs in this shared "ENIG - Sales runtime" Worker regardless
    // of whether Sales Executive's isolated Sales Progression pipeline is
    // paused; the two are independent by design (see leadDiscovery.ts).
    if (LEAD_COMMAND_PATTERN.test(text)) {
      const body = text.replace(LEAD_COMMAND_PATTERN, "");
      await handleLeadDiscoverySignal(env, chatId, threadId, body);
      return;
    }
    // Deterministic, read-only "what's in this database" lookup -- never
    // AI-gated, never mode-dependent (works in Chat or Cowork, in a DM or
    // any topic) since it never creates or touches governed work, only
    // reads. See dataLookup.ts's own doc comment for the identity-safety
    // reasoning behind which sources this covers.
    const lookupMatch = text.trim().match(/^\/lookup(?:\s+(\S+))?(?:\s+(.+))?$/i);
    if (lookupMatch) {
      const [, sourceArg, filterArg] = lookupMatch;
      const source = sourceArg?.toLowerCase() as LookupSource | undefined;
      if (!source || !LOOKUP_SOURCES.includes(source)) {
        await sendMessage(env, chatId, `Usage: /lookup <${LOOKUP_SOURCES.join("|")}> [filter]`, undefined, threadId);
        return;
      }
      const reply = await runDataLookup(env, source, filterArg);
      await sendMessage(env, chatId, reply, undefined, threadId);
      return;
    }
    if (text === "/checkhandoffs") {
      // Same discovery logic /admin/run-finance-discovery and the 30-minute
      // native Cron Trigger already run -- exposed as a command so it's
      // triggerable directly from Telegram, without the admin URL/secret,
      // and entirely outside the AI-gated routeIncomingText path (a plain
      // command, never routed through generalChatReply). The full
      // implementation now lives in checkHandoffs.ts's runCheckHandoffs --
      // shared verbatim with the automatic post-confirmation continuation a
      // Hat triggers right after successfully queuing a Handoff (see e.g.
      // salesExecutive.ts's handleInterventionText).
      await runCheckHandoffs(env, chatId, threadId);
      return;
    }
    if (text === "/googledocssmoke") {
      // Interactive Tool Registry smoke (LOG-1069 live verification): stages
      // the authorized-account picker on a fresh governed smoke Work, then
      // the disposable-folder picker, then an explicit confirmation -- and
      // only then runs EXACTLY one registered google_docs.create_and_verify
      // through the shared Tool Registry (src/googleDocsSmokeFlow.ts).
      // Martin-only upstream (handleUpdate gates every message/callback on
      // MARTIN_TELEGRAM_USER_ID); the Registry, Access and the smoke harness
      // decide everything else. No pre-configured folder key is required.
      await startGoogleDocsSmokeFlow(env, chatId, threadId);
      return;
    }
    if (text.startsWith("/")) {
      await sendMessage(env, chatId, "Unknown command. Try /sessions.", undefined, threadId);
      return;
    }
      const replyToMessageId = update.message.reply_to_message?.message_id;
      await routeIncomingText(env, chatId, text, threadId, { replyToMessageId });
    return;
  }

  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat.id;
    const threadId = cq.message?.message_thread_id;
    if (String(cq.from.id) !== env.MARTIN_TELEGRAM_USER_ID || !chatId) {
      await answerCallbackQuery(env, cq.id, "Not authorized.");
      return;
    }
    const data = cq.data ?? "";
    const { action, workId, value } = parseCallbackData(data);
    await answerCallbackQuery(env, cq.id);

    if (action === "switch") {
      // Claim this interaction for the Work that was picked, then enter the
      // SHARED resume path (workContinuation.ts) -- the same one an explicit
      // message reply, this chat's active pointer, and Matter Continue use.
      // The pending approval is re-sent through resumeNotice, so every
      // workId-discovering entry point has exactly one resume behaviour.
      await setActiveWorkId(env, chatId, threadId, workId);
      const switched = await continueExistingWork(env, chatId, threadId, workId);
      const notice = resumeNotice(switched.kind === "missing" ? undefined : switched.state, `Switched active context to work item ${workId}.`);
      await sendMessage(env, chatId, notice.text, notice.buttons, threadId);
      return;
    }

    if (action === "mode") {
      // Deterministic Telegram toggle -- the sole way Workspace mode
      // changes. Never creates, cancels, or mutates a WorkSession or
      // Handoff; only writes the thread-scoped mode marker (and clears any
      // stale clarification-pending marker, since switching away from
      // Cowork mid-clarification should not leave a dangling "waiting for
      // an answer" state behind). Clearing the ENIG-offer marker too: his
      // own toggle makes Martin the author of this thread's mode, so the
      // terminal-Work revert (sessionRouting.revertEnigCoworkOffer) no
      // longer applies to it.
      const newMode = value === "cowork" ? "cowork" : "chat";
      await setWorkspaceMode(env, chatId, threadId, newMode);
      await clearEnigCoworkOffer(env, chatId, threadId);
      await setCoworkClarificationPending(env, chatId, threadId, false);
      await sendMessage(env, chatId, `Workspace mode switched to *${newMode}*.`, undefined, threadId);
      return;
    }

    if (action === WEB_RESEARCH_CALLBACK) {
      // Martin's tap on the web-research limit card (src/runtime/webLookupAllowance.ts):
      // research the gaps only, allow more searches today, or stop. Read-only.
      const reply = await handleWebResearchCallback(env, workId, value, chatId, threadId);
      await sendMessage(env, chatId, reply, undefined, threadId);
      return;
    }

    if (action === ENIG_SUGGEST_CALLBACK) {
      // Martin's tap on ENIG's owning-Hat offer (src/enigSuggestion.ts): the
      // ROUTE confirmation ("Enter Cowork as <Hat>?") or an ASK candidate.
      // Single-use; a start switches this thread to Cowork FIRST, so the
      // addressed text he is confirming resolves as Cowork -- resolveAddressee
      // matches the Hat name deterministically and dispatchCowork passes it
      // as priorHat, so the Hat is assumed structurally, never re-classified.
      // forceNewEnquiry: the tap is an explicit new request, not a reply to
      // whatever Work this thread happens to point at. routedByEnig: if it
      // somehow resolves back to Chat with no Unit, it never goes back to
      // ENIG (no loop).
      // One shared sequence for a tap and a typed yes/no (router.ts actOnEnigOffer).
      await actOnEnigOffer(env, chatId, threadId, await consumeEnigSuggestion(env, workId, value, chatId, threadId));
      return;
    }

    if (action === ENIG_RECORDS_CALLBACK) {
      // Martin's tap on ENIG's Read-records offer (src/enigRecords.ts): the
      // turn that could not answer without records asked for them, and only
      // his tap reads anything. Single-use; an offer tapped from another
      // chat/thread is refused. His ORIGINAL message is re-run through
      // enigChatReply with the records loaded (recordsAlreadyRead), so the
      // answer goes through the same ROUTE/ASK handling as any other ENIG
      // reply -- and a stray READ line on that turn is stripped, never
      // offered again (no loop).
      const consumed = await consumeRecordsOffer(env, workId, value, chatId, threadId);
      if (consumed.kind === "unavailable") {
        await sendMessage(env, chatId, "That offer was already used or has expired. Nothing was read.", undefined, threadId);
        return;
      }
      if (consumed.kind === "declined") {
        await sendMessage(env, chatId, "OK, nothing was read.", undefined, threadId);
        return;
      }
      const enig = await enigChatReply(env, chatId, threadId, consumed.text, { recordsAlreadyRead: true });
      await deliverEnigReply(enig, (t, b) => sendMessage(env, chatId, t, b, threadId).then(() => undefined));
      return;
    }

    const stub = getSessionStub(env, workId);
    const state = await stub.getState();
    if (!state) {
      await sendMessage(env, chatId, "That work item no longer exists.", undefined, threadId);
      return;
    }
    const result = await stub.handleCallback(action, value);
    await maybeAutoContinueCheckHandoffs(env, chatId, threadId, result);
    return;
  }
}

// Work-item stages are humanized for display by sessionsIndex.ts's
// humanizeStage (kept next to the /sessions row template it feeds, where it
// is unit-testable -- this module imports the Workers runtime and cannot be
// loaded in tests).

async function listSessions(env: Env, chatId: number, threadId?: number): Promise<void> {
  // The stored index is untrusted: loadSessionsIndexForRead sanitizes every
  // entry before it reaches this function (legacy free-text labels never
  // reach a Telegram message -- not even when the bytes came from Turso
  // through kvGet). The read path never writes: persisted migration of
  // legacy bytes happens only through updateRegistry on Work saves, so a
  // /sessions read can never race a concurrent save's newer snapshot.
  // Terminal works drop out of the listing below, exactly as before.
  const index = await loadSessionsIndexForRead(env);
  const open = index.filter((s) => s.stage !== "complete" && s.stage !== "closed_not_qualified");
  if (open.length === 0) {
    await sendMessage(env, chatId, "No open work items. Send a new enquiry to start one.", undefined, threadId);
    return;
  }
  const activeId = await getActiveWorkId(env, chatId, threadId);
  const buttons: InlineButton[][] = open.map((s) => [
    {
      text: sessionRowText(s, activeId),
      callback_data: `switch:${s.workId}:`,
    },
  ]);
  await sendMessage(env, chatId, "Open work items:", buttons, threadId);
}

/**
 * Enumerates every KV key that represents routing/session state --
 * active/chat_history/handoff_workitem/matter_current_work entries plus
 * the sessions_index -- for /clearsessions. Deliberately excludes the
 * cron/stale-digest bookkeeping keys (harmless either way, not what "clear
 * sessions" means). Notion is never touched by this -- KV only holds routing
 * pointers, never business records.
 */
async function listSessionKvKeys(env: Env): Promise<string[]> {
  const keys: string[] = [];
  for (const prefix of ["active:", "chat_history:", "handoff_workitem:", MATTER_CURRENT_WORK_PREFIX]) {
    let cursor: string | undefined;
    do {
      const page = await kvList(env, { prefix, cursor });
      keys.push(...page.keys.map((k) => k.name));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  if (await kvGet(env, "sessions_index")) keys.push("sessions_index");
  return keys;
}

// The safety-net discovery runs every 30 min on the native Cron Trigger (see
// wrangler.toml). The threshold is two full cycles plus buffer, so a single
// slow or skipped run does not false-alarm.
const WATCHDOG_STALE_THRESHOLD_MS = 75 * 60 * 1000;
const WATCHDOG_ALERT_MIN_INTERVAL_MS = 30 * 60 * 1000;

