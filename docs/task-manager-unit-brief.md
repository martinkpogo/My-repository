# Operations Unit: Task Management — build brief

Status: **approved by Martin 2026-12-08. Stage 1 built and deployed (PR #501). Stage 2 and the guided add built and deployed (PRs #502, #503). Stage 3b built (branch `ccr-bf623eb1-22quou`). Stage 4 not started. Gmail (3a) still blocked by B2.**
Written: 2026-12-08, by Claude Code (Approach B, direct with Martin), from the decisions Martin made in the same session.
Base commit: `330653c`. Branch: `ccr-bf623eb1-22quou`.

---

## 0. Blockers found during discovery (must be resolved before Stage 1)

These were found while writing this brief. Each one needs Martin, not an agent.

| # | Blocker | Evidence | Recommendation |
|---|---|---|---|
| B1 | **"My Tasks" is not a writable database.** It is Notion's built-in cross-database "My Tasks" view: its view has an empty `dataSourceUrl` and filters "Assignee = me". The Notion API cannot create pages in it, and the worker reads/writes only through a data-source ID (`src/notion.ts` `queryDataSource` / `createPage`). | `notion-fetch view://b3f11bfc-c963-4a87-807a-c09225b4c096` → `"dataSourceUrl":""`; the view returned 0 rows. | **Resolved 2026-12-08:** a Notion task-type **Tasks** database was created (private, workspace top level, since Notion's Home page cannot hold databases): https://app.notion.com/p/430cb004e5838105a752e841eaf3069f, data source `430cb004-e583-8142-820a-000bcf23eb55`. Still to confirm in Stage 1: the worker's Notion integration has access to it. |
| B2 | **Gmail as a task source sends email content to the AI provider.** The runtime has paused Sales email intake "by standing policy until an AI provider with an acceptable personal-data/training policy is available" (`src/router.ts:48`). Reading Gmail for tasks would cross the same provider/data-boundary policy. | `src/router.ts:48`; Gmail reaches the worker only via the Apps Script → `/email/webhook` path (`src/index.ts:128`). | Defer Gmail (Stage 3a) until Martin makes an explicit provider decision for this Unit. Stages 1, 2, 3b and 4 do not depend on it. |
| B3 | **Hat definitions must live in Notion.** Hats load persona/governance live (`src/governance.ts` `getGovernance`, fail-closed); hard-coding them is forbidden. | `AGENTS.md` → "ENIG Runtime Architecture". | **Resolved 2026-12-08.** The Notion Operations Unit page already existed (Specialization Chief of Staff, Hat "ENIG", and the Result Verification machinery responsibility); Task Management was **added** to it, nothing removed. New Hat page "Operations — Task Manager": https://app.notion.com/p/430cb004e58381758b22d4d2472265fe (page id `430cb004-e583-8175-8b22-d4d2472265fe`). |
| B4 | **Shared-file change.** Operations is already in the Unit union but has no manifest; giving it one touches `src/units/registry.ts` and `UNIT_TOPIC_MAP`. These are integration-owned (`docs/concurrent-development.md`). | `AGENTS.md` → "Concurrent development". | Announce the change; build it in one session on one branch; no parallel work on those files. |

---

## 1. Problem

Martin has no single place where tasks from chat and other sources are captured, written to Notion and kept track of. Today tasks are scattered across conversations, email and Google Sheets calendars, and the ENIG worker has no task capability.

## 2. Approved design (decisions by Martin, 2026-12-08)

1. **Placement:** under the **Operations** Unit (already defined in Notion with Chief of Staff / ENIG and Result Verification, but with no manifest in code), adding Specialization **Task Management** and one Hat, **Task Manager**. Built on the Unit Manifest / Action Registry (the only sanctioned mechanism). Not a client-delivery Unit.
   - The **Operations stream (topic 588) is unchanged**: it stays background telemetry only. The Operations *Unit* and the Operations *stream* are separate things; a stream is still Infrastructure, not Organization.
