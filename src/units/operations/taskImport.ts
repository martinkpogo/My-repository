import type { Env, WorkState } from "../../types";
import { generate } from "../../ai";
import { getGovernance } from "../../governance";
import { extractDocText, getValidGoogleAccessToken, listAuthorizedGoogleAccounts } from "../../googleOAuth";
import { parseGoogleFileLink } from "../../handoffSources";
import { sendHatMessage, type HatMessageTarget } from "../../telegram";
import { localDate, taskTimeZone } from "./taskManager";
import { TASK_MANAGER_DEFINITION_PAGE_ID, TASK_MANAGER_HAT_NAME } from "./taskManagerNames";
import { parseDue, startImportWithFormats } from "./taskWrites";
import type { TaskDraft } from "./operationsState";
import { withoutExisting } from "./taskListFormat";
import { workSessionContext } from "../../access";
import { plainText, queryDataSource } from "../../notion";

/**
 * Task Manager, Stage 3b (Martin, 2026-12-08): tasks from a Google Sheet or
 * Doc Martin names by link.
 *
 *  - Only the linked file is read, read-only, with the existing Google
 *    authorization (no scope change, no watch, no comment, no write to the file).
 *  - The AI (`operations.task_import`) picks out the tasks; if it is blocked or
 *    returns nothing usable, fixed rules read the sheet's date and title
 *    columns (or a Doc's bullet and dated lines).
 *  - Each task found then goes through the guided questions and is saved only
 *    on Martin's ✅ (taskWrites.ts startTaskImport).
 */

/** At most this many tasks are taken from one file. */
export const MAX_IMPORTED_TASKS = 25;
/** At most this many tabs of one spreadsheet are read. */
const MAX_TABS = 10;
/** At most this much of the file is sent to the AI. */
const MAX_AI_CHARS = 12_000;

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function validIso(y: number, m: number, d: number): string | undefined {
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : undefined;
}

/**
 * A date written in a calendar cell: 2026-12-10, 10/12/2026 (day first, as in
 * Ghana), "December 10, 2026", "10 December 2026", or anything parseDue reads
 * ("10 Dec", "Friday"). Pure.
 */
export function parseCellDate(cell: string, today: string): string | undefined {
  const text = cell.trim();
  if (!text) return undefined;
  let m = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (m) return validIso(Number(m[1]), Number(m[2]), Number(m[3]));
  m = text.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})\b/);
  if (m) {
    const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    return validIso(year, Number(m[2]), Number(m[1]));
  }
  m = text.match(/\b([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i);
  if (m) {
    const month = MONTH_NAMES.findIndex((n) => n.startsWith(m![1]!.toLowerCase().slice(0, 3)));
    if (month >= 0) return validIso(Number(m[3]), month + 1, Number(m[2]));
  }
  m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})\b/i);
  if (m) {
    const month = MONTH_NAMES.findIndex((n) => n.startsWith(m![2]!.toLowerCase().slice(0, 3)));
    if (month >= 0) return validIso(Number(m[3]), month + 1, Number(m[1]));
  }
  return parseDue(text, today).due;
}

export interface ImportWindow {
  from: string;
  to: string;
  label: string;
}

