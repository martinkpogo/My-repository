import { escapeTelegramMarkdown } from "../../runtime/workStatus";
import type { TaskDraft } from "./operationsState";

/**
 * How a list of calendar posts is shown in Telegram (Martin, 2026-12-09): one
 * heading per day, and under it "• PLATFORM · short title". Used by the import
 * from a link, the Save all list and the Sunday check, so all three read the
 * same. Only the display is shortened: the full name is what is saved.
 */

/** Longest title shown on one line before it is cut with "…". */
export const SHORT_TITLE = 50;

function dayHeading(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

/** "META: Official Merry Christmas…" -> "META · Official Merry Christmas…", cut to SHORT_TITLE. Pure. */
export function shortLabel(name: string): string {
  const m = name.match(/^([^:]{1,20}):\s*(.+)$/);
  // A long title's subtitle after a colon is dropped first ("…mission: caring for…" -> "…mission").
  const cut = (text: string) => {
    if (text.length <= SHORT_TITLE) return text;
    const head = text.match(/^(.{15,}?):\s/)?.[1];
    if (head && head.length <= SHORT_TITLE) return head;
    return `${text.slice(0, SHORT_TITLE - 1).trimEnd()}…`;
  };
  return m ? `${m[1]!.trim()} · ${cut(m[2]!.trim())}` : cut(name.trim());
}

/** A post's date for grouping: its posting date when it has one, else its due date. */
function postingDate(task: TaskDraft): string | undefined {
  return task.postDate ?? task.due;
}

/** The posts grouped under one heading per day, in date order; undated last. Pure. */
export function groupedPostLines(tasks: TaskDraft[]): string[] {
  const byDay = new Map<string, TaskDraft[]>();
  for (const task of tasks) {
    const key = postingDate(task) ?? "";
    byDay.set(key, [...(byDay.get(key) ?? []), task]);
  }
  const days = [...byDay.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  const lines: string[] = [];
  for (const day of days) {
    if (lines.length) lines.push("");
    lines.push(`*${day ? dayHeading(day) : "No date"}*`);
    for (const task of byDay.get(day)!) lines.push(`• ${escapeTelegramMarkdown(shortLabel(task.name ?? ""))}`);
  }
  return lines;
}

/** "18 new posts · 6 already in Tasks (left out)". Pure. */
export function countLine(fresh: number, existing: number): string {
  const posts = `${fresh} new post${fresh === 1 ? "" : "s"}`;
  return existing > 0 ? `${posts} · ${existing} already in Tasks (left out)` : posts;
}

function normalise(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * Leaves out posts already in Tasks under the same name (any status), and a
 * post listed twice. Returns what is new and how many were left out. Pure.
 */
export function withoutExisting(items: TaskDraft[], existing: { name: string }[]): { fresh: TaskDraft[]; leftOut: number } {
  const seen = new Set(existing.map((t) => normalise(t.name)));
  const fresh: TaskDraft[] = [];
  let leftOut = 0;
  for (const item of items) {
    const key = normalise(item.name ?? "");
    if (seen.has(key)) {
      leftOut += 1;
      continue;
    }
    seen.add(key);
    fresh.push(item);
  }
  return { fresh, leftOut };
}
