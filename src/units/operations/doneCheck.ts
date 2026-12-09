import type { Env } from "../../types";
import { systemContext } from "../../access";
import { kvGet, kvPut } from "../../kvStore";
import { logActivity } from "../../log";
import { queryDataSource, type NotionPage } from "../../notion";
import { getValidGoogleAccessToken, listAuthorizedGoogleAccounts } from "../../googleOAuth";
import { listDriveFolderContents, type DriveItem } from "../../googleDriveBrowse";
import { getSessionStub, newWorkId, setActiveWorkId } from "../../sessionRouting";
import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import { localDate, taskTimeZone, toOpenTask, type OpenTask } from "./taskManager";
import { parseCellDate } from "./taskImport";
import { shortLabel } from "./taskListFormat";
import { localDayAndHour, toWeeklyCalendar, type WeeklyCalendar } from "./weeklyCalendars";
import { OFFER_DONE_TASKS, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";

/**
 * The evening Drive check (Martin, 2026-12-09). Each calendar in the Weekly
 * calendars list may name a "Done folder": a Drive folder with one subfolder
 * per post date ("DEC 14 2026") holding the finished statics and videos. Once
 * a day from 19:00 local, on the existing cron tick:
 *   1. list each Done folder's dated subfolders, read-only;
 *   2. for the open tasks whose posting date has such a subfolder, check it
 *      holds at least one file;
 *   3. offer those tasks on one card (✅ Mark N done / ❌ Not now) on a new
 *      Task Manager Work. Only Martin's ✅ changes them.
 * A task is offered once: declining doesn't bring it back the next evening.
 */

export const DONE_CHECK_HOUR = 19;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The Drive folder id in a folder link. Pure. */
export function folderIdOf(link: string): string | undefined {
  return link.match(/\/folders\/([A-Za-z0-9_-]{10,})/)?.[1];
}

/** The post date a subfolder is named for ("DEC 14 2026", "14 Dec 2026", "2026-12-14"). Pure. */
export function folderDate(name: string, today: string): string | undefined {
  return parseCellDate(name, today);
}

/**
 * The day a task's post goes out: its "Posts Wed 23 Dec" comment (a Sunday
 * check task, due the Friday before), else its due date. The year is the one
 * that puts the date nearest after the due date. Pure.
 */
export function postingDateOf(task: OpenTask): string | undefined {
  const m = task.notes?.match(/\bPosts\s+(?:[A-Za-z]{3}\s+)?(\d{1,2})\s+([A-Za-z]{3})/);
  if (m && task.due) {
    const month = MONTHS.indexOf(m[2]!.toLowerCase());
    if (month >= 0) {
      for (const year of [Number(task.due.slice(0, 4)), Number(task.due.slice(0, 4)) + 1]) {
        const iso = `${year}-${String(month + 1).padStart(2, "0")}-${String(Number(m[1])).padStart(2, "0")}`;
        if (iso >= task.due) return iso;
      }
    }
  }
  return task.due;
}

/** KV key remembering a task was already offered (so it isn't offered every evening). */
function offeredKey(pageId: string): string {
  return `task_done_offered:${pageId}`;
}

async function driveToken(env: Env): Promise<string[]> {
  const tokens: string[] = [];
  for (const account of await listAuthorizedGoogleAccounts(env)) {
    const token = await getValidGoogleAccessToken(env, account);
    if (token) tokens.push(token);
  }
  return tokens;
}

/** A folder's children with whichever connected account can open it. */
async function listFolder(tokens: string[], folderId: string): Promise<DriveItem[] | undefined> {
  for (const token of tokens) {
    const result = await listDriveFolderContents(token, folderId);
    if (result.ok) return result.items;
  }
  return undefined;
}

export async function maybeRunDoneCheck(env: Env, now: Date = new Date()): Promise<void> {
  const listId = env.TASK_CALENDARS_DATA_SOURCE_ID;
  const chatId = env.TELEGRAM_GROUP_CHAT_ID ? Number(env.TELEGRAM_GROUP_CHAT_ID) : undefined;
  const threadId = env.TASKS_TOPIC_ID ? Number(env.TASKS_TOPIC_ID) : undefined;
  if (!listId || !env.TASKS_DATA_SOURCE_ID || chatId === undefined || threadId === undefined) return;

  const zone = taskTimeZone(env);
  if (localDayAndHour(now, zone).hour < DONE_CHECK_HOUR) return;
  const today = localDate(now, zone);
  const claimKey = `task_done_check:${today}`;
  if (await kvGet(env, claimKey)) return;
  await kvPut(env, claimKey, now.toISOString(), { expirationTtl: 3 * 24 * 60 * 60 });

  let calendars: WeeklyCalendar[];
  let openTasks: OpenTask[];
  try {
    const rows = await queryDataSource(env, listId, systemContext(), { property: "Active", checkbox: { equals: true } }, { pageSize: 50 });
    calendars = rows.map(toWeeklyCalendar).filter((c): c is WeeklyCalendar => c !== undefined && Boolean(c.doneFolder));
    if (calendars.length === 0) return;
    const pages: NotionPage[] = await queryDataSource(
      env,
      env.TASKS_DATA_SOURCE_ID,
      systemContext(),
      { and: ["Done", "Archived"].map((status) => ({ property: "Status", status: { does_not_equal: status } })) },
      { pageSize: 100 },
    );
    openTasks = pages.map(toOpenTask);
  } catch (err) {
    console.error("Done check: Notion could not be read", err);
    return; // Quiet: tomorrow evening tries again.
  }

  // Open tasks by posting date, leaving out any already offered.
  const byDate = new Map<string, OpenTask[]>();
  for (const task of openTasks) {
    const date = postingDateOf(task);
    if (!date || !task.id || (await kvGet(env, offeredKey(task.id)))) continue;
    byDate.set(date, [...(byDate.get(date) ?? []), task]);
  }
  if (byDate.size === 0) return;

  const tokens = await driveToken(env).catch(() => [] as string[]);
  if (tokens.length === 0) return;

  const found: { task: OpenTask; folder: string; files: number; date: string }[] = [];
  for (const calendar of calendars) {
    const rootId = folderIdOf(calendar.doneFolder!);
    if (!rootId) continue;
    const children = await listFolder(tokens, rootId);
    if (!children) continue;
    for (const sub of children.filter((c) => c.kind === "folder")) {
      const date = folderDate(sub.name, today);
      const tasks = date ? byDate.get(date) : undefined;
      if (!date || !tasks?.length) continue;
      const files = (await listFolder(tokens, sub.id))?.filter((item) => item.kind === "file").length ?? 0;
      if (files === 0) continue;
      for (const task of tasks) found.push({ task, folder: sub.name, files, date });
      byDate.delete(date); // one folder per date is enough
    }
  }
  if (found.length === 0) return;

  found.sort((a, b) => a.date.localeCompare(b.date));
  const items = found.map((f, i) => ({
    n: i + 1,
    pageId: f.task.id!,
    name: f.task.name,
    before: { status: f.task.status, due: f.task.due, priority: f.task.priority },
  }));
  const lines = found.map((f, i) => `${i + 1}. ${escapeTelegramMarkdown(shortLabel(f.task.name))}\n   📂 ${escapeTelegramMarkdown(f.folder)} · ${f.files} file${f.files === 1 ? "" : "s"}`);
  const message = [
    "📂 *Finished work found in Drive*",
    "",
    ...lines.flatMap((line, i) => (i ? ["", line] : [line])),
    "",
    `Mark ${found.length === 1 ? "it" : "them"} done? Nothing changes until you tap ✅.`,
  ].join("\n");

  try {
    const workId = newWorkId();
    const stub = getSessionStub(env, workId);
    await stub.init(workId, chatId, "Operations", TASK_MANAGER_HAT_NAME, threadId, { actionName: "update_task" });
    await setActiveWorkId(env, chatId, threadId, workId);
    const offered = await stub.runUnitOperation("Operations", OFFER_DONE_TASKS, { items, message });
    if (offered !== true) throw new Error("the offer did not complete");
    for (const item of items) {
      await kvPut(env, offeredKey(item.pageId), today, { expirationTtl: 60 * 24 * 60 * 60 }).catch(() => {});
    }
  } catch (err) {
    console.error("Done check: the offer could not be sent", err);
    await logActivity(env, {
      entry: "Drive done check: the offer could not be sent",
      type: "Blocker",
      area: "Operations",
      decisionRationale: `Creating the Task Manager Work or sending its card failed: ${err instanceof Error ? err.message : String(err)}`,
      outcome: "Blocked",
    }).catch(() => {});
  }
}