/** The period Martin asked for ("this week", "next week", "this month", "next 10 days"); the next 14 days if none. Pure. */
export function parseImportWindow(text: string, today: string): ImportWindow {
  const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const toSunday = (7 - dow) % 7;
  if (/\bnext\s+week\b/i.test(text)) {
    const monday = addDays(today, toSunday + 1);
    return { from: monday, to: addDays(monday, 6), label: "next week" };
  }
  if (/\bthis\s+week\b/i.test(text)) return { from: today, to: addDays(today, toSunday), label: "this week" };
  if (/\btoday\b/i.test(text)) return { from: today, to: today, label: "today" };
  if (/\btomorrow\b/i.test(text)) return { from: addDays(today, 1), to: addDays(today, 1), label: "tomorrow" };
  if (/\bnext\s+month\b/i.test(text)) {
    const [y, m] = today.split("-").map(Number) as [number, number];
    const first = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    const [ny, nm] = first.split("-").map(Number) as [number, number];
    const last = addDays(nm === 12 ? `${ny + 1}-01-01` : `${ny}-${String(nm + 1).padStart(2, "0")}-01`, -1);
    return { from: first, to: last, label: "next month" };
  }
  if (/\bthis\s+month\b/i.test(text)) {
    const [y, m] = today.split("-").map(Number) as [number, number];
    const last = addDays(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`, -1);
    return { from: today, to: last, label: "this month" };
  }
  const days = text.match(/\bnext\s+(\d{1,3})\s+days?\b/i);
  if (days) return { from: today, to: addDays(today, Math.max(0, Number(days[1]) - 1)), label: `the next ${days[1]} days` };
  return { from: today, to: addDays(today, 13), label: "the next 2 weeks" };
}

const DATE_HEADER = /\b(date|day|when|due|publish|posting|schedule|deadline)\b/i;
const TITLE_HEADER = /\b(title|post|content|topic|caption|task|idea|description|theme|copy|subject|headline|activity)\b/i;
const PLATFORM_HEADER = /\b(platform|channel|network|social)\b/i;
const FORMAT_HEADER = /\b(format|content type|asset type|deliverable)\b/i;

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function shortName(text: string): string {
  const one = clean(text);
  return one.length > 120 ? `${one.slice(0, 117).trimEnd()}…` : one;
}

/**
 * The no-AI reading of a sheet: the first row with text is the header; the
 * date column is the one headed like a date (else the one with most dates);
 * the name is the title-like column, prefixed with the platform when there is
 * a platform column. Rows with no name are left out. Pure.
 */
export function tasksFromSheetRows(rows: string[][], today: string): TaskDraft[] {
  const headerIndex = rows.findIndex((row) => row.some((cell) => clean(cell ?? "")));
  if (headerIndex < 0) return [];
  const header = rows[headerIndex]!.map((cell) => clean(cell ?? ""));
  const body = rows.slice(headerIndex + 1);
  const width = Math.max(header.length, ...body.map((r) => r.length));
  const columns = Array.from({ length: width }, (_, i) => i);
  const dateCount = (i: number) => body.filter((r) => parseCellDate(r[i] ?? "", today) !== undefined).length;

  let dateCol = columns.find((i) => DATE_HEADER.test(header[i] ?? ""));
  if (dateCol === undefined) {
    const best = columns.reduce((a, b) => (dateCount(b) > dateCount(a) ? b : a), 0);
    dateCol = dateCount(best) > 0 ? best : undefined;
  }
  const platformCol = columns.find((i) => i !== dateCol && PLATFORM_HEADER.test(header[i] ?? ""));
  const formatCol = columns.find((i) => i !== dateCol && i !== platformCol && FORMAT_HEADER.test(header[i] ?? ""));
  let titleCol = columns.find((i) => i !== dateCol && i !== platformCol && i !== formatCol && TITLE_HEADER.test(header[i] ?? ""));
  if (titleCol === undefined) {
    const textCount = (i: number) => body.filter((r) => clean(r[i] ?? "") && parseCellDate(r[i] ?? "", today) === undefined).length;
    const candidates = columns.filter((i) => i !== dateCol && i !== platformCol && i !== formatCol);
    titleCol = candidates.reduce<number | undefined>((a, b) => (a === undefined || textCount(b) > textCount(a) ? b : a), undefined);
  }
  if (titleCol === undefined) return [];

  const tasks: TaskDraft[] = [];
  for (const row of body) {
    const title = clean(row[titleCol] ?? "");
    if (!title) continue;
    const platform = platformCol !== undefined ? clean(row[platformCol] ?? "") : "";
    const due = dateCol !== undefined ? parseCellDate(row[dateCol] ?? "", today) : undefined;
    const format = formatCol !== undefined ? clean(row[formatCol] ?? "") : "";
    tasks.push({ name: shortName(platform ? `${platform}: ${title}` : title), due, ...(format ? { format } : {}) });
  }
  return tasks;
}

/**
 * The no-AI reading of every tab. With more than one tab, each task's name
 * starts with its tab's name (a calendar often keeps one tab per platform),
 * unless the tab has its own platform column. Pure.
 */
function headerRow(rows: string[][]): string[] {
  return (rows.find((row) => row.some((cell) => clean(cell ?? ""))) ?? []).map((cell) => clean(cell ?? ""));
}

export function tasksFromSheetTabs(tabs: SheetTab[], today: string): TaskDraft[] {
  return tabs.flatMap((tab) =>
    tasksFromSheetRows(tab.rows, today).map((task) =>
      tabs.length > 1 && !headerRow(tab.rows).some((cell) => PLATFORM_HEADER.test(cell)) ? { ...task, name: shortName(`${tab.title}: ${task.name}`) } : task,
    ),
  );
}

/** The no-AI reading of a Doc: bullet or numbered lines, and lines with a date in them. Pure. */
export function tasksFromDocText(text: string, today: string): TaskDraft[] {
  const tasks: TaskDraft[] = [];
  for (const raw of text.split("\n")) {
    const line = clean(raw);
    if (!line || line.length > 300) continue;
    const bullet = /^(?:[-*•▪◦]|\d{1,3}[.)]|\[\s?[x ]?\s?\])\s+/i.exec(line);
    const due = parseCellDate(line, today);
    if (!bullet && !due) continue;
    const name = shortName(line.replace(/^(?:[-*•▪◦]|\d{1,3}[.)]|\[\s?[x ]?\s?\])\s+/i, ""));
    if (name) tasks.push({ name, due });
  }
  return tasks;
}

/** Keeps dated tasks inside the window, and every undated one (it will be asked its date). Pure. */
export function inWindow(tasks: TaskDraft[], window: ImportWindow): TaskDraft[] {
  return tasks.filter((t) => t.due === undefined || (t.due >= window.from && t.due <= window.to));
}

interface AiImport {
  tasks?: unknown;
}

/** Validates the AI's list; malformed entries are dropped, never written. Pure. */
export function acceptAiImport(raw: AiImport | null): TaskDraft[] | null {
  if (!raw || !Array.isArray(raw.tasks)) return null;
  const tasks: TaskDraft[] = [];
  for (const item of raw.tasks as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const { name, due, format } = item as { name?: unknown; due?: unknown; format?: unknown };
    if (typeof name !== "string" || !clean(name) || clean(name).length > 200) continue;
    const iso = typeof due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(due) ? validIso(Number(due.slice(0, 4)), Number(due.slice(5, 7)), Number(due.slice(8, 10))) : undefined;
    tasks.push({ name: shortName(name), due: iso, ...(typeof format === "string" && clean(format) ? { format: clean(format).slice(0, 80) } : {}) });
  }
  return tasks.length > 0 ? tasks : null;
}

/** One tab of a spreadsheet. */
export interface SheetTab {
  title: string;
  rows: string[][];
}

type FileRead = { ok: true; kind: "sheet"; title?: string; tabs: SheetTab[] } | { ok: true; kind: "doc"; title?: string; text: string } | { ok: false; reason: string };

/** Reads the one linked file, read-only, with whichever authorized Google account can open it. */
async function readLinkedFile(env: Env, fileType: "google_doc" | "google_sheet", fileId: string): Promise<FileRead> {
  let accounts: string[];
  try {
    accounts = await listAuthorizedGoogleAccounts(env);
  } catch (err) {
    console.error("Task Manager import: listing Google accounts failed", err);
    accounts = [];
  }
  if (accounts.length === 0) return { ok: false, reason: "No Google account is connected to the worker, so I can't open that file." };
  for (const account of accounts) {
    const token = await getValidGoogleAccessToken(env, account);
    if (!token) continue;
    try {
      if (fileType === "google_doc") {
        const res = await fetch(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) continue; // This account can't open it: try the next one.
        const doc = (await res.json()) as any;
        return { ok: true, kind: "doc", title: typeof doc?.title === "string" ? doc.title : undefined, text: extractDocText(doc) };
      }
      // Every visible tab (Martin, 2026-12-08: a calendar keeps one tab per platform).
      const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(fileId)}`;
      const meta = await fetch(`${base}?fields=properties.title,sheets.properties(title,hidden)`, { headers: { Authorization: `Bearer ${token}` } });
      if (!meta.ok) continue;
      const metaJson = (await meta.json()) as any;
      const fileTitle = typeof metaJson?.properties?.title === "string" ? metaJson.properties.title : undefined;
      const titles = (metaJson.sheets ?? [])
        .map((sheet: any) => sheet?.properties)
        .filter((props: any) => props && typeof props.title === "string" && !props.hidden)
        .map((props: any) => props.title as string)
        .slice(0, MAX_TABS);
      if (titles.length === 0) return { ok: true, kind: "sheet", title: fileTitle, tabs: [] };
      const ranges = titles.map((title: string) => `ranges=${encodeURIComponent(`'${title.replace(/'/g, "''")}'!A1:Z1000`)}`).join("&");
      const values = await fetch(`${base}/values:batchGet?${ranges}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!values.ok) continue;
      const valueRanges: any[] = ((await values.json()) as any).valueRanges ?? [];
      return { ok: true, kind: "sheet", title: fileTitle, tabs: titles.map((title: string, i: number) => ({ title, rows: (valueRanges[i]?.values ?? []) as string[][] })) };
    } catch (err) {
      console.error("Task Manager import: file read failed", err);
      continue;
    }
  }
  return { ok: false, reason: "None of the connected Google accounts could open that file. Check it's shared with the account the worker uses." };
}

function target(state: WorkState): HatMessageTarget {
  return { chatId: state.chatId, threadId: state.threadId, hat: TASK_MANAGER_HAT_NAME, workId: state.workId };
}

async function stop(env: Env, state: WorkState, message: string): Promise<WorkState> {
  state.stage = "cancelled";
  await sendHatMessage(env, target(state), message);
  return state;
}

/** import_tasks' entry: read the linked file, find the tasks in the period asked, and start the guided questions. Writes nothing. */
export async function handleImportTasksRequest(env: Env, state: WorkState, text: string, now: Date = new Date()): Promise<WorkState> {
  if (!env.TASKS_DATA_SOURCE_ID) return stop(env, state, "The Tasks database isn't configured for this worker (TASKS_DATA_SOURCE_ID is missing), so nothing was read.");
  if (!(await getGovernance(env, TASK_MANAGER_DEFINITION_PAGE_ID, "Operations — Task Manager"))) {
    return stop(env, state, "I couldn't read the Task Manager's definition in Notion (Operations — Task Manager), so nothing was read. Try again shortly.");
  }
  const link = text.match(/https?:\/\/docs\.google\.com\/\S+/i)?.[0]?.replace(/[)>.,]+$/, "");
  const parsed = link ? parseGoogleFileLink(link) : { ok: false as const, reason: "no link" };
  if (!parsed.ok) {
    return stop(env, state, "I need a direct Google Sheet or Doc link (docs.google.com/spreadsheets/d/… or /document/d/…). Nothing was read.");
  }
  const today = localDate(now, taskTimeZone(env));
  const window = parseImportWindow(text.replace(link!, " "), today);

  const read = await findTasksInLinkedFile(env, parsed.fileType, parsed.fileId, window, today);
  if (!read.ok) return stop(env, state, `${read.reason} Nothing was added.`);
  if (read.tasks.length === 0) {
    return stop(env, state, `I didn't find any tasks for ${window.label} in that file. Nothing was added.`);
  }
  // Posts already in Tasks (any status) are left out, as the Sunday check does (Martin, 2026-12-09).
  let existing: { name: string }[];
  try {
    existing = await tasksAround(env, state, window);
  } catch (err) {
    console.error("Task Manager import: Tasks could not be read for duplicates", err);
    return stop(env, state, "I couldn't read the Tasks database to leave out posts you already have, so nothing was added. Try again shortly.");
  }
  const { fresh: tasks, leftOut } = withoutExisting(read.tasks, existing);
  if (tasks.length === 0) {
    return stop(env, state, `All ${leftOut} post${leftOut === 1 ? "" : "s"} for ${window.label} in that file are already in Tasks. Nothing new to add.`);
  }
  const taken = tasks.slice(0, MAX_IMPORTED_TASKS);
  const more = tasks.length > taken.length ? ` (taking the first ${taken.length} of ${tasks.length})` : "";
  // Unclear formats ("Reel / Carousel") are asked first; then the posts are split into Static/Video tasks and offered.
  return startImportWithFormats(env, state, taken, { kind: "import", title: read.title, label: window.label, leftOut, more }, existing, now);
}

/**
 * The names of tasks already in Tasks around the period: due from ten days
 * before it (a Sunday check's Friday) to its end. Read under the Work's own
 * Access context; read-only.
 */
async function tasksAround(env: Env, state: WorkState, window: ImportWindow): Promise<{ name: string }[]> {
  const from = new Date(`${window.from}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 10);
  const pages = await queryDataSource(
    env,
    env.TASKS_DATA_SOURCE_ID!,
    workSessionContext(state),
    { and: [{ property: "Due", date: { on_or_after: from.toISOString().slice(0, 10) } }, { property: "Due", date: { on_or_before: window.to } }] },
    { pageSize: 100 },
  );
  return pages.map((page) => ({ name: plainText(page.properties?.["Task name"]).trim() }));
}

/**
 * Reads one Google file read-only and returns the tasks in it for the period:
 * the AI's reading when it gives one, else the fixed rules'. Shared by the
 * on-request import and the Sunday check of the Weekly calendars list.
 */
export async function findTasksInLinkedFile(
  env: Env,
  fileType: "google_doc" | "google_sheet",
  fileId: string,
  window: ImportWindow,
  today: string,
): Promise<{ ok: true; tasks: TaskDraft[]; title?: string } | { ok: false; reason: string }> {
  const file = await readLinkedFile(env, fileType, fileId);
  if (!file.ok) return file;
  const fileText =
    file.kind === "sheet"
      ? file.tabs.map((tab) => `## Tab: ${tab.title}\n${tab.rows.map((r) => r.map((c) => clean(c ?? "")).join("\t")).join("\n")}`).join("\n\n")
      : file.text;
  if (!fileText.trim()) return { ok: true, tasks: [], title: file.title };

  let raw: AiImport | null = null;
  try {
    raw = await generate<AiImport>(env, {
      taskId: "operations.task_import",
      mode: "json",
      parts: {
        persona: [
          `You pick out the tasks in one of Martin's ${file.kind === "sheet" ? "spreadsheet calendars (rows are tab-separated)" : "documents"}.`,
          `Today is ${today}. He wants the tasks for ${window.label} (${window.from} to ${window.to}).`,
          'Reply with JSON only: {"tasks": [{"name": string, "due": "YYYY-MM-DD" or null, "format": string or null}]}.',
          "One task per item to do (e.g. one per post in a content calendar; every tab counts). name: short, in the file's own words; start it with the platform, or the tab's name when the tab is a platform (e.g. \"TikTok: ...\"). due: the item's date if the file gives one. format: the item's format exactly as the file writes it (e.g. \"Reel / Carousel\"), if it has one. Do not invent items, dates or formats.",
        ].join("\n"),
        situation: fileText.slice(0, MAX_AI_CHARS),
      },
      light: true,
    });
  } catch (err) {
    console.error("Task Manager import: AI read failed; reading by rules", err);
  }
  const found = acceptAiImport(raw) ?? (file.kind === "sheet" ? tasksFromSheetTabs(file.tabs, today) : tasksFromDocText(file.text, today));
  return { ok: true, tasks: inWindow(found, window), title: file.title };
}
