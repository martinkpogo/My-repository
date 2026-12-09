import type { Env } from "../../types";
import { generate } from "../../ai";

/**
 * Where a task should go (Martin, 2026-12-10: hand-off "can be to any hat
 * based on what task needs to be performed"). The Task Manager only SUGGESTS:
 * the AI (`operations.task_route`) ranks up to three of the Hats Workspace can
 * start, each with a reason, and a fixed keyword table does it when the AI is
 * blocked or its answer isn't a clean choice from the list. Martin picks; the
 * AI's output is advice, never the decision. The Hats come from the Unit
 * manifests, so a Hat added later is offered without a code change here.
 */

export interface Destination {
  unit: string;
  hat: string;
  /** The Hat's own one-line responsibility, shortened. */
  summary: string;
}

/** Units a task can be handed to, in the order they are listed. Operations and Creative & Design can't be started from Workspace. */
const OPEN_UNITS = ["Marketing", "Business Development", "Sales", "Strategy", "Finance"] as const;
/** Sales direct entry is paused: only its Lead Generation Specialist can be started from Workspace. */
const SALES_OPEN_HAT = "Lead Generation Specialist";

function shorten(responsibility: string): string {
  const first = responsibility.split(/[:;]|\. /)[0]!.trim();
  return first.length > 90 ? `${first.slice(0, 89).trimEnd()}…` : first;
}

/** Every Hat Workspace can start, from the Unit manifests. Pure. */
export function destinationsFrom(manifests: Record<string, { hats: Record<string, { responsibility: string }> } | undefined>): Destination[] {
  const out: Destination[] = [];
  for (const unit of OPEN_UNITS) {
    for (const [hat, def] of Object.entries(manifests[unit]?.hats ?? {})) {
      if (unit === "Sales" && hat !== SALES_OPEN_HAT) continue;
      out.push({ unit, hat, summary: shorten(def.responsibility) });
    }
  }
  return out;
}

export interface Suggestion {
  /** Index into the destinations list. */
  i: number;
  reason: string;
}

/** Keywords, most specific first. A row suggests its Hat when the task text matches. */
const RULES: [RegExp, string, string][] = [
  [/\b(outbound|cold\s+(?:email|message|outreach|call)s?|outreach|prospect(?:ing)?|find(?:ing)?\s+(?:new\s+)?leads?|lead\s+(?:list|gen\w*))\b/i, "Lead Generation Specialist", "finding and preparing leads"],
  [/\bpartner(?:ship)?s?\b/i, "Partnerships Manager", "developing partnerships"],
  [/\b(new\s+market|market\s+(?:research|expansion)|growth\s+(?:opportunit\w+|strateg\w+|direction))\b/i, "Growth & Market Development Manager", "market and growth opportunities"],
  [/\b(opportunit(?:y|ies)|qualify)\b/i, "Business Development Manager", "developing an opportunity"],
  [/\b(content\s+calendar|production|approvals?|schedul\w+\s+posts?|publish\w*)\b/i, "Content Manager", "running the content calendar and production"],
  [/\b(content|post|caption|carousel|reel|video|static|graphic|portfolio|case\s+study|newsletter|blog|social)\b/i, "Content Strategist", "content themes, briefs and pieces"],
  [/\b(campaign|launch|promotion)\b/i, "Campaign & Marketing Communications Manager", "turning direction into a campaign"],
  [/\b(ads?|advertis\w+|seo|analytics|performance|digital|email\s+marketing)\b/i, "Digital Marketer", "digital channels and performance"],
  [/\b(messaging|positioning|audience|brand\s+strategy|marketing\s+plan)\b/i, "Marketing Strategist", "marketing strategy and messaging"],
  [/\b(diagnos\w+|root\s+cause|client\s+situation|what'?s\s+going\s+wrong)\b/i, "Strategy Analyst", "diagnosing a situation"],
  [/\b(pric(?:e|ing)|quote|value\s+at\s+stake)\b/i, "Value-Based Pricing Assessor", "pricing the value at stake"],
  [/\b(payment\s+(?:received|came\s+in)|deposit\s+paid|balance\s+paid|got\s+paid)\b/i, "Payments Clerk", "recording a client payment"],
];

/** Up to three Hats the task text points to, by the keyword table. Pure. */
export function ruleSuggestions(text: string, destinations: Destination[]): Suggestion[] {
  const out: Suggestion[] = [];
  for (const [pattern, hat, reason] of RULES) {
    const i = destinations.findIndex((d) => d.hat === hat);
    if (i >= 0 && pattern.test(text) && !out.some((s) => s.i === i)) out.push({ i, reason });
    if (out.length === 3) break;
  }
  return out;
}

interface AiRoute {
  choices?: unknown;
}

/** Validates the AI's choices: 1-3 distinct numbers from the list, each with an optional short reason. Anything else is not used. Pure. */
export function acceptAiChoices(raw: AiRoute | null, count: number): Suggestion[] | null {
  if (!raw || !Array.isArray(raw.choices) || raw.choices.length === 0 || raw.choices.length > 3) return null;
  const seen = new Set<number>();
  const out: Suggestion[] = [];
  for (const item of raw.choices as unknown[]) {
    const n = Number((item as { n?: unknown })?.n);
    if (!Number.isInteger(n) || n < 1 || n > count || seen.has(n)) return null;
    seen.add(n);
    const reason = (item as { reason?: unknown }).reason;
    out.push({ i: n - 1, reason: typeof reason === "string" && reason.trim() && reason.length <= 100 ? reason.trim() : "fits the task" });
  }
  return out;
}

/** The suggestions for a task: the AI's, else the keyword table's. The text sent is the text that would be handed off, already checked. */
export async function suggestDestinations(env: Env, text: string, destinations: Destination[]): Promise<Suggestion[]> {
  if (destinations.length === 0) return [];
  let raw: AiRoute | null = null;
  try {
    raw = await generate<AiRoute>(env, {
      taskId: "operations.task_route",
      mode: "json",
      parts: {
        persona: [
          "You help Martin decide which of ENIG's Hats should pick up one task he wants to hand over.",
          'Reply with JSON only: {"choices": [{"n": number, "reason": string}]} with 1 to 3 of the numbered Hats below, best first. reason: under 12 words. Choose only a Hat whose own responsibility fits the task; if none fits, reply {"choices": []}.',
          "",
          ...destinations.map((d, i) => `${i + 1}. ${d.unit} — ${d.hat}: ${d.summary}`),
        ].join("\n"),
        situation: text,
      },
      light: true,
    });
  } catch (err) {
    console.error("Task Manager hand-off: AI routing failed; using the keyword table", err);
  }
  return acceptAiChoices(raw, destinations.length) ?? ruleSuggestions(text, destinations);
}