2. **Telegram topic: a third Telegram Stream, "tasks"** (Martin, 2026-12-08, chosen over addressing the Task Manager by name in the Workspace topic). Topic "Task Manager", `message_thread_id` **2456** in the ENIG HQ supergroup, confirmed from the worker's logs ("Message received: chat -1004435157576, thread 2456"), configured as `TASKS_TOPIC_ID = "2456"`. Every message in that stream goes to the Operations Unit's Task Manager Hat, and its replies stay in that topic.
   - **Correction to the earlier plan:** `UNIT_TOPIC_MAP` does not route interactive messages (it is read only by Handoff pickup, and skips "Operations" by design), so the earlier "Operations 14 → 2456" change would have done nothing and is dropped. Interactive routing is by Stream (`resolveStreamForThread`), and before this decision only the Workspace (604) and Operations (588) streams existed.
   - The rule "a thread id names a Stream, never a Unit" is kept: "tasks" is a Stream whose messages are addressed to one Hat, in the same way the Workspace stream resolves an addressee. No Unit is inferred from a thread id.
3. **Sources:** Martin's messages in the topic; Google Sheets calendars and Google Docs **only when Martin names the file and asks** (read-only); Gmail (blocked by B2).
4. **Approval:** every new or changed task is shown as a draft with ✅ / ✏️ buttons and written to Notion only after Martin's ✅ — the existing approval mechanism (`mintApprovalProofForWork`, `requiresApproval` on the write Action), not a new one.
5. **Daily summary:** added to the existing morning brief (`src/morningBrief.ts`, existing `*/30` cron) — no new scheduler.
6. **Client names:** allowed in the Tasks database (Martin's personal tracker). Never copied into Handoffs or other Units; this Unit writes no Handoffs at all.
7. **Google access stays as it is.** No scope change and no change to the "only files this system created are watched" rule (`src/googleOAuth.ts:1384-1405`). Reading a named file uses the existing `drive.readonly` / `spreadsheets` scopes; the Unit never watches, comments on or writes to files it did not create.

## 3. Tasks database (B1) — proposed properties

| Property | Type | Values |
|---|---|---|
| Task name | Title | |
| Status | Status | Not started / In progress / Done / Archived (Notion task-type defaults) |
| Priority | Select | High / Medium / Low |
| Due | Date | |
| Assignee | Person | Martin (so "My Tasks" shows it) |
| Source | Select | Telegram / Google Sheet / Google Doc / Gmail / Manual |
| Source link | URL | link to the sheet/doc/email, when there is one |
| Notes | Text | |

The data source ID goes into `wrangler.toml` as `TASKS_DATA_SOURCE_ID = "430cb004-e583-8142-820a-000bcf23eb55"` (same pattern as `RESEARCH_DATA_SOURCE_ID`).

## 4. Scope

New: `src/units/operations/` (manifest, Hat, state, tests). Edited (announced, integration-owned): `src/units/registry.ts`, `src/types.ts` (Env vars), `src/sessionRouting.ts` (the "tasks" Stream), `src/router.ts` (its branch), `src/units/dispatch.ts` (replies in the stream's own topic), `src/access.ts` (Tasks as a governed source), `src/hats/registry.ts`, `wrangler.toml` (`UNIT_TOPIC_MAP`, `TASKS_DATA_SOURCE_ID`), `src/morningBrief.ts` (Stage 4 only), `docs/enig-operating-model.md`.

## 5. No-change scope

- Google OAuth scopes and the watch/reply registry rule (`src/googleOAuth.ts`).
- Every other Unit, Hat and manifest; Handoffs and `src/handoffWriter.ts` (this Unit writes no Handoffs).
- Provider selection and AI routing (`src/ai.ts`); no new provider or fallback.
- Workspace (604) and Operations stream (588) behaviour; `OPERATIONS_TOPIC_ID`; the morning brief's schedule and existing content.
- No second trigger mechanism, no new cron, no new approval mechanism.

## 6. Boundaries

- Unit Manifest / Action Registry only. Hat text loaded live from Notion (B3), never hard-coded.
- Every Notion write is a `requiresApproval` Action, performed only with a valid approval proof.
- Reads of Google files only on Martin's explicit request naming the file; read-only.
- No Handoff writes; no client data leaves the Tasks database.
- AI output (priority suggestions, extracted due dates) is advice shown to Martin, never written without ✅.

## 7. Stages (in order; each independently verifiable)

**Stage 1 — Unit skeleton + "what's open?" (read-only).**
Operations manifest added to the registry (Operations is already in the Unit union), Specialization Task Management, one Hat ("Task Manager"); the "tasks" Stream (`TASKS_TOPIC_ID`) routes every message in topic 2456 to that Hat and replies there; the Tasks database becomes a governed Access source (read in Stage 1). Messages in the topic route to the Unit. Action `task_manager.list_open`: queries the Tasks data source (Status ≠ Done), replies with tasks grouped Overdue / Today / This week / Later. No Notion writes.
*Accept:* a message in topic 2456 no longer gets "This topic isn't mapped to a Stream yet."; "what's open?" lists tasks from the Tasks database; Workspace/Operations topics unchanged.

**Stage 2 — Add and update tasks, with approval.**
Actions `task_manager.draft_task` (AI extracts name/due/priority from Martin's message → draft card with ✅ / ✏️) and `task_manager.write_task` (`requiresApproval`; creates or updates the Notion page). Covers "add …", "mark X done", "move X to Friday".
*Accept:* nothing is written without ✅; ✏️ lets Martin correct before writing; a rejected draft writes nothing.
*As built (Martin's choices, 2026-12-08):* the Actions are `add_task` and `update_task` (write, `requiresApproval`); drafting is part of each Action's entry, not a separate Action. AI drafting (`operations.task_draft`, business_sensitive / TOKEN_SAFE_RUNTIME) with a no-AI fallback: if the AI is blocked his words become the name, plus any date or priority found. Action selection (option 1): fixed command words (add / done / mark / move / list) set `requested_action` with no AI; other messages go to `operations.hat_action_decision`, and if that fails the reply lists the command words. `update_task` uses fixed rules only and refuses when the name fits several open tasks or none. *Guided add (Martin, 2026-12-08, after the first live test):* "add …" keeps what the message gives and asks, one at a time with buttons, for the name (if missing), due date, priority, Category (select: Africon / ENIG / Admin & follow-up / Personal; Freelance and Client work were folded into ENIG on 2026-12-10, and only ENIG tasks can be handed off) and comments (Notes), then shows the final draft; ✏️ re-asks one chosen detail. Quoted text is the exact name (also for "done: \"…\""). The AI's name never keeps a leading "add". Not built: Assignee (needs Martin's Notion user id), Source link.

**Stage 3b — Read a named Google Sheet or Doc on request.**
"Look at <sheet/doc link> and pull out tasks" → read via existing scopes → drafts go through Stage 2 approval.
*Accept:* only the named file is read; no watch registration, no comment, no write to the file.
*As built (Martin, 2026-12-08):* Action `import_tasks` (write, `requiresApproval`); a docs.google.com link names it. AI (`operations.task_import`, business_sensitive / TOKEN_SAFE_RUNTIME) with a no-AI fallback (sheet date/title/platform columns; Doc bullet and dated lines). Every visible tab of a sheet is read (up to 10), and with several tabs each task starts with its tab's name (Martin, 2026-12-08: his calendars keep one tab per platform). Period from his words ("this week", "next week", "this month", "next N days"), default the next 14 days; at most 25 tasks. Each task keeps its name and date from the file and goes through the guided questions, with "All: …" buttons for the remaining tasks; ✅ saves it, ❌ skips it, Cancel stops the rest; a summary ends it. *Save all (Martin, 2026-12-08):* once priority, category and comments are all answered "for all", the card also offers ⏩ Save all remaining, which shows every task still to save and the shared details on one list; only ✅ Save all on that list writes them, one by one, each with its approval proof and a read-back; ↩ Back returns to the card. *Sunday calendar check (Martin, 2026-12-08):* a Notion **Weekly calendars** list (https://app.notion.com/p/430cb004e583817fbf5dd14fe9c69093, data source `430cb004-e583-81f7-bf12-000b6ab115f3`; Calendar, Link, Category, Priority, Active) names the calendars; every Sunday from 18:00 local, on the existing cron, the active ones are read for the posts going out the week after the coming one; each becomes a task due that coming Friday (Martin: "during week 1 I work on week 2's posts and submit all by Friday"), with "Posts <date>" in its comments; posts already in Tasks under the same name are left out, and one list with each calendar's defaults is offered (✅ Save all / ⏭ Go through them / ❌ Not now). The worker's Notion integration must be added to the list. *List layout and no duplicates (Martin, 2026-12-09):* the import from a link, the Save all list and the Sunday check all show posts grouped under one heading per day, "• PLATFORM · short title" (cut to 50 characters on screen only; the full name is saved), with the file's title and "N new posts · K already in Tasks (left out)". The import from a link now leaves out posts already in Tasks under the same name (any status), as the Sunday check does. *Hand-off routing (Martin, 2026-12-10: "can hand off to any hat based on what the task needs"):* with no Unit or Hat named, "hand 2" suggests up to three Hats from the list Workspace can start (read from the Unit manifests; Sales only via its Lead Generation Specialist because Sales direct entry is paused): the AI (`operations.task_route`, business_sensitive / TOKEN_SAFE_RUNTIME, sent only the already-checked text and the Hat list) ranks them with a reason each, or a keyword table does when it is blocked or its answer is not a clean choice. Martin picks (or "Other…" for every Hat), then approves the exact text as before; a Hat can also be named directly ("hand 2 to Partnerships Manager"). The suggestion is advice, never the decision. *Hand-off to a Hat (Martin, 2026-12-10, option "A first, real Handoffs later"):* write Action `hand_off`, named by "hand 2 to Marketing" (the number from "list"; Unit or Hat names as Workspace resolves them; Sales only via its Lead Generation Specialist because Sales direct entry is paused). A card shows the exact text and where it goes; only Martin's ▶ Start starts the work, through `dispatchCowork` into the Workspace topic exactly as if he had typed it there (that Unit then picks its own Hat), after which the task is marked In progress. The text is checked first and refused if it holds an email, phone number, address, name field, titled name or company name (a stricter check than the shared one: it also catches spaced local numbers); Martin can ✏️ edit it. **No Handoff record and no new route is created, so the "this Unit writes no Handoffs" decision stands.** Real Handoffs from Operations (new route contracts, each receiving Unit taught to pick them up, anonymous text) remain an undecided question. *Accountability partner (Martin, 2026-12-10: "proactive ... like an accountability person"; firm-coach tone; 08:00 and 19:00, Monday to Saturday):* `coach.ts` on the existing cron, each message claimed once in KV. 08:00 morning plan: what is due today (with "← start here") and the slipping tasks (overdue, or untouched 7+ days by last edit), each with one-tap buttons (Do it today / Tomorrow / Drop). 19:00 wrap-up (before the Drive check and the recurring offer): done today, still open from today (buttons Done / Tomorrow / Drop), overdue count, due tomorrow (this replaces the Thursday nudge), and on Fridays the ENIG gap check (no ENIG task done in 8 days, or no outbound task) with a "Plan outbound for next week" button that opens the `plan_goal` offer. Sunday review gains the category split and a coaching note (AI `operations.task_coach`, counts only, no task names, business_sensitive / TOKEN_SAFE_RUNTIME; rule fallback). All wording is by fixed rules except that note. A nudge button is Martin's approval of the exact change it names, applied to that one task after re-reading it (left alone if it changed since). The partner sees only Tasks and the Drive folders, not what Martin does elsewhere; Notion keeps no history, so it cannot say how many times a task was moved. `queryDataSource` now keeps each page's `last_edited_time`. *ENIG work (Martin, 2026-12-10: "tasks I can perform in creating portfolio and doing sales work (outbound)"):* a sixth Category, **ENIG**, in Tasks, Weekly calendars and Recurring tasks (Notion) and in the code's category buttons and rules. Routines (e.g. "Send 10 outbound messages", "Work on a portfolio piece") are rows in the Recurring tasks list. New read-write Action `plan_goal` ("plan: outbound campaign for restaurants by 18 Dec"): the AI (`operations.task_plan`, business_sensitive / TOKEN_SAFE_RUNTIME) or, when blocked, a fixed checklist for the kind of goal (outbound / portfolio / other) gives 3-8 ordered steps, due dates spread from tomorrow to the deadline (default 14 days), priority Medium, category ENIG, offered on the usual one-list approval (✅ Save all / ⏭ Go through them / ❌ Not now). **Not built, awaiting Martin's decisions:** Google Calendar focus blocks (needs new Google permissions) and follow-ups drawn from Sales leads / Matters (crosses a Unit boundary). *Delivery count (Martin, 2026-12-09, "count what I deliver"):* read Action `delivery` ("delivered", "delivered last month", "what did I deliver", "invoice summary"): tasks with Status Done last edited in the month, per category, counted as statics / videos (by their "Static —" / "Video —" names) / other, listed. Also sent on the 1st of each month from 09:00 for the month just ended, in the Tasks topic. No completion date exists in Notion, so the last edit stands in for it. *Static / Video split (Martin, 2026-12-09):* a calendar's Format column (read by the rules and the AI) decides each post's tasks: a clear video format (reel, skit, clip …) becomes "PLATFORM: Video — title", a clear static one (carousel, graphic …) "PLATFORM: Static — title"; a format with "/" asks Martin first (🖼 Static / 🎬 Video / Both, one post at a time, before the list), Both making two tasks; an unreadable format stays one task. Applies to the import from a link and the Sunday check; posts whose split tasks are already in Tasks are left out. *Recurring tasks (Martin, 2026-12-09, "auto-create on a schedule"):* a Notion **Recurring tasks** list (https://app.notion.com/p/431cb004e58381d3958fd53e42971473, data source `431cb004-e583-81c0-a025-000b65f8ef06`, governed source `recurring_tasks`, read-only to the Runtime; Task, Repeat Weekly / Every 2 weeks / Monthly, Day, Day of month (31 = last day), Starts, Category, Priority, Active). Daily from 19:00, tomorrow's repeating tasks not already in Tasks are offered on one list (the Sunday-check offer: ✅ Save all / ⏭ Go through them / ❌ Not now). The worker's Notion integration must be added to the list. *Reminders (Martin, 2026-12-09):* read-only messages in the Tasks topic on the existing cron, each claimed once in KV: Thursday from 18:00 the Friday-deadline nudge (open tasks due tomorrow; nothing sent when none), and Sunday from 18:00 the weekly review (Done since Monday by last edit, still overdue, due in the next 7 days), sent before the Sunday calendar check. *Evening Drive check (Martin, 2026-12-09):* Weekly calendars has a "Done folder" column (a Drive folder with one subfolder per post date, e.g. "DEC 14 2026"). Daily from 19:00 local, on the existing cron (claimed in KV), `doneCheck.ts` lists those folders read-only (the existing `listDriveFolderContents`), finds open tasks whose posting date (the "Posts …" comment, else the due date) has a subfolder holding at least one file, and offers them on one card (✅ Mark N done / ❌ Not now) on a new Task Manager Work (Action `update_task`, manifest operation `offerDoneTasks`). Each task is offered once (KV, 60 days). *Change by number (Martin, 2026-12-09):* "list" remembers (KV, a week) which task each number stood for; "done 2", "done 1 3 4", "move 3 to Monday" use those numbers. One number gives the usual card; several give one card listing them (✅ Save N / ❌), and each task is re-read, changed only if unchanged since, and read back. *Rate limit (2026-12-08, live):* a 24-task import hit Telegram's per-group limit and a question was lost; each tap now sends one message (save note, task header and next question together), a refused send is retried twice (after 3 s and 12 s), and typing "cancel" ends a run, "resend" repeats the waiting question.

**Stage 3a — Gmail (blocked by B2).** Not to be started until Martin records a provider decision.

**Stage 4 — Prioritise + morning brief.** *Built (Martin, 2026-12-09):* `prioritise` is AI (`operations.task_prioritise`) + fixed-rule fallback, read-only, named by "what should I do first?" / "prioritise" / "what's next"; the brief's task section is inside the existing morning brief, by fixed rules only (no AI), omitted if Tasks is unreadable. A Google "done" check was asked for and deferred (Martin: not sure yet what shows a post is done).
Action `task_manager.prioritise` (AI suggests an order with reasons; read-only). Morning brief gains a "Tasks" section: overdue, due today, top 3.
*Accept:* brief still posts once per local day at the same time; the task section is omitted, not erroring, if the Tasks database is unreadable (fail-closed with an Operations notice).

## 8. Live-state checks (before Stage 1)

- Tasks database exists and is shared with the worker's Notion integration; its data source ID is recorded.
- Operations Unit page and Operations — Task Manager Hat page exist in Notion and are readable by `getGovernance`.
- Topic 2456 still exists in the ENIG HQ group.

## 9. Verification (every stage)

`npx tsc --noEmit` · `npm test` (including `src/handoffContracts/unitBoundary.test.ts`) · `npx wrangler deploy --dry-run`. New tests prefixed `Task Manager Sn:` and counted with `grep -c`.

## 10. Authority and submission

- **Execution authority:** none beyond standing permissions. Deployment is **not** authorized by this brief; `wrangler.toml` vars also need setting live in Cloudflare by Martin or an explicit deploy instruction.
- **Stop rule:** any new architectural, governance, provider or security decision → stop and report to Martin with options and a recommendation.
- **Submission:** one PR per stage. Claude Code: Draft or non-Draft per standing permissions; other agents: Draft PR, stop.
- **Completion report:** in the PR description, per `AGENTS.md` (8 items).
- **Review path:** none (new work).

When a stage is done, STOP. Do not begin the next stage without Martin's go-ahead.
