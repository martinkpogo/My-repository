import type { MarketingHatDefinition, MarketingHatName } from "./types";
import { MARKETING_STRATEGIST } from "../units/marketing/marketingStrategist";
import { CAMPAIGN_MARKETING_COMMUNICATIONS_MANAGER } from "../units/marketing/campaignMarketingCommunicationsManager";
import { CONTENT_STRATEGIST } from "../units/marketing/contentStrategist";
import { CONTENT_MANAGER } from "../units/marketing/contentManager";
import { DIGITAL_MARKETER } from "../units/marketing/digitalMarketer";

/**
 * Canonical Hat registration/discovery — the metadata needed to locate
 * and select a Hat. This file's one responsibility: name every active
 * Hat once, and expose the data needed to pick between them. It does not
 * contain execution lifecycle logic — see executionEngine.ts for the
 * mechanics that run once a Marketing Hat has been selected.
 *
 * The implementations themselves live in their Unit/Specialization
 * directory under src/units/ (this file only references and aggregates
 * them, never duplicates their logic).
 *
 * Sales Executive and the Finance Value-Based Pricing Assessor fetch
 * their Hat Definition live from Notion at runtime (see governance.ts)
 * and have no code-native owns/doesNotOwn data — they're registered here
 * as plain identity records for discovery/completeness, exactly matching
 * what already exists about them in code today. Nothing about how
 * router.ts or session.ts invoke them changes: this registry does not
 * become a new authority layer for Sales/Finance, it only names them.
 */

export interface HatIdentity {
  name: string;
  unit: string;
  specialization?: string;
}

// Specialization values match the current canonical Notion routing table
// (ENIG - Sales Project Instructions' routing.incoming_enquiry/
// routing.proactive_lead_discovery blocks) exactly -- Sales Progression and
// Lead Discovery are the two specializations the Sales workspace routes to,
// each owned by its own Hat below.
export const SALES_EXECUTIVE: HatIdentity = { name: "Sales Executive", unit: "Sales", specialization: "Sales Progression" };
// Distinct from Sales Executive: runs in the shared Worker (not isolated),
// closed-context, and only ever produces Lead records -- never an Entity,
// never a qualification, never a proposal/quote. See leadDiscovery.ts.
export const LEAD_GENERATION_SPECIALIST: HatIdentity = { name: "Lead Generation Specialist", unit: "Sales", specialization: "Lead Discovery" };
export const VALUE_BASED_PRICING_ASSESSOR: HatIdentity = { name: "Value-Based Pricing Assessor", unit: "Finance" };
// Finance's second Hat (2026-11-11): records a payment Martin reports as
// received, by setting the matching Due Payment row to Paid on his approval
// of the exact change (financeManifest.ts / paymentsClerk.ts).
export const PAYMENTS_CLERK: HatIdentity = { name: "Payments Clerk", unit: "Finance", specialization: "Payment Recording" };
// Strategy's composable-Skills model (ENIG Core Structure v3.0). Strategy
// Analyst's specialization is "Strategic Assessment & Synthesis" and it is
// the Unit's ONE organizational Hat: assessment, methodological selection,
// coordination, synthesis, and the canonical Strategy Proposal. The
// specialist domains it used to run as concurrent specialist Hats (LOG-845's
// Business/Brand/Communication Strategist) are now Skills -- bounded
// methodology Strategy Analyst itself follows, one move at a time (see
// strategySkillCycle.ts) -- so they are deliberately NOT registered here and
// can never be resolved as, addressed as, or switched to as a Hat. Marketing
// Strategist is deliberately NOT duplicated here -- it remains exclusively
// Marketing's own Hat (see marketingStrategist.ts); Strategy's own Notion
// Unit page explicitly says Strategy "may invoke" it rather than own a copy.
export const STRATEGY_ANALYST: HatIdentity = { name: "Strategy Analyst", unit: "Strategy", specialization: "Strategic Assessment & Synthesis" };
// Business Development's three parallel specialist Hats -- selected only
// when their specialization is relevant, never mandatory workflow stages
// (see businessDevelopmentManifest.ts). Registered here purely for
// discovery/direct-addressing (resolveAddressee) -- their own governed
// execution lives in the Unit Registry manifest, not in a
// runDiagnosis/judgeQuote-shaped function like the Hats above.
//
// name/specialization split per Architect's confirmation: each is a
// distinct Hat (job position the runtime assumes), not a specialization
// fragmenting one shared Hat -- same shape as Sales Executive/Lead
// Generation Specialist above (Hat name, then its one specialization),
// not a one-Hat/many-specializations pattern. Previously these three
// carried the Hat name and specialization concatenated into one `name`
// string ("X Manager — Y Development"); split out here to match the
// canonical HatIdentity shape.
/** Operations / Task Management (Martin, 2026-12-08). Hat Definition: Notion "Operations — Task Manager". */
export const TASK_MANAGER: HatIdentity = { name: "Task Manager", unit: "Operations", specialization: "Task Management" };
export const BD_OPPORTUNITY_DEVELOPMENT: HatIdentity = { name: "Business Development Manager", unit: "Business Development", specialization: "Opportunity Development" };
export const BD_PARTNERSHIP_DEVELOPMENT: HatIdentity = { name: "Partnerships Manager", unit: "Business Development", specialization: "Partnership Development" };
export const BD_GROWTH_MARKET_DEVELOPMENT: HatIdentity = {
  name: "Growth & Market Development Manager",
  unit: "Business Development",
  specialization: "Growth & Market Development",
};

export const MARKETING_HAT_REGISTRY: Record<MarketingHatName, MarketingHatDefinition> = {
  "Marketing Strategist": MARKETING_STRATEGIST,
  "Campaign & Marketing Communications Manager": CAMPAIGN_MARKETING_COMMUNICATIONS_MANAGER,
  "Content Strategist": CONTENT_STRATEGIST,
  "Content Manager": CONTENT_MANAGER,
  "Digital Marketer": DIGITAL_MARKETER,
};

export const MARKETING_HAT_NAMES = Object.keys(MARKETING_HAT_REGISTRY) as MarketingHatName[];

/** One canonical registration per active Hat, across every Unit. */
export const ALL_HATS: HatIdentity[] = [
  SALES_EXECUTIVE,
  LEAD_GENERATION_SPECIALIST,
  VALUE_BASED_PRICING_ASSESSOR,
  PAYMENTS_CLERK,
  STRATEGY_ANALYST,
  TASK_MANAGER,
  BD_OPPORTUNITY_DEVELOPMENT,
  BD_PARTNERSHIP_DEVELOPMENT,
  BD_GROWTH_MARKET_DEVELOPMENT,
  ...MARKETING_HAT_NAMES.map((name) => MARKETING_HAT_REGISTRY[name] as HatIdentity),
];

export function isMarketingHat(hat?: string): hat is MarketingHatName {
  return typeof hat === "string" && (MARKETING_HAT_NAMES as string[]).includes(hat);
}

/** Short, flat summary of every Marketing Hat — used for intake classification, never the full per-Hat detail. */
export function marketingHatSummaryList(): string {
  return MARKETING_HAT_NAMES.map((name) => `- ${name}: ${MARKETING_HAT_REGISTRY[name].purpose}`).join("\n");
}
